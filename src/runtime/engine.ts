import { join } from "node:path";
import { type ShotputConfig, createConfig } from "../config";
import { ensureDirectoryExists } from "../directory";
import {
	HookAbortError,
	getPostAssemblyHooks,
	getPreOutputHooks,
	getPreResolveHooks,
	runPostAssemblyHooks,
	runPreOutputHooks,
	runPreResolveHooks,
} from "../hooks";
import type { CompiledJinjaRenderer } from "../language/jinja";
import { renderJinjaTemplate } from "../language/jinja";
import { type Segment, renderSegments } from "../language/shotput/compiledLoop";
import type { RuleContext } from "../language/shotput/ruleConditions";
import { evaluateRules } from "../language/shotput/rules";
import { getLogger } from "../logger";
import {
	type OkfFrontmatter,
	asOkfFrontmatter,
	parseYamlFrontmatterObject,
} from "../okf";
import { interpolationStream } from "../runtime/interpolationStream";
import { ensureVault, unsealWithConfig } from "../runtime/valueVault";
import { registerBuiltins } from "../sources/registerBuiltins";
import { formatMessages, parseOutputSections } from "../support/sections";
import { consumeStreamToString } from "../support/streamUtils";
import type {
	ShotputOutput,
	ShotputSegmentStreamOutput,
	ShotputStreamingOutput,
} from "../types";

const log = getLogger("shotput");

export interface ConfigWithCompiled extends ShotputConfig {
	_compiledRootSegments?: Segment[];
	_compiledJinjaRenderer?: CompiledJinjaRenderer;
}

/**
 * Build full config from overrides, adding command/subagent plugins when dirs are set.
 */
export function buildConfig(
	configOverrides?: Partial<ShotputConfig> | Partial<ConfigWithCompiled>,
): ShotputConfig {
	let config = createConfig(
		configOverrides as Partial<ShotputConfig> | undefined,
	) as ConfigWithCompiled;
	const customPlugins = registerBuiltins(config);
	if (customPlugins.length > 0) {
		config = { ...config, customSources: customPlugins };
	}
	if (configOverrides && "_compiledRootSegments" in configOverrides) {
		config._compiledRootSegments = (
			configOverrides as ConfigWithCompiled
		)._compiledRootSegments;
	}
	return config;
}

interface RunStreamingInternalResult {
	stream: ReadableStream<string>;
	metadata: Promise<ShotputOutput["metadata"]>;
	literalMap?: Map<string, string>;
	literalMapPromise?: Promise<Map<string, string> | undefined>;
	documentFrontmatter?: Record<string, unknown>;
	documentOkf?: OkfFrontmatter;
}

function normalizeError(error: unknown): Error {
	return error instanceof Error ? error : new Error(String(error));
}

/**
 * Extract root-document frontmatter. OKF (`type` present) is preferred metadata
 * when parseOkf or parseSubagentFrontmatter is enabled.
 */
function extractDocumentMetadata(
	content: string,
	config: ShotputConfig,
): {
	body: string;
	frontmatter?: Record<string, unknown>;
	okf?: OkfFrontmatter;
} {
	const parseOkf = config.parseOkf === true;
	const parseAnyFrontmatter = config.parseSubagentFrontmatter === true;
	if (!parseOkf && !parseAnyFrontmatter) {
		return { body: content };
	}
	const parsed = parseYamlFrontmatterObject(content);
	if (!parsed) {
		return { body: content };
	}
	const okf = asOkfFrontmatter(parsed.frontmatter);
	if (okf) {
		return {
			body: parsed.body,
			frontmatter: parsed.frontmatter,
			okf,
		};
	}
	if (parseAnyFrontmatter) {
		return {
			body: parsed.body,
			frontmatter: parsed.frontmatter,
		};
	}
	// parseOkf only: leave non-OKF frontmatter in the template body
	return { body: content };
}

export async function runStreamingInternal(
	config: ShotputConfig | ConfigWithCompiled,
	options?: { keepSealed?: boolean },
): Promise<RunStreamingInternalResult> {
	const cfg = config as ConfigWithCompiled;
	ensureVault(cfg);
	await ensureDirectoryExists(cfg.responseDir, cfg.templateDir);

	let templateContent: string;
	let documentFrontmatter: Record<string, unknown> | undefined;
	let documentOkf: OkfFrontmatter | undefined;
	if (cfg.template !== undefined) {
		templateContent = cfg.template;
		const extracted = extractDocumentMetadata(templateContent, cfg);
		templateContent = extracted.body;
		documentFrontmatter = extracted.frontmatter;
		documentOkf = extracted.okf;
	} else {
		const templatePath = join(cfg.templateDir, cfg.templateFile);
		templateContent = await Bun.file(templatePath).text();
		const extracted = extractDocumentMetadata(templateContent, cfg);
		templateContent = extracted.body;
		documentFrontmatter = extracted.frontmatter;
		documentOkf = extracted.okf;
	}

	const preResolveHooks = getPreResolveHooks(cfg);
	if (preResolveHooks.length > 0) {
		templateContent = await runPreResolveHooks(
			templateContent,
			preResolveHooks,
		);
	}

	const compiledRoot = cfg._compiledRootSegments;
	const compiledJinjaRenderer = cfg._compiledJinjaRenderer;
	if (compiledRoot !== undefined) {
		const context = cfg.context ?? {};
		const env = typeof process !== "undefined" ? process.env : {};
		const params = cfg.params;
		const ctx: RuleContext = { context, env, params };
		templateContent = renderSegments(compiledRoot, cfg, ctx, undefined);
	} else if (
		cfg.templateSyntax === "jinja2" ||
		compiledJinjaRenderer !== undefined
	) {
		templateContent = await renderJinjaTemplate(
			templateContent,
			cfg,
			compiledJinjaRenderer,
		);
	} else {
		templateContent = evaluateRules(templateContent, cfg);
	}

	const contentFullyEvaluated =
		compiledRoot !== undefined ||
		cfg.templateSyntax === "jinja2" ||
		compiledJinjaRenderer !== undefined;

	const streamResult = interpolationStream(
		templateContent,
		cfg,
		cfg.templateDir,
		0,
		cfg.maxPromptLength,
		new Set(),
		undefined,
		undefined,
		contentFullyEvaluated,
		contentFullyEvaluated,
		options?.keepSealed ?? false,
	);

	return {
		stream: streamResult.stream,
		metadata: streamResult.metadata,
		literalMap: streamResult.literalMap,
		literalMapPromise: streamResult.literalMapPromise,
		documentFrontmatter,
		documentOkf,
	};
}

function applyOutputSections(
	resultObject: ShotputOutput,
	sectionSource: string,
	outputMode: "sectioned" | "messages",
	config: ShotputConfig,
	unseal: (text: string) => string,
): ShotputOutput {
	const { sections, remainingContent } = parseOutputSections(
		sectionSource,
		config.sectionBudgets,
		unseal,
	);
	if (outputMode === "sectioned") {
		return {
			...resultObject,
			sections,
			content: remainingContent || resultObject.content,
		};
	}
	return {
		...resultObject,
		messages: formatMessages(sections, config.sectionRoles ?? {}),
		content: remainingContent || resultObject.content,
	};
}

async function runFull(
	config: ShotputConfig | ConfigWithCompiled,
): Promise<ShotputOutput> {
	const startTime = Date.now();
	try {
		const outputMode = config.outputMode ?? "flat";
		const keepSealedForSections =
			outputMode === "sectioned" || outputMode === "messages";
		const { stream, metadata, documentFrontmatter, documentOkf } =
			await runStreamingInternal(config, {
				keepSealed: keepSealedForSections,
			});
		const rawTemplate = await consumeStreamToString(stream);
		const unseal = (text: string): string => unsealWithConfig(config, text);
		const processedTemplate = keepSealedForSections
			? unseal(rawTemplate)
			: rawTemplate;
		const resolvedMetadata = await metadata;
		const duration = Date.now() - startTime;
		const resultMetadata = resolvedMetadata.resultMetadata ?? [];
		let resultObject: ShotputOutput = {
			content: processedTemplate,
			metadata: { duration, resultMetadata, outputMode },
		};
		if (documentOkf !== undefined) {
			resultObject = {
				...resultObject,
				okf: documentOkf,
				frontmatter: documentFrontmatter ?? documentOkf,
			};
		} else if (documentFrontmatter !== undefined) {
			resultObject = { ...resultObject, frontmatter: documentFrontmatter };
		}

		const postAssemblyHooks = getPostAssemblyHooks(config);
		let sectionSource = keepSealedForSections ? rawTemplate : processedTemplate;
		if (postAssemblyHooks.length > 0) {
			const assemblyResult = await runPostAssemblyHooks(
				{
					content: processedTemplate,
					metadata: resultMetadata.map((m) => ({
						type: m.type as import("../types").TemplateType,
						path: m.path,
						length: 0,
						truncated: false,
						processingTime: m.duration,
					})),
					remainingLength: Math.max(
						0,
						config.maxPromptLength - processedTemplate.length,
					),
				},
				postAssemblyHooks,
			);
			if (assemblyResult === false) {
				return {
					error: new HookAbortError("postAssembly hook aborted"),
					metadata: { duration: Date.now() - startTime, resultMetadata: [] },
				};
			}
			resultObject = {
				...resultObject,
				content: assemblyResult.content,
			};
			sectionSource = assemblyResult.content;
		}

		if (outputMode === "sectioned" || outputMode === "messages") {
			resultObject = applyOutputSections(
				resultObject,
				sectionSource,
				outputMode,
				config,
				unseal,
			);
		}

		const preOutputHooks = getPreOutputHooks(config);
		if (preOutputHooks.length > 0) {
			const outputResult = await runPreOutputHooks(
				resultObject,
				preOutputHooks,
			);
			if (outputResult === false) {
				return {
					error: new HookAbortError("preOutput hook aborted"),
					metadata: { duration: Date.now() - startTime, resultMetadata: [] },
				};
			}
			resultObject = outputResult;
		}

		if (config.debug) {
			await Bun.write(config.debugFile, resultObject.content ?? "");
			log.info(`Debug output written to ${config.debugFile}`);
		}

		return resultObject;
	} catch (error) {
		const normalizedError = normalizeError(error);
		log.error(`Failed to process template: ${normalizedError}`);
		return {
			error: normalizedError,
			metadata: { duration: Date.now() - startTime, resultMetadata: [] },
		};
	}
}

/**
 * Run full shotput pipeline (postAssembly, preOutput, sectioning). Use for promise-based API.
 */
export function runShotput(
	configOverrides?: Partial<ShotputConfig> | Partial<ConfigWithCompiled>,
): Promise<ShotputOutput> {
	return runFull(buildConfig(configOverrides));
}

/**
 * Stream resolved segments; postAssembly, preOutput, and sectioning are not run.
 */
export async function runShotputStreaming(
	configOverrides?: Partial<ShotputConfig> | Partial<ConfigWithCompiled>,
): Promise<ShotputStreamingOutput> {
	const config = buildConfig(configOverrides);
	const startTime = Date.now();
	try {
		const { stream, metadata } = await runStreamingInternal(config);
		const resolvedMetadata = metadata.then((m) => ({
			...m,
			duration: Date.now() - startTime,
		}));
		return {
			stream,
			metadata: resolvedMetadata,
		};
	} catch (error) {
		const normalizedError = normalizeError(error);
		log.error(`Failed to process template: ${normalizedError}`);
		return {
			stream: new ReadableStream<string>({
				start(c) {
					c.close();
				},
			}),
			metadata: Promise.resolve({
				duration: Date.now() - startTime,
				resultMetadata: [],
			}),
			error: normalizedError,
		};
	}
}

/**
 * Stream segments with literalMap/literalMapPromise for client-side substitution.
 */
export async function runShotputStreamingSegments(
	configOverrides?: Partial<ShotputConfig> | Partial<ConfigWithCompiled>,
): Promise<ShotputSegmentStreamOutput> {
	const config = buildConfig(configOverrides);
	const startTime = Date.now();
	try {
		const { stream, metadata, literalMap, literalMapPromise } =
			await runStreamingInternal(config);
		const resolvedMetadata = metadata.then((m) => ({
			...m,
			duration: Date.now() - startTime,
		}));
		return {
			stream,
			metadata: resolvedMetadata,
			literalMap,
			literalMapPromise,
		};
	} catch (error) {
		const normalizedError = normalizeError(error);
		log.error(`Failed to process template: ${normalizedError}`);
		return {
			stream: new ReadableStream<string>({
				start(c) {
					c.close();
				},
			}),
			metadata: Promise.resolve({
				duration: Date.now() - startTime,
				resultMetadata: [],
			}),
			error: normalizedError,
		};
	}
}
