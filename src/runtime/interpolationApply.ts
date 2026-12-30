import { dirname } from "node:path";
import type { ShotputConfig } from "../config";
import { scanPlaceholders } from "../placeholders";
import { hasReference } from "../heldText";
import { TemplateType } from "../types";

export const interpolationPattern = /\{\{([^}]+)\}\}/g;

const EMPTY_PLACEHOLDER = "{{}}";

/** True when the text still has a placeholder or a reference to resolve. */
export function hasPlaceholder(
	content: string,
	config: ShotputConfig,
): boolean {
	if (hasReference(config, content)) return true;
	return scanPlaceholders(content).spans.some(
		({ start, end }) => end - start > EMPTY_PLACEHOLDER.length,
	);
}

export interface MatchWithIndices {
	match: string;
	start: number;
	end: number;
}

/** One pass over content to get all {{...}} matches with start/end. Avoids repeated indexOf in hot path. */
export function getInterpolationMatchesWithIndices(
	content: string,
): MatchWithIndices[] {
	const re = new RegExp(interpolationPattern.source, "g");
	const out: MatchWithIndices[] = [];
	for (;;) {
		const e = re.exec(content);
		if (e === null) break;
		out.push({
			match: e[0],
			start: e.index,
			end: e.index + e[0].length,
		});
	}
	return out;
}

export function inclusionBasePathFor(
	type: TemplateType,
	p: string,
	basePath: string,
): string {
	if (
		type === TemplateType.File ||
		type === TemplateType.Glob ||
		type === TemplateType.Regex
	) {
		return dirname(p);
	}
	if (type === TemplateType.Format) {
		const colon = p.indexOf(":");
		const filePath = colon >= 0 ? p.slice(colon + 1) : p;
		return dirname(filePath);
	}
	if (type === TemplateType.Directory) return p;
	return basePath;
}
