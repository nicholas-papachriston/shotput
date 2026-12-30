import { dirname } from "node:path";
import { Glob } from "bun";
import type { ShotputConfig } from "./config";
import { processContent } from "./content";
import { handlerErrorResult } from "./handlerResult";
import { getLogger } from "./logger";
import {
	type OkfDocumentRef,
	type OkfFrontmatter,
	preferOkfDocument,
} from "./okf";
import { SecurityError, validatePath } from "./security";
import { recordTemplate } from "./heldText";

const log = getLogger("glob");
const WILDCARD_CHARS = /[*?\[\]]/;

/**
 * Handles glob patterns by scanning the file system and interpolating matching files.
 * This function also serves as a handler for regex-based searches.
 */
export const handleGlob = async (
	config: ShotputConfig,
	result: string,
	path: string,
	match: string,
	remainingLength: number,
): Promise<{
	operationResults: string;
	combinedRemainingCount: number;
	replacement?: string;
	okf?: OkfFrontmatter;
	okfDocuments?: OkfDocumentRef[];
}> => {
	log.info(`Handling glob: ${path}`);

	try {
		// Determine base path for security validation
		// Find the first character that indicates a wildcard
		const firstWildcard = path.search(WILDCARD_CHARS);
		const basePath =
			firstWildcard !== -1 ? path.slice(0, firstWildcard) : dirname(path);

		// Validate that the base directory for the glob is allowed
		validatePath(config, basePath || ".");

		// If there are no wildcards, treat as a direct file path
		// since Bun.Glob doesn't match exact paths without wildcards
		if (firstWildcard === -1) {
			const validatedFilePath = validatePath(config, path);
			const fileHandle = Bun.file(validatedFilePath);
			const exists = await fileHandle.exists();

			if (exists) {
				const preferred = preferOkfDocument(
					await fileHandle.text(),
					config.parseOkf === true,
					validatedFilePath,
				);
				const fileHeader = `filename:${validatedFilePath}:\n`;
				const processed = await processContent(
					fileHeader + preferred.content,
					remainingLength,
				);

				if (processed.truncated) {
					log.warn(
						`Content truncated for ${validatedFilePath} due to length limit`,
					);
				}

				const content = recordTemplate(
					config,
					processed.content,
					fileHeader.length,
				);

				return {
					operationResults: result.replace(match, () => content),
					combinedRemainingCount: processed.remainingLength,
					replacement: content,
					okf: preferred.okf,
				};
			}

			const error = new Error(`File not found: ${validatedFilePath}`);
			log.error(error.message);
			return handlerErrorResult(config, result, match, remainingLength, error, {
				path,
			});
		}

		const glob = new Glob(path);
		const chunks: string[] = [];
		let currentRemaining = remainingLength;
		const okfDocuments: OkfDocumentRef[] = [];

		// Scan for matching files
		for await (const file of glob.scan({ onlyFiles: true })) {
			if (currentRemaining <= 0) {
				log.warn("Maximum template length reached");
				break;
			}

			try {
				// Validate each file found by the glob
				const validatedFilePath = validatePath(config, file);

				const fileHandle = Bun.file(validatedFilePath);
				const exists = await fileHandle.exists();
				if (!exists) continue;

				const preferred = preferOkfDocument(
					await fileHandle.text(),
					config.parseOkf === true,
					validatedFilePath,
				);
				const fileHeader = `filename:${validatedFilePath}:\n`;

				const processed = await processContent(
					fileHeader + preferred.content,
					currentRemaining,
				);

				if (processed.truncated) {
					log.warn(
						`Content truncated for ${validatedFilePath} due to length limit`,
					);
				}

				chunks.push(
					recordTemplate(config, processed.content, fileHeader.length),
				);
				currentRemaining = processed.remainingLength;
				if (preferred.okf) {
					okfDocuments.push({
						path: validatedFilePath,
						okf: preferred.okf,
						conceptId: preferred.conceptId,
					});
				}
			} catch (error) {
				if (error instanceof SecurityError) {
					log.error(`Security error for file ${file}: ${error.message}`);
					continue;
				}
				log.error(`Error processing file ${file}: ${error}`);
			}
		}

		const combinedContent = chunks.join("");
		return {
			operationResults: result.replace(match, () => combinedContent),
			combinedRemainingCount: currentRemaining,
			replacement: combinedContent,
			okfDocuments: okfDocuments.length > 0 ? okfDocuments : undefined,
		};
	} catch (error) {
		if (error instanceof SecurityError) {
			log.error(`Security error for glob pattern ${path}: ${error.message}`);
		} else {
			log.error(`Error processing glob pattern ${path}: ${error}`);
		}
		return handlerErrorResult(config, result, match, remainingLength, error, {
			message: `[Error processing glob ${path}]`,
		});
	}
};
