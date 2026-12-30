import type { ShotputConfig } from "./config";
import { FORMAT_PATH_PREFIX_REGEX } from "./format";
import { getLogger } from "./logger";
import { resolveTemplatePath } from "./pathResolve";
import { placeholderPath, scanPlaceholders } from "./placeholders";
import { findShellReferences, isOutsideShellText } from "./shellReferences";
import { findTemplateType } from "./template";
import { TemplateType } from "./types";

const log = getLogger("parallelPlan");

export interface TemplateTask {
	type: TemplateType;
	path: string;
	match: string;
	/** Start index of this match in the original content; used for ordered assembly. */
	matchIndex: number;
	basePath?: string;
	originalIndex: number;
	estimatedLength?: number;
	priority: number;
	isCycle?: boolean;
	needsCompression?: boolean;
	compressionBudget?: number;
}

/**
 * Calculate priority for template processing.
 * Lower numbers = higher priority (processed first).
 */
export function calculatePriority(type: TemplateType, index: number): number {
	const typePriority: Record<TemplateType, number> = {
		[TemplateType.String]: 100,
		[TemplateType.File]: 10,
		[TemplateType.Directory]: 50,
		[TemplateType.Glob]: 40,
		[TemplateType.Regex]: 40,
		[TemplateType.S3]: 30,
		[TemplateType.Http]: 20,
		[TemplateType.Function]: 60,
		[TemplateType.Skill]: 70,
		[TemplateType.Custom]: 35,
		[TemplateType.Format]: 12,
	};
	return (typePriority[type] ?? 100) + index * 0.01;
}

interface PlannedMatch {
	match: string;
	index: number;
	/** The placeholder as written in the template, when `match` refers to it */
	shell?: string;
}

function findMatches(content: string, config: ShotputConfig): PlannedMatch[] {
	const matches: PlannedMatch[] = scanPlaceholders(content).spans.map(
		({ start, end }) => ({ match: content.slice(start, end), index: start }),
	);
	const references = findShellReferences(config, content);
	if (references.length === 0) return matches;
	for (const { start, end, placeholder } of references) {
		matches.push({
			match: content.slice(start, end),
			index: start,
			shell: placeholder,
		});
	}
	return matches.sort((a, b) => a.index - b.index);
}

function shellTask(
	path: string,
	match: string,
	matchIndex: number,
	originalIndex: number,
	expandingPaths: Set<string> | undefined,
): TemplateTask {
	const isCycle = expandingPaths?.has(path) === true;
	const type = isCycle ? TemplateType.File : TemplateType.Custom;
	return {
		type,
		path,
		match,
		matchIndex,
		originalIndex,
		priority: calculatePriority(type, originalIndex),
		isCycle,
	};
}

/**
 * Parse template content to extract all template patterns in document order.
 */
export async function planTemplates(
	content: string,
	basePath: string,
	config: ShotputConfig,
	expandingPaths?: Set<string>,
): Promise<TemplateTask[]> {
	const matchesWithIndex = findMatches(content, config);

	if (matchesWithIndex.length === 0) {
		return [];
	}

	const tasks: TemplateTask[] = [];

	for (let i = 0; i < matchesWithIndex.length; i++) {
		const { match, index: matchIndex, shell } = matchesWithIndex[i];
		const rawPath = placeholderPath(shell ?? match);

		if (shell !== undefined) {
			tasks.push(shellTask(rawPath, match, matchIndex, i, expandingPaths));
			continue;
		}
		if (isOutsideShellText(config, rawPath)) continue;

		const formatMatch = rawPath.match(FORMAT_PATH_PREFIX_REGEX);

		if (formatMatch) {
			const format = formatMatch[1];
			const pathWithoutPrefix = rawPath.slice(format.length + 1).trim();
			const path = resolveTemplatePath(basePath, pathWithoutPrefix, config);
			tasks.push({
				type: TemplateType.Format,
				path: `${format}:${path}`,
				match,
				matchIndex,
				basePath,
				originalIndex: i,
				priority: calculatePriority(TemplateType.Format, i),
			});
			continue;
		}

		let path = resolveTemplatePath(basePath, rawPath, config);

		if (expandingPaths?.has(path)) {
			tasks.push({
				type: TemplateType.File,
				path,
				match,
				matchIndex,
				originalIndex: i,
				priority: calculatePriority(TemplateType.File, i),
				isCycle: true,
			});
			continue;
		}

		try {
			const templateType = await findTemplateType(path, rawPath, config);

			if (templateType === TemplateType.String) {
				continue;
			}

			if (templateType === TemplateType.Custom) {
				path = rawPath;
			}

			tasks.push({
				type: templateType,
				path,
				match,
				matchIndex,
				basePath,
				originalIndex: i,
				priority: calculatePriority(templateType, i),
			});
		} catch (error) {
			log.warn(`Failed to determine template type for ${path}: ${error}`);
		}
	}

	log.info(`Planned ${tasks.length} templates for processing`);
	return tasks;
}
