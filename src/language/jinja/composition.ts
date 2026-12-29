import { dirname, join } from "node:path";

const MAX_COMPOSITION_DEPTH = 10;
const EXTENDS_TAG_RE = /\{%-?\s*extends\s+['"]([^'"]+)['"]\s*-?%\}/;
const BLOCK_OPEN_RE = /\{%-?\s*block\s+([a-zA-Z_][a-zA-Z0-9_]*)\s*-?%\}/g;
const BLOCK_CLOSE_RE =
	/\{%-?\s*endblock(?:\s+[a-zA-Z_][a-zA-Z0-9_]*)?\s*-?%\}/g;
const SUPER_CALL_RE = /\{\{-?\s*super\(\)\s*-?\}\}/g;
const FROM_IMPORT_RE =
	/\{%-?\s*from\s+['"]([^'"]+)['"]\s+import\s+([^%]+?)\s*-?%\}/g;
const NAMESPACE_IMPORT_RE =
	/\{%-?\s*import\s+['"]([^'"]+)['"]\s+as\s+([a-zA-Z_][a-zA-Z0-9_]*)\s*-?%\}/g;
const MACRO_DEF_RE =
	/(\{%-?\s*macro\s+([a-zA-Z_][a-zA-Z0-9_]*)(\s*\([\s\S]*?\))\s*-?%\}[\s\S]*?\{%-?\s*endmacro\s*-?%\})/g;

interface BlockSpan {
	name: string;
	start: number;
	bodyStart: number;
	bodyEnd: number;
	end: number;
}

function findTopLevelBlocks(template: string): BlockSpan[] {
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
	if (opens.length === 0) return [];

	BLOCK_CLOSE_RE.lastIndex = 0;
	for (;;) {
		const m = BLOCK_CLOSE_RE.exec(template);
		if (m === null) break;
		closes.push({ start: m.index, end: m.index + m[0].length });
	}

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
		// Also extract nested block overrides inside the child block
		for (const [nestedName, nestedBody] of extractBlockMap(body)) {
			if (!map.has(nestedName)) {
				map.set(nestedName, nestedBody);
			}
		}
	}
	return map;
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
			const merged = override.replace(SUPER_CALL_RE, resolvedParentBody);
			out += applyBlockOverrides(merged, overrides);
		} else {
			out += resolvedParentBody;
		}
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

function extractMacros(source: string): Map<string, ExtractedMacro> {
	const macros = new Map<string, ExtractedMacro>();
	MACRO_DEF_RE.lastIndex = 0;
	for (;;) {
		const m = MACRO_DEF_RE.exec(source);
		if (m === null) break;
		const fullText = m[1] ?? "";
		const name = m[2] ?? "";
		const params = m[3] ?? "()";
		macros.set(name, { name, params, fullText });
	}
	return macros;
}

function renameMacroDefinition(macro: ExtractedMacro, newName: string): string {
	if (macro.name === newName) return macro.fullText;
	return macro.fullText.replace(
		new RegExp(`(\\{%-?\\s*macro\\s+)${macro.name}(\\s*\\()`),
		`$1${newName}$2`,
	);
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
		const filePath = join(templateDir, current.path);
		const rawSource = await Bun.file(filePath).text();
		const resolvedSource = await resolveTemplateComposition(
			rawSource,
			dirname(filePath),
			depth + 1,
		);
		const macros = extractMacros(resolvedSource);
		const specs = parseImportSpecs(current.specRaw);
		const inlined: string[] = [];
		for (const spec of specs) {
			const found = macros.get(spec.orig);
			if (found !== undefined) {
				inlined.push(renameMacroDefinition(found, spec.alias));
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
		const filePath = join(templateDir, current.path);
		const rawSource = await Bun.file(filePath).text();
		const resolvedSource = await resolveTemplateComposition(
			rawSource,
			dirname(filePath),
			depth + 1,
		);
		const macros = extractMacros(resolvedSource);
		const defs: string[] = [];
		const bindings: string[] = [];
		for (const [name, macro] of macros) {
			const internalName = `__imp_${current.alias}_${name}`;
			defs.push(renameMacroDefinition(macro, internalName));
			bindings.push(`${JSON.stringify(name)}:${internalName}`);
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
	const overrides = extractBlockMap(template);
	const parentFile = join(templateDir, parentPath);
	const parentSource = await Bun.file(parentFile).text();
	const resolvedParent = await resolveExtendsChainWithBlocks(
		parentSource,
		dirname(parentFile),
		depth + 1,
	);
	return applyBlockOverrides(resolvedParent, overrides);
}

async function resolveExtendsChainWithBlocks(
	template: string,
	templateDir: string,
	depth: number,
): Promise<string> {
	if (depth >= MAX_COMPOSITION_DEPTH) return template;
	const extMatch = template.match(EXTENDS_TAG_RE);
	if (extMatch === null) return template;
	const parentPath = extMatch[1] ?? "";
	const overrides = extractBlockMap(template);
	const parentFile = join(templateDir, parentPath);
	const parentSource = await Bun.file(parentFile).text();
	const resolvedParent = await resolveExtendsChainWithBlocks(
		parentSource,
		dirname(parentFile),
		depth + 1,
	);
	// Merge child blocks into parent while preserving {% block %} wrappers for grandchildren
	const spans = findTopLevelBlocks(resolvedParent);
	if (spans.length === 0) return resolvedParent;
	let out = "";
	let cursor = 0;
	for (const span of spans) {
		out += resolvedParent.slice(cursor, span.start);
		const parentBody = resolvedParent.slice(span.bodyStart, span.bodyEnd);
		const override = overrides.get(span.name);
		const body =
			override !== undefined
				? override.replace(SUPER_CALL_RE, parentBody)
				: parentBody;
		out += `{% block ${span.name} %}${body}{% endblock %}`;
		cursor = span.end;
	}
	out += resolvedParent.slice(cursor);
	return out;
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
): Promise<string> {
	if (depth >= MAX_COMPOSITION_DEPTH) return template;
	if (
		!template.includes("extends") &&
		!template.includes("block") &&
		!template.includes("import")
	) {
		return template;
	}
	let result = await resolveExtendsChain(template, templateDir, depth);
	result = await resolveFromImports(result, templateDir, depth);
	result = await resolveNamespaceImports(result, templateDir, depth);
	return result;
}
