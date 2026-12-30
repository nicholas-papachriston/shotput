import { mkdir, readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import type { ShotputConfig } from "./config";
import { handleFile } from "./file";
import { handlerErrorResult } from "./handlerResult";
import { getLogger } from "./logger";
import { type OkfDocumentRef, conceptIdFromPath } from "./okf";
import { validatePath } from "./security";

const log = getLogger("directory");

/**
 * Ensures that the specified directories exist, creating them if necessary.
 */
export const ensureDirectoryExists = async (...dirs: string[]) => {
	for (const dir of dirs) {
		try {
			await mkdir(dir, { recursive: true });
		} catch (error) {
			const err = error as { code?: string };
			if (err.code !== "EEXIST") {
				throw error;
			}
		}
	}
};

/**
 * Handles directory interpolation by reading all files and subdirectories.
 */
export const handleDirectory = async (
	config: ShotputConfig,
	result: string,
	path: string,
	match: string,
	remainingLength: number,
): Promise<{
	operationResults: string;
	combinedRemainingCount: number;
	replacement?: string;
	okfDocuments?: OkfDocumentRef[];
}> => {
	log.info(`Processing directory: ${path}`);

	try {
		// Security validation
		const validatedPath = validatePath(config, path);

		const entries = await readdir(validatedPath);
		let currentRemaining = remainingLength;
		const chunks: string[] = [];
		const okfDocuments: OkfDocumentRef[] = [];

		for (const entry of entries) {
			if (currentRemaining <= 0) {
				log.warn("Maximum template length reached");
				break;
			}

			const entryPath = join(validatedPath, entry);
			const entryStats = await stat(entryPath);

			if (entryStats.isDirectory()) {
				// Recursively handle subdirectories
				// We pass an empty string as 'result' and 'match' to just get the content back
				const subDirResult = await handleDirectory(
					config,
					"",
					entryPath,
					"",
					currentRemaining,
				);
				chunks.push(subDirResult.operationResults);
				currentRemaining = subDirResult.combinedRemainingCount;
				if (subDirResult.okfDocuments) {
					okfDocuments.push(...subDirResult.okfDocuments);
				}
			} else {
				// Handle file
				// Use a placeholder to extract only the file content
				const placeholder = `__SHOTPUT_FILE_${entry}__`;
				const fileResult = await handleFile(
					config,
					placeholder,
					entryPath,
					placeholder,
					currentRemaining,
				);
				chunks.push(fileResult.operationResults);
				currentRemaining = fileResult.combinedRemainingCount;
				if (fileResult.okf) {
					okfDocuments.push({
						path: entryPath,
						okf: fileResult.okf,
						conceptId: conceptIdFromPath(entryPath),
					});
				}
			}
		}

		const directoryContent = chunks.join("");

		// If match is provided, replace it in the original result.
		// Otherwise (recursive call), return the content directly.
		const operationResults = match
			? result.replace(match, () => directoryContent)
			: directoryContent;

		return {
			operationResults,
			combinedRemainingCount: currentRemaining,
			replacement: directoryContent,
			okfDocuments: okfDocuments.length > 0 ? okfDocuments : undefined,
		};
	} catch (error) {
		log.error(`Failed to process directory ${path}: ${error}`);
		return handlerErrorResult(config, result, match, remainingLength, error, {
			message: `[Error processing directory ${path}]`,
		});
	}
};
