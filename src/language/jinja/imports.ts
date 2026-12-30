import type { TemplateToken } from "./lexer";

/** A file whose names another file uses. Its own text is not printed. */
export interface ModuleSource {
	/** As in `TemplateUnit` */
	name: string;
	/** The file and those that it extends, the file first */
	chain: TemplateToken[][];
}

export interface ImportTag {
	/** In quotes in the tag */
	path: string;
	/** The file sees the names from around the tag, and runs at each import */
	withContext: boolean;
	/** `import "file" as alias` */
	alias?: string;
	/** `from "file" import name as alias` */
	names: Array<{ name: string; alias: string }>;
}

const PATH = /^\s*(?:'([^']+)'|"([^"]+)")/;
const CONTEXT = /\s+(with|without)\s+context\s*$/;
const NAME = "[a-zA-Z_][a-zA-Z0-9_]*";
const IMPORT_AS = new RegExp(`^\\s*as\\s+(${NAME})\\s*$`);
const IMPORTED = new RegExp(`^(${NAME})(?:\\s+as\\s+(${NAME}))?$`);

function parseNames(text: string): ImportTag["names"] | undefined {
	const list = text.match(/^\s*import\s+(.+)$/s)?.[1];
	if (list === undefined) return undefined;
	const names: ImportTag["names"] = [];
	for (const item of list.split(",")) {
		const [, name, alias = name] = item.trim().match(IMPORTED) ?? [];
		// A name with "_" in front belongs to its file alone.
		if (name === undefined || alias === undefined || name.startsWith("_")) {
			return undefined;
		}
		names.push({ name, alias });
	}
	return names;
}

/** Undefined when the tag is not valid. */
export function parseImportTag(
	tag: string,
	payload: string,
): ImportTag | undefined {
	const start = payload.match(PATH);
	const path = start?.[1] ?? start?.[2];
	if (start === null || path === undefined) return undefined;
	const rest = payload.slice(start[0].length);
	const context = rest.match(CONTEXT);
	const body = context === null ? rest : rest.slice(0, context.index);
	const withContext = context?.[1] === "with";
	if (tag === "import") {
		const alias = body.match(IMPORT_AS)?.[1];
		return alias === undefined
			? undefined
			: { path, withContext, alias, names: [] };
	}
	const names = parseNames(body);
	return names && { path, withContext, names };
}
