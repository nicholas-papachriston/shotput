import { dirname, join } from "node:path";
import type { ShotputConfig } from "../../config";
import { validateRealPath } from "../../security";

const MAX_COMPOSITION_DEPTH = 10;
const EXTENDS_TAG_RE = /\{%-?\s*extends\s+['"]([^'"]+)['"]\s*-?%\}/;
const BLOCK_OPEN_RE =
	/\{%-?\s*block\s+([a-zA-Z_][a-zA-Z0-9_]*)(?:\s+scoped)?\s*-?%\}/g;
const BLOCK_CLOSE_RE =
	/\{%-?\s*endblock(?:\s+[a-zA-Z_][a-zA-Z0-9_]*)?\s*-?%\}/g;
const SUPER_CALL_RE = /\{\{-?\s*super\(\)\s*-?\}\}/g;
const FROM_IMPORT_RE =
	/\{%-?\s*from\s+['"]([^'"]+)['"]\s+import\s+([^%]+?)\s*-?%\}/g;
const NAMESPACE_IMPORT_RE =
	/\{%-?\s*import\s+['"]([^'"]+)['"]\s+as\s+([a-zA-Z_][a-zA-Z0-9_]*)\s*-?%\}/g;
const MACRO_DEF_RE =
	/(\{%-?\s*macro\s+([a-zA-Z_][a-zA-Z0-9_]*)(\s*\([\s\S]*?\))\s*-?%\}[\s\S]*?\{%-?\s*endmacro\s*-?%\})/g;
const SET_STMT_RE = /\{%-?\s*set\s+[\s\S]*?-?%\}/g;
const SET_BLOCK_RE =
	/\{%-?\s*set\s+[a-zA-Z_][a-zA-Z0-9_]*(?:\s*\|[^%]+)?\s*-?%\}[\s\S]*?\{%-?\s*endset\s*-?%\}/g;
const COMMENT_OR_RAW_RE =
	/\{#[\s\S]*?#\}|\{%-?\s*raw\s*-?%\}[\s\S]*?\{%-?\s*endraw\s*-?%\}/g;
const PLACEHOLDER_RE = /\0__SHOTPUT_PROT_(\d+)__\0/g;

interface ProtectedTemplate {
	masked: string;
	originals: string[];
}

function protectCommentsAndRaw(template: string): ProtectedTemplate {
	if (!template.includes("{#") && !template.includes("raw")) {
		return { masked: template, originals: [] };
	}
	const originals: string[] = [];
	const masked = template.replace(COMMENT_OR_RAW_RE, (match) => {
		const idx = originals.length;
		originals.push(match);
		return `\0__SHOTPUT_PROT_${idx}__\0`;
	});
	return { masked, originals };
}

function restoreProtected(
	template: string,
	originals: readonly string[],
): string {
	if (originals.length === 0) return template;
	return template.replace(
		PLACEHOLDER_RE,
		(_m, idxStr: string) => originals[Number(idxStr)] ?? "",
	);
}

/**
 * Returns true when `template` contains an active `extends`, `from ... import`,
 * or `import ... as` tag outside comments and `raw` blocks.
 */
export function hasAsyncCompositionTags(template: string): boolean {
	if (!template.includes("extends") && !template.includes("import")) {
		return false;
	}
	const { masked } = protectCommentsAndRaw(template);
	if (EXTENDS_TAG_RE.test(masked)) return true;
	FROM_IMPORT_RE.lastIndex = 0;
	if (FROM_IMPORT_RE.test(masked)) return true;
	NAMESPACE_IMPORT_RE.lastIndex = 0;
	return NAMESPACE_IMPORT_RE.test(masked);
}

async function resolveSafePath(
	templateDir: string,
	relPath: string,
	config?: ShotputConfig,
): Promise<string> {
	if (config !== undefined) {
		return validateRealPath(config, relPath, templateDir);
	}
	return join(templateDir, relPath);
}

interface BlockSpan {
	name: string;
	start: number;
	bodyStart: number;
	bodyEnd: number;
	end: number;
}

function collectBlockBoundaries(template: string): {
	opens: Array<{ name: string; start: number; bodyStart: number }>;
	closes: Array<{ start: number; end: number }>;
} {
	const opens: Array<{ name: string; start: number; bodyStart: number }> = [];
	const closes: Array<{ start: number; end: number }> = [];

	BLOCK_OPEN_RE.lastIndex = 0;
	for (;;) {
		const m = BLOCK_OPEN_RE.exec(template);
		if (m === null) break;
		opens.push({
			name: m[1] ?? "",
			start: m.index,
			bodyStart: m.index + m[0].length,
		});
	}
	if (opens.length === 0) return { opens, closes };

	BLOCK_CLOSE_RE.lastIndex = 0;
	for (;;) {
		const m = BLOCK_CLOSE_RE.exec(template);
		if (m === null) break;
		closes.push({ start: m.index, end: m.index + m[0].length });
	}
	return { opens, closes };
}

function findTopLevelBlocks(template: string): BlockSpan[] {
	const { opens, closes } = collectBlockBoundaries(template);
	if (opens.length === 0) return [];

	const spans: BlockSpan[] = [];
	let oi = 0;
	let ci = 0;
	let depth = 0;
	let current: { name: string; start: number; bodyStart: number } | null = null;

	while (oi < opens.length || ci < closes.length) {
		const nextOpen = oi < opens.length ? opens[oi] : undefined;
		const nextClose = ci < closes.length ? closes[ci] : undefined;
		if (
			nextOpen !== undefined &&
			(nextClose === undefined || nextOpen.start < nextClose.start)
		) {
			if (depth === 0) current = nextOpen;
			depth++;
			oi++;
		} else if (nextClose !== undefined) {
			depth--;
			if (depth === 0 && current !== null) {
				spans.push({
					name: current.name,
					start: current.start,
					bodyStart: current.bodyStart,
					bodyEnd: nextClose.start,
					end: nextClose.end,
				});
				current = null;
			}
			ci++;
		} else {
			break;
		}
	}
	return spans;
}

function extractBlockMap(template: string): Map<string, string> {
	const map = new Map<string, string>();
	for (const span of findTopLevelBlocks(template)) {
		const body = template.slice(span.bodyStart, span.bodyEnd);
		map.set(span.name, body);
		for (const [nestedName, nestedBody] of extractBlockMap(body)) {
			if (!map.has(nestedName)) {
				map.set(nestedName, nestedBody);
			}
		}
	}
	return map;
}

function stripTopLevelBlocks(template: string): string {
	const spans = findTopLevelBlocks(template);
	if (spans.length === 0) return template;
	let out = "";
	let cursor = 0;
	for (const span of spans) {
		out += template.slice(cursor, span.start);
		cursor = span.end;
	}
	out += template.slice(cursor);
	return out;
}

/**
 * Extract top-level `set`, `from ... import`, and `import ... as` statements
 * declared outside any `{% block %}` in a child template so they remain visible
 * in the merged template.
 */
function extractChildPreamble(template: string): string {
	const outsideBlocks = stripTopLevelBlocks(template).replace(
		EXTENDS_TAG_RE,
		"",
	);
	const collected: Array<{ index: number; text: string }> = [];
	const seenRanges: Array<{ start: number; end: number }> = [];

	const addMatch = (start: number, text: string): void => {
		const end = start + text.length;
		if (seenRanges.some((r) => start >= r.start && end <= r.end)) return;
		seenRanges.push({ start, end });
		collected.push({ index: start, text });
	};

	for (const re of [
		SET_BLOCK_RE,
		SET_STMT_RE,
		FROM_IMPORT_RE,
		NAMESPACE_IMPORT_RE,
	]) {
		const clone = new RegExp(re.source, "g");
		for (;;) {
			const m = clone.exec(outsideBlocks);
			if (m === null) break;
			if (re === SET_STMT_RE && !m[0].includes("=")) continue;
			addMatch(m.index, m[0]);
		}
	}

	collected.sort((a, b) => a.index - b.index);
	return collected.map((c) => c.text).join("");
}

function applyBlockOverrides(
	parentTemplate: string,
	overrides: Map<string, string>,
): string {
	const spans = findTopLevelBlocks(parentTemplate);
	if (spans.length === 0) return parentTemplate;

	let out = "";
	let cursor = 0;
	for (const span of spans) {
		out += parentTemplate.slice(cursor, span.start);
		const parentBody = parentTemplate.slice(span.bodyStart, span.bodyEnd);
		const resolvedParentBody = applyBlockOverrides(parentBody, overrides);
		const override = overrides.get(span.name);
		if (override !== undefined) {
			const merged = override.replace(SUPER_CALL_RE, () => resolvedParentBody);
			out += applyBlockOverrides(merged, overrides);
		} else {
			out += resolvedParentBody;
		}
		cursor = span.end;
	}
	out += parentTemplate.slice(cursor);
	return out;
}

/**
 * Recursively merge child block overrides into `parentTemplate` while keeping
 * `{% block %}` wrappers intact so grandchildren can override nested blocks
 * and call `{{ super() }}` against middle-level overrides.
 */
function mergeChildBlocksPreservingTags(
	parentTemplate: string,
	overrides: Map<string, string>,
): string {
	const spans = findTopLevelBlocks(parentTemplate);
	if (spans.length === 0) return parentTemplate;

	let out = "";
	let cursor = 0;
	for (const span of spans) {
		out += parentTemplate.slice(cursor, span.start);
		const parentBody = parentTemplate.slice(span.bodyStart, span.bodyEnd);
		const mergedParentBody = mergeChildBlocksPreservingTags(
			parentBody,
			overrides,
		);
		const override = overrides.get(span.name);
		const body =
			override !== undefined
				? mergeChildBlocksPreservingTags(
						override.replace(SUPER_CALL_RE, () =>
							unwrapStandaloneBlocks(mergedParentBody),
						),
						overrides,
					)
				: mergedParentBody;
		out += `{% block ${span.name} %}${body}{% endblock %}`;
		cursor = span.end;
	}
	out += parentTemplate.slice(cursor);
	return out;
}

function unwrapStandaloneBlocks(template: string): string {
	const spans = findTopLevelBlocks(template);
	if (spans.length === 0) return template;
	let out = "";
	let cursor = 0;
	for (const span of spans) {
		out += template.slice(cursor, span.start);
		const body = template.slice(span.bodyStart, span.bodyEnd);
		out += unwrapStandaloneBlocks(body);
		cursor = span.end;
	}
	out += template.slice(cursor);
	return out;
}

interface ExtractedMacro {
	name: string;
	params: string;
	fullText: string;
}

function extractModuleDefinitions(source: string): {
	sets: string[];
	macros: Map<string, ExtractedMacro>;
} {
	const macros = new Map<string, ExtractedMacro>();
	const macroRanges: Array<{ start: number; end: number }> = [];
	MACRO_DEF_RE.lastIndex = 0;
	for (;;) {
		const m = MACRO_DEF_RE.exec(source);
		if (m === null) break;
		const fullText = m[1] ?? "";
		const name = m[2] ?? "";
		const params = m[3] ?? "()";
		macros.set(name, { name, params, fullText });
		macroRanges.push({ start: m.index, end: m.index + m[0].length });
	}

	const sets: string[] = [];
	const setRanges: Array<{ start: number; end: number }> = [];
	const inMacro = (idx: number): boolean =>
		macroRanges.some((r) => idx >= r.start && idx < r.end);

	for (const re of [SET_BLOCK_RE, SET_STMT_RE]) {
		const clone = new RegExp(re.source, "g");
		for (;;) {
			const m = clone.exec(source);
			if (m === null) break;
			if (inMacro(m.index)) continue;
			if (re === SET_STMT_RE && !m[0].includes("=")) continue;
			if (setRanges.some((r) => m.index >= r.start && m.index < r.end)) {
				continue;
			}
			setRanges.push({ start: m.index, end: m.index + m[0].length });
			sets.push(m[0]);
		}
	}

	return { sets, macros };
}

function parseImportSpecs(raw: string): Array<{ orig: string; alias: string }> {
	return raw
		.split(",")
		.map((part) => part.trim())
		.filter(Boolean)
		.map((part) => {
			const asMatch = part.match(
				/^([a-zA-Z_][a-zA-Z0-9_]*)\s+as\s+([a-zA-Z_][a-zA-Z0-9_]*)$/,
			);
			if (asMatch !== null) {
				return { orig: asMatch[1] ?? "", alias: asMatch[2] ?? "" };
			}
			return { orig: part, alias: part };
		});
}

async function resolveFromImports(
	template: string,
	templateDir: string,
	depth: number,
	config?: ShotputConfig,
): Promise<string> {
	if (!template.includes("import")) return template;

	const matches: Array<{
		index: number;
		length: number;
		path: string;
		specRaw: string;
	}> = [];
	const re = new RegExp(FROM_IMPORT_RE.source, "g");
	for (;;) {
		const m = re.exec(template);
		if (m === null) break;
		matches.push({
			index: m.index,
			length: m[0].length,
			path: m[1] ?? "",
			specRaw: m[2] ?? "",
		});
	}
	if (matches.length === 0) return template;

	let result = template;
	for (let i = matches.length - 1; i >= 0; i--) {
		const current = matches[i];
		if (current === undefined) continue;
		const filePath = await resolveSafePath(templateDir, current.path, config);
		const rawSource = await Bun.file(filePath).text();
		const resolvedSource = await resolveTemplateComposition(
			rawSource,
			dirname(filePath),
			depth + 1,
			config,
		);
		const { sets, macros } = extractModuleDefinitions(resolvedSource);
		const specs = parseImportSpecs(current.specRaw);
		const inlined: string[] = [...sets];
		for (const macro of macros.values()) {
			inlined.push(macro.fullText);
		}
		for (const spec of specs) {
			if (spec.orig !== spec.alias) {
				inlined.push(`{% set ${spec.alias} = ${spec.orig} %}`);
			}
		}
		result =
			result.slice(0, current.index) +
			inlined.join("") +
			result.slice(current.index + current.length);
	}
	return result;
}

async function resolveNamespaceImports(
	template: string,
	templateDir: string,
	depth: number,
	config?: ShotputConfig,
): Promise<string> {
	if (!template.includes("import")) return template;

	const matches: Array<{
		index: number;
		length: number;
		path: string;
		alias: string;
	}> = [];
	const re = new RegExp(NAMESPACE_IMPORT_RE.source, "g");
	for (;;) {
		const m = re.exec(template);
		if (m === null) break;
		matches.push({
			index: m.index,
			length: m[0].length,
			path: m[1] ?? "",
			alias: m[2] ?? "",
		});
	}
	if (matches.length === 0) return template;

	let result = template;
	for (let i = matches.length - 1; i >= 0; i--) {
		const current = matches[i];
		if (current === undefined) continue;
		const filePath = await resolveSafePath(templateDir, current.path, config);
		const rawSource = await Bun.file(filePath).text();
		const resolvedSource = await resolveTemplateComposition(
			rawSource,
			dirname(filePath),
			depth + 1,
			config,
		);
		const { sets, macros } = extractModuleDefinitions(resolvedSource);
		const defs: string[] = [...sets];
		const bindings: string[] = [];
		for (const [name, macro] of macros) {
			defs.push(macro.fullText);
			bindings.push(`${JSON.stringify(name)}:${name}`);
		}
		const replacement = `${defs.join("")}{% set ${current.alias} = {${bindings.join(",")}} %}`;
		result =
			result.slice(0, current.index) +
			replacement +
			result.slice(current.index + current.length);
	}
	return result;
}

async function resolveExtendsChain(
	template: string,
	templateDir: string,
	depth: number,
	config?: ShotputConfig,
): Promise<string> {
	if (!template.includes("extends")) {
		return template.includes("block")
			? unwrapStandaloneBlocks(template)
			: template;
	}
	const extMatch = template.match(EXTENDS_TAG_RE);
	if (extMatch === null) {
		return template.includes("block")
			? unwrapStandaloneBlocks(template)
			: template;
	}
	const parentPath = extMatch[1] ?? "";
	const preamble = extractChildPreamble(template);
	const overrides = extractBlockMap(template);
	const parentFile = await resolveSafePath(templateDir, parentPath, config);
	const parentSource = await Bun.file(parentFile).text();
	const parentProtected = protectCommentsAndRaw(parentSource);
	const resolvedParent = await resolveExtendsChainWithBlocks(
		parentProtected.masked,
		dirname(parentFile),
		depth + 1,
		config,
	);
	const merged = preamble + applyBlockOverrides(resolvedParent, overrides);
	return restoreProtected(merged, parentProtected.originals);
}

async function resolveExtendsChainWithBlocks(
	template: string,
	templateDir: string,
	depth: number,
	config?: ShotputConfig,
): Promise<string> {
	if (depth > MAX_COMPOSITION_DEPTH) {
		throw new Error(
			`Maximum Jinja template composition depth (${MAX_COMPOSITION_DEPTH}) exceeded`,
		);
	}
	const extMatch = template.match(EXTENDS_TAG_RE);
	if (extMatch === null) return template;
	const parentPath = extMatch[1] ?? "";
	const preamble = extractChildPreamble(template);
	const overrides = extractBlockMap(template);
	const parentFile = await resolveSafePath(templateDir, parentPath, config);
	const parentSource = await Bun.file(parentFile).text();
	const parentProtected = protectCommentsAndRaw(parentSource);
	const resolvedParent = await resolveExtendsChainWithBlocks(
		parentProtected.masked,
		dirname(parentFile),
		depth + 1,
		config,
	);
	const merged =
		preamble + mergeChildBlocksPreservingTags(resolvedParent, overrides);
	return restoreProtected(merged, parentProtected.originals);
}

/**
 * Resolve Jinja2 template composition (`extends`/`block`/`super()`,
 * `from ... import`, and `import ... as`) at compile/pre-resolution time
 * so runtime rendering incurs zero inheritance or I/O overhead.
 */
export async function resolveTemplateComposition(
	template: string,
	templateDir: string,
	depth = 0,
	config?: ShotputConfig,
): Promise<string> {
	if (depth > MAX_COMPOSITION_DEPTH) {
		throw new Error(
			`Maximum Jinja template composition depth (${MAX_COMPOSITION_DEPTH}) exceeded`,
		);
	}
	if (
		!template.includes("extends") &&
		!template.includes("block") &&
		!template.includes("import")
	) {
		return template;
	}
	const { masked, originals } = protectCommentsAndRaw(template);
	let result = await resolveExtendsChain(masked, templateDir, depth, config);
	result = await resolveFromImports(result, templateDir, depth, config);
	result = await resolveNamespaceImports(result, templateDir, depth, config);
	return restoreProtected(result, originals);
}
