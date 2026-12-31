import type { ShotputConfig } from "../../config";
import {
	type Refusal,
	holdValue,
	inCaughtTextRefusal,
	liveReference,
	refuseFirst,
} from "../../heldText";
import {
	type HeldOutput,
	type JinjaAstNode,
	type JinjaBlock,
	type JinjaBlocks,
	type LinkedFiles,
	type LinkedTemplate,
	compileJinjaAstToAot,
} from "./codegen";
import {
	JinjaTemplateError,
	type Place,
	type TemplateToken,
	type TemplateUnit,
	isPlaceholder,
	lexTemplate,
	separateLiveTokens,
} from "./lexer";
import { quotedPath, readTemplateSources, singleKey } from "./sources";
import { isBlockCall } from "./blockCalls";
import { ExpressionError, ExpressionReader } from "./expression";
import { type ModuleSource, parseImportTag } from "./imports";
import {
	JinjaValueError,
	isTruthy,
	itemsOf,
	math,
	strip,
	textOf,
} from "./values";

export interface CompiledJinjaRenderer {
	(ctx: Record<string, unknown>, held?: HeldOutput): string;
	/** Why this template must not run */
	refusals?: Refusal[];
	/** The template has nested placeholders, see `holdValue` */
	whole?: boolean;
}

const asWritten: HeldOutput = {
	live: (placeholder) => placeholder,
	value: (text) => text,
};

const COMPILED_CACHE_CAP = 256;
const compiledTemplateCache = new Map<string, CompiledTemplate>();
type Node = JinjaAstNode;

interface CompiledTemplate {
	render: CompiledJinjaRenderer;
}

function evictOldestIfNeeded<K, V>(cache: Map<K, V>, cap: number): void {
	if (cache.size >= cap) {
		const firstKey = cache.keys().next().value;
		if (firstKey !== undefined) cache.delete(firstKey);
	}
}

type Filter = {
	/** The names of the arguments after the value */
	params: string[];
	run: (value: unknown, ...args: unknown[]) => unknown;
};

const FILTERS = new Map<string, Filter>([
	[
		"trim",
		{ params: ["chars"], run: (value, chars) => strip(textOf(value), chars) },
	],
	["upper", { params: [], run: (value) => textOf(value).toUpperCase() }],
	["lower", { params: [], run: (value) => textOf(value).toLowerCase() }],
	[
		"default",
		{
			params: ["default_value", "boolean"],
			run: (value, instead = "", boolean = false) =>
				value === undefined || (isTruthy(boolean) && !isTruthy(value))
					? instead
					: value,
		},
	],
	["length", { params: [], run: (value) => itemsOf(value).length }],
]);

/** The rest of a division. A missing value is no number and is refused. */
const restOf = (value: unknown, by: unknown): unknown => math("%", value, by);

const TESTS = new Map<string, Filter>([
	[
		"divisibleby",
		{ params: ["num"], run: (value, by) => restOf(value, by) === 0 },
	],
	["defined", { params: [], run: (value) => value !== undefined }],
	["undefined", { params: [], run: (value) => value === undefined }],
	["odd", { params: [], run: (value) => restOf(value, 2) === 1 }],
	["even", { params: [], run: (value) => restOf(value, 2) === 0 }],
]);

function applyFilter(
	name: string,
	value: unknown,
	args: unknown[],
	named: Record<string, unknown> = {},
): unknown {
	const filter = FILTERS.get(name);
	if (!filter) return value;
	const { params, run } = filter;
	const all = [...args];
	for (const [key, item] of Object.entries(named)) {
		const place = params.indexOf(key);
		if (place < args.length) {
			throw new JinjaValueError(`"${name}" cannot take the argument "${key}"`);
		}
		all[place] = item;
	}
	checkCount(name, all, params);
	return run(value, ...all);
}

function applyTest(name: string, value: unknown, args: unknown[]): boolean {
	const test = TESTS.get(name);
	if (!test) return false;
	checkCount(name, args, test.params);
	return test.run(value, ...args) === true;
}

function checkCount(name: string, args: unknown[], params: string[]): void {
	if (args.length > params.length) {
		throw new JinjaValueError(
			`"${name}" takes at most ${params.length} arguments`,
		);
	}
}

const STOP_NONE = 0;
const STOP_ELIF = 1 << 0;
const STOP_ELSE = 1 << 1;
const STOP_ENDIF = 1 << 2;
const STOP_ENDFOR = 1 << 3;
const STOP_ENDWITH = 1 << 4;
const STOP_ENDMACRO = 1 << 5;
const STOP_ENDSET = 1 << 6;
const STOP_ENDFILTER = 1 << 7;
const STOP_ENDCALL = 1 << 8;
const STOP_ENDBLOCK = 1 << 9;

const STOP_TAG_MAP: Record<string, number> = {
	elif: STOP_ELIF,
	else: STOP_ELSE,
	endif: STOP_ENDIF,
	endfor: STOP_ENDFOR,
	endwith: STOP_ENDWITH,
	endmacro: STOP_ENDMACRO,
	endset: STOP_ENDSET,
	endfilter: STOP_ENDFILTER,
	endcall: STOP_ENDCALL,
	endblock: STOP_ENDBLOCK,
};

function stopBitForTag(tag: string): number {
	return STOP_TAG_MAP[tag] ?? STOP_NONE;
}

type StatementToken = Extract<TemplateToken, { type: "statement" }>;

const BLOCK_NAME = /^[a-zA-Z_][a-zA-Z0-9_]*$/;

class Parser {
	private readonly tokens: TemplateToken[];
	private index = 0;
	private lastStopTag: string | undefined;
	private lastStop: StatementToken | undefined;
	/** `break` and `continue` have a loop to act on. */
	private inLoop = false;
	/** The blocks around the current token that catch their text. */
	private readonly catching: string[] = [];
	/** For the shell and sqlite placeholders inside those blocks */
	readonly refusals: Refusal[] = [];
	/** How many tags are open around the current token */
	private depth = -1;
	private extended = false;
	/** The blocks of this file, and those of each file that it includes */
	readonly blocks = new Map<TemplateUnit, Map<string, JinjaBlock>>();
	/** The files that this file imports */
	readonly modules = new Set<ModuleSource>();

	constructor(tokens: TemplateToken[]) {
		this.tokens = tokens;
	}

	parse(): Node[] {
		return this.parseNodes(STOP_NONE);
	}

	/** Read the whole text of a tag. An error names the line that it is in. */
	private read<T>(
		{ text, at, line }: { text: string; at: Place; line: number },
		read: (reader: ExpressionReader) => T,
	): T {
		try {
			const reader = new ExpressionReader(text);
			const value = read(reader);
			reader.expectEnd();
			return value;
		} catch (error) {
			if (!(error instanceof ExpressionError)) throw error;
			const before = text.slice(0, error.position).split("\n").length - 1;
			const message = isPlaceholder(text)
				? "A placeholder has to stand between {% raw %} and {% endraw %}"
				: error.message;
			throw new JinjaTemplateError(message, {
				unit: at.unit,
				line: line + before,
			});
		}
	}

	private readTag<T>(
		token: StatementToken,
		read: (reader: ExpressionReader) => T,
	): T {
		this.index++;
		return this.read({ ...token, text: token.payload }, read);
	}

	private parseStatement(token: StatementToken): Node | undefined {
		switch (token.tag) {
			case "if":
				return this.parseIf(token);
			case "for":
				return this.parseFor(token);
			case "set":
				return this.parseSet(token);
			case "with":
				return this.parseWith(token);
			case "macro":
				return this.parseMacro(token);
			case "filter":
				return this.parseFilter(token);
			case "call":
				return this.parseCall(token);
			case "break":
			case "continue":
				if (!this.inLoop) {
					throw new JinjaTemplateError(
						`"{% ${token.tag} %}" stands outside of a loop. A macro, call or block tag inside a loop does not count as part of it.`,
						token.at,
					);
				}
				this.index++;
				return { kind: token.tag };
			case "block":
				return this.parseBlock(token);
			case "extends":
				return this.parseExtends(token);
			case "from":
			case "import":
				return this.parseImport(token);
			default:
				this.index++;
				return undefined;
		}
	}

	private parseNodes(stopMask: number): Node[] {
		this.lastStopTag = undefined;
		this.lastStop = undefined;
		this.depth++;
		const nodes: Node[] = [];
		while (this.index < this.tokens.length) {
			const token = this.tokens[this.index];
			if (token === undefined) break;
			if (token.type === "statement") {
				if ((stopMask & stopBitForTag(token.tag)) !== 0) {
					this.lastStopTag = token.tag;
					this.lastStop = token;
					this.index++;
					this.depth--;
					return nodes;
				}
				const node = this.parseStatement(token);
				if (node !== undefined) nodes.push({ ...node, at: token.at });
				continue;
			}
			this.index++;
			if (token.type === "file") continue;
			nodes.push(this.parsePrinted(token));
		}
		this.depth--;
		this.lastStopTag = undefined;
		return nodes;
	}

	private parsePrinted(
		token: Extract<TemplateToken, { type: "text" | "live" | "output" }>,
	): Node {
		if (token.type === "output") {
			const { expr: text, at } = token;
			const expr = this.read({ ...token, text }, (r) => r.values());
			return { kind: "output", expr, direct: isBlockCall(text), at };
		}
		const block = this.catching.at(-1);
		if (token.type === "live" && block !== undefined) {
			this.refusals.push(inCaughtTextRefusal(token.value, block));
		}
		return { kind: token.type, value: token.value };
	}

	private parseImport({ tag, payload, module }: StatementToken) {
		this.index++;
		const parsed = parseImportTag(tag, payload);
		if (parsed === undefined || module === undefined) return undefined;
		this.modules.add(module);
		const { withContext, alias, names } = parsed;
		return { kind: "import" as const, module, withContext, alias, names };
	}

	private parseExtends({ payload, at }: StatementToken): Node {
		this.index++;
		if (this.depth > 0) {
			throw new JinjaTemplateError(
				'"extends" cannot stand inside another tag',
				at,
			);
		}
		if (this.extended) {
			throw new JinjaTemplateError('"extends" stands twice in this file', at);
		}
		if (quotedPath(payload) === undefined) {
			throw new JinjaTemplateError(
				'"extends" needs the name of a file in quotes',
				at,
			);
		}
		this.extended = true;
		return { kind: "extends" };
	}

	private parseBlock({ payload, at }: StatementToken): Node {
		this.index++;
		const [name = "", ...flags] = payload.trim().split(/\s+/);
		const isKnown = flags.every((f) => f === "scoped" || f === "required");
		if (!BLOCK_NAME.test(name) || !isKnown) {
			throw new JinjaTemplateError(
				`This block tag is not valid: ${payload}`,
				at,
			);
		}
		const own = this.blocks.get(at.unit) ?? new Map<string, JinjaBlock>();
		this.blocks.set(at.unit, own);
		if (own.has(name)) {
			throw new JinjaTemplateError(
				`The block "${name}" stands twice in this file`,
				at,
			);
		}
		const block: JinjaBlock = {
			kind: "block",
			name,
			scoped: flags.includes("scoped"),
			required: flags.includes("required"),
			body: [],
			at,
		};
		own.set(name, block);
		block.body = this.parseInLoop(false, () => this.parseNodes(STOP_ENDBLOCK));
		this.checkEndblock(block);
		return block;
	}

	private checkEndblock({ name, at }: JinjaBlock): void {
		const end = this.tokens[this.index - 1];
		if (
			this.lastStopTag !== "endblock" ||
			end?.type !== "statement" ||
			end.at.unit !== at.unit
		) {
			throw new JinjaTemplateError(
				`The block "${name}" does not end in this file`,
				at,
			);
		}
		const endName = end.payload.trim();
		if (endName !== "" && endName !== name) {
			throw new JinjaTemplateError(
				`The block "${name}" ends with the name "${endName}"`,
				end.at,
			);
		}
	}

	private parseInLoop(inLoop: boolean, parse: () => Node[]): Node[] {
		const outer = this.inLoop;
		this.inLoop = inLoop;
		const nodes = parse();
		this.inLoop = outer;
		return nodes;
	}

	/** Parse a body whose text becomes a string for an expression or filter. */
	private parseCaught(stopMask: number, block: string): Node[] {
		this.catching.push(block);
		const nodes = this.parseNodes(stopMask);
		this.catching.pop();
		return nodes;
	}

	private parseIf(first: StatementToken): Node {
		const branches: Extract<Node, { kind: "if" }>["branches"] = [];
		let elseBody: Node[] = [];
		this.index++;
		for (let token: StatementToken | undefined = first; token !== undefined;) {
			const { at, payload: text } = token;
			const cond = this.read({ ...token, text }, (r) => r.values(false));
			const body = this.parseNodes(STOP_ELIF | STOP_ELSE | STOP_ENDIF);
			branches.push({ cond, at, body });
			token = this.lastStopTag === "elif" ? this.lastStop : undefined;
		}
		if (this.lastStopTag === "else") elseBody = this.parseNodes(STOP_ENDIF);
		return { kind: "if", branches, elseBody };
	}

	private parseFor(token: StatementToken): Node {
		const head = this.readTag(token, (r) => {
			const targets = r.names();
			r.expect("in");
			const iterable = r.values(false);
			return r.accept("if")
				? { targets, iterable, filter: r.value() }
				: { targets, iterable };
		});
		const body = this.parseInLoop(true, () =>
			this.parseNodes(STOP_ELSE | STOP_ENDFOR),
		);
		const elseBody =
			this.lastStopTag === "else" ? this.parseNodes(STOP_ENDFOR) : [];
		return { kind: "for", ...head, body, elseBody };
	}

	private parseSet(token: StatementToken): Node {
		const { at } = token;
		const { target, expr, filters } = this.readTag(token, (r) => {
			const target = r.setTarget();
			if (r.accept("=")) return { target, expr: r.values(), filters: [] };
			return { target, filters: r.accept("|") ? r.filterCalls() : [] };
		});
		if (expr !== undefined) return { kind: "set", target, expr };
		const names = target.kind === "names" ? target.names : [];
		const [name] = names;
		if (name === undefined || names.length > 1) {
			throw new JinjaTemplateError("A block set needs one name", at);
		}
		const body = this.parseCaught(STOP_ENDSET, `the block set "${name}"`);
		return { kind: "setBlock", name, filters, body };
	}

	private parseWith(token: StatementToken): Node {
		const assignments = this.readTag(token, (r) => r.assignments());
		const body = this.parseNodes(STOP_ENDWITH);
		return { kind: "with", assignments, body };
	}

	private parseMacro(token: StatementToken): Node {
		const { name, params } = this.readTag(token, (r) => ({
			name: r.name(),
			params: r.atEnd() ? [] : r.parameters(),
		}));
		const body = this.parseInLoop(false, () =>
			this.parseCaught(STOP_ENDMACRO, `the macro "${name}"`),
		);
		return { kind: "macro", name, params, body };
	}

	private parseFilter(token: StatementToken): Node {
		const filters = this.readTag(token, (r) => r.filterCalls());
		const body = this.parseCaught(STOP_ENDFILTER, "a filter block");
		return { kind: "filter", filters, body };
	}

	private parseCall(token: StatementToken): Node {
		const { params, callee } = this.readTag(token, (r) => ({
			params: token.payload.startsWith("(") ? r.parameters() : [],
			callee: r.value(),
		}));
		if (params.some((param) => param.default !== undefined)) {
			throw new JinjaTemplateError(
				"The names of a call tag cannot have a default",
				token.at,
			);
		}
		const body = this.parseInLoop(false, () =>
			this.parseCaught(STOP_ENDCALL, "a call block"),
		);
		const callerParams = params.map(({ name }) => name);
		return { kind: "call", callee, callerParams, body };
	}
}

interface Linking {
	refusals: Refusal[];
	whole: boolean;
	/** The imported files; a file that they import comes behind them */
	modules: Set<ModuleSource>;
}

/** Parse each file by itself and bring the bodies of each block together. */
function linkFiles(chain: TemplateToken[][], linking: Linking): LinkedFiles {
	const files: Node[][] = [];
	const blocks = new Map<TemplateUnit, JinjaBlocks>();
	const shared: JinjaBlocks = new Map();
	for (const fileTokens of chain) {
		const separated = separateLiveTokens(fileTokens);
		const parser = new Parser(separated.tokens);
		files.push(parser.parse());
		linking.refusals.push(...separated.refusals, ...parser.refusals);
		linking.whole ||= separated.whole;
		for (const module of parser.modules) linking.modules.add(module);
		for (const [unit, own] of parser.blocks) {
			const target: JinjaBlocks = unit.included ? new Map() : shared;
			blocks.set(unit, target);
			for (const [name, block] of own) {
				target.set(name, [...(target.get(name) ?? []), block]);
			}
		}
	}
	return { files, blocks };
}

function linkTemplate(chain: TemplateToken[][]): {
	template: LinkedTemplate;
	refusals: Refusal[];
	whole: boolean;
} {
	const linking: Linking = {
		refusals: [],
		whole: false,
		modules: new Set(),
	};
	const main = linkFiles(chain, linking);
	const modules = new Map<ModuleSource, LinkedFiles>();
	// Linking a file can add the files that it imports while this runs.
	for (const module of linking.modules) {
		modules.set(module, linkFiles(module.chain, linking));
	}
	const { refusals, whole } = linking;
	return { template: { ...main, modules }, refusals, whole };
}

function compileValid(chain: TemplateToken[][]): CompiledTemplate {
	const { template, refusals, whole } = linkTemplate(chain);
	const compiled = compileJinjaAstToAot(template, {
		hasFilter: (name) => FILTERS.has(name),
		hasTest: (name) => TESTS.has(name),
		applyFilter,
		applyTest,
	});
	const render: CompiledJinjaRenderer = (ctx, held = asWritten) =>
		compiled.render(ctx, held);
	refusals.push(...compiled.refusals);
	return { render: Object.assign(render, { refusals, whole }) };
}

/** An error of the author fails the run, also of a template compiled before. */
function compileTemplate(chain: TemplateToken[][]): CompiledTemplate {
	try {
		return compileValid(chain);
	} catch (error) {
		if (!(error instanceof JinjaTemplateError)) throw error;
		const render = (): string => {
			throw error;
		};
		return { render };
	}
}

export function buildJinjaContext(
	config: ShotputConfig,
): Record<string, unknown> {
	const context = config.context ?? {};
	const params = config.params ?? {};
	const env = typeof process !== "undefined" ? process.env : {};
	return {
		context,
		params,
		env,
		...context,
	};
}

/** Render with the references and marks of this run. */
export function renderJinja(
	renderer: CompiledJinjaRenderer,
	config: ShotputConfig,
): string {
	refuseFirst(config, renderer.refusals);
	return renderer(buildJinjaContext(config), {
		live: (placeholder) => liveReference(config, placeholder),
		value: (text) => holdValue(config, text, renderer.whole),
	});
}

/** The compiled template with this key. The key holds the text of every file. */
function compiledFor(
	key: string,
	chain: () => TemplateToken[][],
): CompiledJinjaRenderer {
	const cached = compiledTemplateCache.get(key);
	if (cached !== undefined) return cached.render;
	const compiled = compileTemplate(chain());
	evictOldestIfNeeded(compiledTemplateCache, COMPILED_CACHE_CAP);
	compiledTemplateCache.set(key, compiled);
	return compiled.render;
}

const READS_FILES = new Set(["extends", "from", "import"]);

function findFileTag(tokens: TemplateToken[]): Place | undefined {
	for (const token of tokens) {
		if (token.type === "statement" && READS_FILES.has(token.tag)) {
			return token.at;
		}
	}
	return undefined;
}

/** Without a run there is no folder to read other files from. */
export function getCompiledJinjaRenderer(
	template: string,
): CompiledJinjaRenderer {
	const mayReadFiles =
		template.includes("extends") || template.includes("import");
	const at = mayReadFiles ? findFileTag(lexTemplate(template)) : undefined;
	if (at !== undefined) {
		throw new JinjaTemplateError(
			"A template that is compiled before the run, or that a placeholder names, does not support extends/import. Use shotput().template(...).run().",
			at,
		);
	}
	return compiledFor(singleKey(template), () => [lexTemplate(template)]);
}

export async function renderJinjaTemplate(
	template: string,
	config: ShotputConfig,
	precompiled?: CompiledJinjaRenderer,
): Promise<string> {
	if (precompiled !== undefined) {
		return renderJinja(precompiled, config);
	}
	const { key, chain } = await readTemplateSources(template, config);
	return renderJinja(
		compiledFor(key, () => chain),
		config,
	);
}
