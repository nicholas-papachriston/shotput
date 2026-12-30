import { realpath } from "node:fs/promises";
import { dirname, relative } from "node:path";
import type { ShotputConfig } from "../../config";
import { validateRealPath } from "../../security";
import { type ModuleSource, parseImportTag } from "./imports";
import {
	JinjaTemplateError,
	type Place,
	type TemplateToken,
	type TemplateUnit,
	lexTemplate,
} from "./lexer";

const MAX_DEPTH = 10;
/** Each use counts, because small files that include each other multiply. */
const MAX_INSERTIONS = 1000;
const QUOTED = /^(?:'([^']+)'|"([^"]+)")$/;

/** The template and the files that it extends, the template first. */
export interface TemplateSources {
	/** The same key means the same text in every file */
	key: string;
	chain: TemplateToken[][];
}

interface SourceFile {
	unit: TemplateUnit;
	/** After links; undefined for the template itself */
	path?: string;
	/** Where its own paths begin */
	dir: string;
	text: string;
}

/** The key of a template that names no other file. */
export function singleKey(template: string): string {
	return `text:${template}`;
}

export function quotedPath(payload: string): string | undefined {
	const match = payload.trim().match(QUOTED);
	return match?.[1] ?? match?.[2];
}

class SourceReader {
	private readonly texts: string[] = [];
	/** Each imported file is read once in a run */
	private readonly modules = new Map<string, ModuleSource>();
	/** The template and the imported files that are read right now */
	private readonly open: SourceFile[] = [];
	private readonly config: ShotputConfig;
	private readonly root: string;

	constructor(config: ShotputConfig, root: string) {
		this.config = config;
		this.root = root;
	}

	async read(template: string): Promise<TemplateSources> {
		const file: SourceFile = {
			unit: { name: "template", included: false },
			dir: this.config.templateDir,
			text: template,
		};
		this.open.push(file);
		const chain = await this.readChain(file);
		return {
			key:
				this.texts.length === 0
					? singleKey(template)
					: `files:${JSON.stringify([template, ...this.texts])}`,
			chain,
		};
	}

	/** Read a file and those that it extends. */
	private async readChain(first: SourceFile): Promise<TemplateToken[][]> {
		let file = first;
		const trail = [file];
		const chain: TemplateToken[][] = [];
		for (;;) {
			const tokens = await this.expand(file, [file]);
			chain.push(tokens);
			const parent = findExtends(tokens);
			if (parent === undefined) return chain;
			file = await this.insert(parent.path, parent.at, trail, false);
			trail.push(file);
		}
	}

	private async readModule(
		path: string,
		at: Place,
		from: SourceFile,
	): Promise<ModuleSource> {
		const trail = this.open.includes(from) ? this.open : [...this.open, from];
		const file = await this.insert(path, at, trail, false);
		const known = this.modules.get(file.unit.name);
		if (known !== undefined) return known;
		this.open.push(file);
		const chain = await this.readChain(file);
		this.open.pop();
		const module = { name: file.unit.name, chain };
		this.modules.set(module.name, module);
		return module;
	}

	/** Read one more file. Its path is checked each time. */
	private async insert(
		path: string,
		at: Place,
		trail: SourceFile[],
		included: boolean,
	): Promise<SourceFile> {
		if (this.texts.length >= MAX_INSERTIONS * 2) {
			throw new JinjaTemplateError(
				`More than ${MAX_INSERTIONS} files are inserted into this template`,
				at,
			);
		}
		const from = trail.at(-1)?.dir ?? this.config.templateDir;
		const real = await validateRealPath(this.config, path, from);
		const name = relative(this.root, real);
		if (trail.some((file) => file.path === real)) {
			const names = trail.map(({ unit }) => unit.name);
			throw new JinjaTemplateError(
				`A file must not insert itself: ${[...names, name].join(" -> ")}`,
				at,
			);
		}
		if (trail.length > MAX_DEPTH) {
			throw new JinjaTemplateError(
				`Maximum Jinja template composition depth (${MAX_DEPTH}) exceeded`,
				at,
			);
		}
		const text = await Bun.file(real).text();
		this.texts.push(name, text);
		return { unit: { name, included }, path: real, dir: dirname(real), text };
	}

	/** The tokens of a file, with those of its included files in their place. */
	private async expand(
		file: SourceFile,
		trail: SourceFile[],
	): Promise<TemplateToken[]> {
		const out: TemplateToken[] = [];
		for (const token of lexTemplate(file.text, file.unit)) {
			if (token.type !== "statement") {
				out.push(token);
				continue;
			}
			if (token.tag === "import" || token.tag === "from") {
				const tag = parseImportTag(token.tag, token.payload);
				if (tag === undefined) throw invalidImport(token);
				const module = await this.readModule(tag.path, token.at, file);
				out.push({ ...token, module });
				continue;
			}
			const path =
				token.tag === "include" ? quotedPath(token.payload) : undefined;
			if (path === undefined) {
				out.push(token);
				continue;
			}
			const included = await this.insert(path, token.at, trail, true);
			out.push({ type: "file", edge: "start" });
			const inner = await this.expand(included, [...trail, included]);
			for (const innerToken of inner) out.push(innerToken);
			out.push({ type: "file", edge: "end" });
		}
		return out;
	}
}

function invalidImport({
	tag,
	payload,
	at,
}: {
	tag: string;
	payload: string;
	at: Place;
}): JinjaTemplateError {
	return new JinjaTemplateError(
		`This import tag is not valid: ${tag} ${payload}`,
		at,
	);
}

function findExtends(
	tokens: TemplateToken[],
): { path: string; at: Place } | undefined {
	for (const token of tokens) {
		if (token.type !== "statement" || token.tag !== "extends") continue;
		if (token.at.unit.included) {
			throw new JinjaTemplateError(
				"An included file cannot extend another file",
				token.at,
			);
		}
		const path = quotedPath(token.payload);
		if (path === undefined) {
			throw new JinjaTemplateError(
				'"extends" needs the name of a file in quotes',
				token.at,
			);
		}
		return { path, at: token.at };
	}
	return undefined;
}

/** Read the template with every file that it includes, extends and imports. */
export async function readTemplateSources(
	template: string,
	config: ShotputConfig,
): Promise<TemplateSources> {
	const root = await realpath(config.templateDir).catch(
		() => config.templateDir,
	);
	return new SourceReader(config, root).read(template);
}
