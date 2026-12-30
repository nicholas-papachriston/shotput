import { relative } from "node:path";
import type { ShotputConfig } from "./config";
import { processContent } from "./content";
import { handleFileStream } from "./fileStream";
import { handlerErrorResult } from "./handlerResult";
import { getLogger } from "./logger";
import { type OkfFrontmatter, preferOkfDocument } from "./okf";
import { SecurityError, validatePath } from "./security";
import { recordTemplate } from "./heldText";

// Files larger than 1MB will use streaming to avoid memory issues
const STREAM_THRESHOLD_BYTES = 1024 * 1024;

const log = getLogger("file");

/**
 * Handles file interpolation by reading content from the local file system.
 * Uses streaming for files larger than 1MB to optimize memory usage.
 */
export const handleFile = async (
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
}> => {
	log.info(`Handling file: ${path}`);

	try {
		// Security validation
		const validatedPath = validatePath(config, path);

		// Check if file exists and is accessible
		const file = Bun.file(validatedPath);
		const fileExists = await file.exists();
		if (!fileExists) {
			throw new Error(`File not found: ${validatedPath}`);
		}

		// Use streaming for large files to avoid memory issues
		const fileSize = file.size;
		if (fileSize > STREAM_THRESHOLD_BYTES) {
			log.info(`File ${validatedPath} is ${fileSize} bytes, using streaming`);
			const streamResult = await handleFileStream(
				config,
				result,
				path,
				match,
				remainingLength,
			);
			return { ...streamResult, replacement: undefined };
		}

		const relativeToCwd = relative(process.cwd(), validatedPath);
		const displayPath =
			relativeToCwd.length > 0 && !relativeToCwd.startsWith("..")
				? relativeToCwd
				: validatedPath;
		const preferred = preferOkfDocument(
			await file.text(),
			config.parseOkf === true,
			validatedPath,
		);
		const fileHeader = `filename:${displayPath}:\n`;
		const processed = await processContent(
			fileHeader + preferred.content,
			remainingLength,
			config,
		);

		if (processed.truncated) {
			log.warn(`Content truncated for ${validatedPath} due to length limit`);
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
	} catch (error) {
		if (error instanceof SecurityError) {
			log.error(`Security error for ${path}: ${error.message}`);
		} else {
			log.error(`Failed to read file ${path}: ${error}`);
		}
		return handlerErrorResult(config, result, match, remainingLength, error, {
			path,
		});
	}
};
