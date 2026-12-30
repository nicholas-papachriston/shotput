import type { ShotputConfig } from "../config";
import { getLogger } from "../logger";
import { ParallelProcessor } from "../parallelProcessor";
import {
	hasRun,
	recordTemplate,
	outputText,
	restoreText,
	startRun,
} from "../heldText";
import { clearStatCache } from "../template";
import { getCountFnAsync } from "../tokens";
import type { ResultMetadataEntry, ShotputOutput } from "../types";
import { interpolation } from "./interpolation";
import { hasPlaceholder } from "./interpolationApply";
import {
	createEffectiveConfig,
	evaluateInterpolationContent,
	mapInterpolationMetadata,
	resolveNestedInclusionBase,
} from "./interpolationCore";

const log = getLogger("interpolationStream");

export interface InterpolationStreamResult {
	stream: ReadableStream<string>;
	metadata: Promise<ShotputOutput["metadata"]>;
	literalMap?: Map<string, string>;
	literalMapPromise?: Promise<Map<string, string> | undefined>;
}

/**
 * The stream itself reports a failure. A caller that reads only the stream must
 * not get an unhandled rejection from the metadata as well.
 */
export function markHandled(promise: Promise<unknown>): void {
	promise.catch(() => undefined);
}

/**
 * The engine starts the run and records the template itself, before rules
 * and values. Other callers pass text that nothing has been inserted into yet.
 */
function recordRootText(
	content: string,
	config: ShotputConfig,
	depth: number,
): string {
	if (depth !== 0 || hasRun(config)) return content;
	startRun(config);
	return recordTemplate(config, content);
}

/**
 * Interpolation that yields segments in document order as each placeholder is resolved.
 * Uses ParallelProcessor (parallel flow with ordered drain). maxConcurrency=1 uses same flow via semaphore.
 * For "more matches" recursion emits the nested result as one segment.
 * When rulesAlreadyEvaluated is true and depth is 0, skips evaluateRules (avoids redundant call when content comes from runStreamingInternal).
 * When contentFullyEvaluated is true and depth is 0, skips both evaluateRules and substituteVariables (e.g. compiled template path).
 */
export function interpolationStream(
	content: string,
	config: ShotputConfig,
	basePath: string = process.cwd(),
	depth = 0,
	remainingLength: number = config.maxPromptLength,
	expandingPaths: Set<string> = new Set(),
	literalBox?: { literals: Map<string, string> },
	mergeContext?: Record<string, unknown>,
	rulesAlreadyEvaluated = false,
	contentFullyEvaluated = false,
): InterpolationStreamResult {
	if (depth === 0) {
		clearStatCache();
	}
	const effectiveConfig = createEffectiveConfig(config, mergeContext);
	const contentAfterVariables = evaluateInterpolationContent(
		recordRootText(content, config, depth),
		effectiveConfig,
		depth,
		{ rulesAlreadyEvaluated, contentFullyEvaluated },
	);
	const resolvedLiteralBox =
		literalBox ??
		(depth === 0 ? { literals: new Map<string, string>() } : undefined);
	const configToUse = effectiveConfig;

	const output = (text: string) => outputText(config, text);

	if (!hasPlaceholder(contentAfterVariables, config)) {
		const stream = new ReadableStream<string>({
			start(controller) {
				controller.enqueue(output(contentAfterVariables));
				controller.close();
			},
		});
		const metadata: ShotputOutput["metadata"] = {
			duration: 0,
			resultMetadata: [],
		};
		return {
			stream,
			metadata: Promise.resolve(metadata),
			literalMap: resolvedLiteralBox?.literals,
		};
	}

	const startTime = Date.now();
	let resolveMetadata!: (m: ShotputOutput["metadata"]) => void;
	let rejectMetadata!: (err: unknown) => void;
	const metadataPromise = new Promise<ShotputOutput["metadata"]>(
		(resolve, reject) => {
			resolveMetadata = resolve;
			rejectMetadata = reject;
		},
	);
	markHandled(metadataPromise);
	let resolveLiteralMap!: (m: Map<string, string> | undefined) => void;
	const literalMapPromise = new Promise<Map<string, string> | undefined>(
		(resolve) => {
			resolveLiteralMap = resolve;
		},
	);

	const maxDepth = config.maxNestingDepth;

	async function innerRun(
		controller: ReadableStreamDefaultController<string>,
	): Promise<{
		currentMetadata: ResultMetadataEntry[];
	}> {
		const bufferedSegments: string[] = [];
		const emit = (segment: string) => bufferedSegments.push(segment);
		let currentMetadata: ResultMetadataEntry[];
		let finalRemainingLength: number;

		log.info(`Streaming (depth ${depth}/${maxDepth})`);
		const processor = new ParallelProcessor(configToUse);
		const parallelResult = await processor.processTemplatesWithPlanning(
			contentAfterVariables,
			basePath,
			remainingLength,
			undefined,
			expandingPaths,
			emit,
		);
		const processedContent = parallelResult.content;
		const processedTemplate =
			parallelResult.replacementsNeedRulesAndVars === false
				? processedContent
				: evaluateInterpolationContent(
						processedContent,
						effectiveConfig,
						depth,
					);
		currentMetadata = mapInterpolationMetadata(parallelResult.metadata);
		const writtenTemplate = restoreText(config, processedTemplate);
		const usedLength = configToUse.tokenizer
			? await getCountFnAsync(configToUse)(writtenTemplate)
			: writtenTemplate.length;
		finalRemainingLength = Math.max(
			0,
			configToUse.maxPromptLength - usedLength,
		);

		if (currentMetadata.length === 0) {
			bufferedSegments.push(contentAfterVariables);
		}

		if (parallelResult.pendingSuffix !== undefined) {
			const pendingSuffix = parallelResult.pendingSuffix;
			const moreMatches = hasPlaceholder(processedTemplate, config);
			if (moreMatches && depth < maxDepth && finalRemainingLength > 0) {
				log.info(
					`More matches at depth ${depth}, emitting nested result as one segment`,
				);
				const pathsAdded = currentMetadata.map((m) => m.path);
				for (const p of pathsAdded) {
					expandingPaths.add(p);
				}
				const inclusionBase = resolveNestedInclusionBase(
					processedTemplate,
					config,
					currentMetadata,
					basePath,
				);
				try {
					const nested = await interpolation(
						processedTemplate,
						config,
						inclusionBase,
						depth + 1,
						finalRemainingLength,
						expandingPaths,
						resolvedLiteralBox,
					);
					controller.enqueue(output(nested.processedTemplate));
					currentMetadata = [
						...currentMetadata,
						...(nested.resultMetadata ?? []),
					];
					finalRemainingLength = nested.remainingLength;
				} finally {
					for (const p of pathsAdded) {
						expandingPaths.delete(p);
					}
				}
			} else if (processedTemplate !== processedContent) {
				// Rules and variables of included text are evaluated in the whole.
				controller.enqueue(output(processedTemplate));
			} else {
				for (const segment of bufferedSegments) {
					controller.enqueue(output(segment));
				}
				controller.enqueue(output(pendingSuffix));
			}
		} else {
			for (const segment of bufferedSegments) {
				controller.enqueue(output(segment));
			}
		}

		return { currentMetadata };
	}

	return {
		stream: new ReadableStream<string>({
			start(controller) {
				innerRun(controller)
					.then(({ currentMetadata }) => {
						resolveMetadata({
							duration: Date.now() - startTime,
							resultMetadata: currentMetadata.map((m) => ({
								path: m.path,
								type: m.type,
								duration: m.duration,
								okf: m.okf,
								okfDocuments: m.okfDocuments,
							})),
						});
						resolveLiteralMap(resolvedLiteralBox?.literals);
						controller.close();
					})
					.catch((err) => {
						rejectMetadata(err);
						resolveLiteralMap(undefined);
						controller.error(err);
					});
			},
		}),
		metadata: metadataPromise,
		literalMap: undefined,
		literalMapPromise,
	};
}
