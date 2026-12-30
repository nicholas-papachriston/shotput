/**
 * Full in-memory interpolation. Used for nested runs (from interpolationStream) and by tests.
 * Top-level pipeline uses interpolationStream + consumeStreamToString.
 */
import type { ShotputConfig } from "../config";
import { getLogger } from "../logger";
import { ParallelProcessor } from "../parallelProcessor";
import { recordTemplate, restoreText, startRun } from "../heldText";
import { clearStatCache } from "../template";
import { getCountFnAsync } from "../tokens";
import type { ResultMetadataEntry } from "../types";
import { hasPlaceholder } from "./interpolationApply";
import {
	createEffectiveConfig,
	evaluateInterpolationContent,
	mapInterpolationMetadata,
	resolveNestedInclusionBase,
} from "./interpolationCore";

const log = getLogger("interpolation");

export interface InterpolationResults {
	processedTemplate: string;
	resultMetadata?: ResultMetadataEntry[];
	remainingLength: number;
}

function finishRootText(
	text: string,
	config: ShotputConfig,
	depth: number,
): string {
	return depth === 0 ? restoreText(config, text) : text;
}

async function interpolateNested(
	processedTemplate: string,
	config: ShotputConfig,
	currentMetadata: ResultMetadataEntry[],
	basePath: string,
	depth: number,
	finalRemainingLength: number,
	expandingPaths: Set<string>,
): Promise<InterpolationResults> {
	log.info(
		`Found nested templates, recursing to depth ${depth + 1}/${config.maxNestingDepth}`,
	);
	for (const entry of currentMetadata) {
		expandingPaths.add(entry.path);
	}
	const inclusionBase = resolveNestedInclusionBase(
		processedTemplate,
		config,
		currentMetadata,
		basePath,
	);
	try {
		const nestedResults = await interpolation(
			processedTemplate,
			config,
			inclusionBase,
			depth + 1,
			finalRemainingLength,
			expandingPaths,
		);
		return {
			processedTemplate: finishRootText(
				nestedResults.processedTemplate,
				config,
				depth,
			),
			resultMetadata: [
				...currentMetadata,
				...(nestedResults.resultMetadata ?? []),
			],
			remainingLength: nestedResults.remainingLength,
		};
	} finally {
		for (const entry of currentMetadata) {
			expandingPaths.delete(entry.path);
		}
	}
}

export const interpolation = async (
	content: string,
	config: ShotputConfig,
	basePath: string = process.cwd(),
	depth = 0,
	remainingLength: number = config.maxPromptLength,
	expandingPaths: Set<string> = new Set(),
	mergeContext?: Record<string, unknown>,
): Promise<InterpolationResults> => {
	if (depth === 0) {
		clearStatCache();
		startRun(config);
	}
	const effectiveConfig = createEffectiveConfig(config, mergeContext);
	const contentAfterVariables = evaluateInterpolationContent(
		depth === 0 ? recordTemplate(config, content) : content,
		effectiveConfig,
		depth,
	);

	if (!hasPlaceholder(contentAfterVariables, config)) {
		return {
			processedTemplate: finishRootText(contentAfterVariables, config, depth),
			remainingLength,
		};
	}

	const maxDepth = config.maxNestingDepth;

	log.info(`Processing (depth ${depth}/${maxDepth})`);
	const processor = new ParallelProcessor(config);
	const {
		content: processedContent,
		metadata,
		replacementsNeedRulesAndVars,
	} = await processor.processTemplatesWithPlanning(
		contentAfterVariables,
		basePath,
		remainingLength,
		undefined,
		expandingPaths,
	);

	const processedTemplate =
		replacementsNeedRulesAndVars === false
			? processedContent
			: evaluateInterpolationContent(processedContent, effectiveConfig, depth);
	const currentMetadata = mapInterpolationMetadata(metadata);

	const written = restoreText(config, processedTemplate);
	const usedLength = config.tokenizer
		? await getCountFnAsync(config)(written)
		: written.length;
	const finalRemainingLength = Math.max(0, config.maxPromptLength - usedLength);

	if (processedTemplate === contentAfterVariables) {
		return {
			processedTemplate: finishRootText(
				processedTemplate.trim(),
				config,
				depth,
			),
			resultMetadata: currentMetadata,
			remainingLength: finalRemainingLength,
		};
	}

	const moreMatches = hasPlaceholder(processedTemplate, config);
	if (moreMatches && depth < maxDepth && finalRemainingLength > 0) {
		return interpolateNested(
			processedTemplate,
			config,
			currentMetadata,
			basePath,
			depth,
			finalRemainingLength,
			expandingPaths,
		);
	}

	return {
		processedTemplate: finishRootText(processedTemplate.trim(), config, depth),
		resultMetadata: currentMetadata,
		remainingLength: finalRemainingLength,
	};
};
