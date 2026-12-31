import { JinjaValueError, textOf } from "./checks";
import { type Refusal, inCaughtTextRefusal } from "../../heldText";
import type {
	Expression,
	FilterCall,
	Parameter,
	SetTarget,
} from "./expression";
import { ExpressionError } from "./expression";
import {
	type BlockCall,
	EXPRESSION_HELPERS,
	blockCallOf,
	expressionCode,
	callTagCode,
	filterCode,
	checkName,
} from "./expressionCode";
import type { ImportTag, ModuleSource } from "./imports";
import { JinjaTemplateError, type Place, type TemplateUnit } from "./lexer";
import { makeLoopContext } from "./scope";
import { isBlockedKey, itemsOf, makeMacro, writeKey } from "./values";

/** What the output holds for the parts that a run keeps apart. */
export interface HeldOutput {
	/** For a shell or sqlite placeholder of the template */
	live(placeholder: string): string;
	/** For the value of an expression */
	value(text: string): string;
}

type JinjaNode =
	| { kind: "text"; value: string }
	| { kind: "live"; value: string }
	/** `direct`: a block call alone, so its text is no value */
	| { kind: "output"; expr: Expression; direct: boolean }
	| {
			kind: "if";
			branches: Array<{
				cond: Expression;
				at: Place;
				body: JinjaAstNode[];
			}>;
			elseBody: JinjaAstNode[];
	  }
	| {
			kind: "for";
			targets: string[];
			iterable: Expression;
			filter?: Expression;
			body: JinjaAstNode[];
			elseBody: JinjaAstNode[];
	  }
	| { kind: "set"; targets: SetTarget[]; expr: Expression }
	| {
			kind: "setBlock";
			target: SetTarget;
			filters: FilterCall[];
			body: JinjaAstNode[];
	  }
	| {
			kind: "with";
			assignments: Array<{ name: string; value: Expression }>;
			body: JinjaAstNode[];
	  }
	| {
			kind: "macro";
			name: string;
			params: Parameter[];
			body: JinjaAstNode[];
	  }
	| {
			kind: "call";
			callee: Expression;
			callerParams: string[];
			body: JinjaAstNode[];
	  }
	| {
			kind: "filter";
			filters: FilterCall[];
			body: JinjaAstNode[];
	  }
	| { kind: "break" }
	| { kind: "continue" }
	/** What stands after it at the top of a file is not printed */
	| { kind: "extends" }
	| {
			kind: "import";
			module: ModuleSource;
			withContext: boolean;
			alias?: string | undefined;
			names: ImportTag["names"];
	  }
	| {
			kind: "block";
			name: string;
			scoped: boolean;
			required: boolean;
			body: JinjaAstNode[];
			at: Place;
	  };

export type JinjaAstNode = JinjaNode & { at?: Place };
export type JinjaBlock = Extract<JinjaAstNode, { kind: "block" }>;
type JinjaImport = Extract<JinjaAstNode, { kind: "import" }>;
/** The bodies of each block, that of the template first */
export type JinjaBlocks = Map<string, JinjaBlock[]>;

/** A file and those that it extends, as one. */
export interface LinkedFiles {
	/** The template first */
	files: JinjaAstNode[][];
	/** The files of `files` have their blocks together, an included file alone */
	blocks: Map<TemplateUnit, JinjaBlocks>;
}

export interface LinkedTemplate extends LinkedFiles {
	/** All imported files, also those that an imported file imports */
	modules: Map<ModuleSource, LinkedFiles>;
}

/** The filters and tests; a name that is not there is an error. */
export interface CodegenHelpers {
	hasFilter: (name: string) => boolean;
	hasTest: (name: string) => boolean;
	applyFilter: (
		name: string,
		value: unknown,
		args: unknown[],
		named?: Record<string, unknown>,
	) => unknown;
	applyTest: (name: string, value: unknown, args: unknown[]) => boolean;
}

/** One use of a block body. Uses that are the same share a function. */
interface BlockUse {
	fn: string;
	body: JinjaBlock;
	/** All bodies of the block, and which one this is */
	chain: JinjaBlock[];
	level: number;
	caught: boolean;
	/** The names from around a `scoped` block */
	names: string[];
	params: string[];
}

/** One for the template, and one for each imported file */
interface SharedCtx {
	template: LinkedTemplate;
	own: LinkedFiles;
	/** Set in an imported file: it keeps the names that it sets at its top */
	isModule: boolean;
	refusals: Refusal[];
	uses: Map<string, BlockUse>;
	/** The names at the top, which every block sees */
	top: Map<string, string>;
	bodyIds: Map<JinjaBlock, number>;
}

interface EmitCtx {
	parts: string[];
	shared: SharedCtx;
	/** The block body around this place */
	use: BlockUse | undefined;
	/** The text is not printed */
	dropped: boolean;
	at: Place | undefined;
	/** The shell and sqlite placeholders; the code names them by number. */
	live: string[];
	/** Where the statements stand; the code names them by number. */
	places: Place[];
	/** The JS variable that takes the text. */
	out: string;
	/** The text goes to an expression first, not straight to the output. */
	caught: boolean;
	/** Map from Jinja variable name -> unique JS variable identifier in scope. */
	locals: Map<string, string>;
	/** Jinja variable names already hoisted/declared in the current Jinja scope. */
	scopeOwned: Set<string>;
	loopDepth: number;
	varCounter: number;
	/** Which `caller` variables the code reads */
	used: Set<string>;
	helpers: CodegenHelpers;
}

function nextVar(ctx: EmitCtx): string {
	return `__v${ctx.varCounter++}`;
}

const VALID_IDENT_RE = /^[\p{ID_Start}_$][\p{ID_Continue}$]*$/u;

function assertValidIdent(name: string, ctx: EmitCtx, at = ctx.at): void {
	if (VALID_IDENT_RE.test(name) && !isBlockedKey(name)) return;
	throw new JinjaTemplateError(`Invalid Jinja identifier: ${name}`, at);
}

function nextLocal(ctx: EmitCtx): string {
	return `__l${ctx.varCounter++}`;
}

/** Mistakes that only the code shows, such as a filter that does not exist */
function atPlace<T>(emit: () => T, ctx: EmitCtx): T {
	try {
		return emit();
	} catch (error) {
		if (!(error instanceof ExpressionError)) throw error;
		throw new JinjaTemplateError(error.message, ctx.at);
	}
}

/** The text of a block is a value in an expression, so it is caught. */
function codeContext(ctx: EmitCtx) {
	const { locals, helpers, used } = ctx;
	return {
		local: (name: string): string | undefined => {
			const local = locals.get(name);
			if (local !== undefined && name === "caller") used.add(local);
			return local;
		},
		hasFilter: helpers.hasFilter,
		hasTest: helpers.hasTest,
		blockCall: (call: BlockCall) => emitBlockCall(call, true, ctx),
	};
}

function emitExpr(expr: Expression, ctx: EmitCtx): string {
	return atPlace(() => expressionCode(expr, codeContext(ctx)), ctx);
}

/** An error in the run names the statement that `__at` holds. */
function placeCode(ctx: EmitCtx, at = ctx.at): string {
	return at === undefined ? "" : `__at=${ctx.places.push(at) - 1}`;
}

const fail = (message: string, at?: Place): string =>
	`__fail(${JSON.stringify(new JinjaTemplateError(message, at).message)})`;

function blocksHere(ctx: EmitCtx): JinjaBlocks | undefined {
	return ctx.at && ctx.shared.own.blocks.get(ctx.at.unit);
}

/** The code for `super()` or `self.name()`; undefined for an ordinary name. */
function emitBlockCall(
	{ name, up }: BlockCall,
	caught: boolean,
	ctx: EmitCtx,
): string | undefined {
	const { use } = ctx;
	const names = use?.names ?? [];
	const args = use?.params ?? [];
	if (name !== undefined) {
		const chain = blocksHere(ctx)?.get(name);
		return chain && callBlock(chain, 0, caught, names, args, ctx);
	}
	if (use === undefined) return undefined;
	const level = use.level + up;
	if (level >= use.chain.length) {
		return fail(`The block "${use.body.name}" has no parent here`, ctx.at);
	}
	return callBlock(use.chain, level, caught, names, args, ctx);
}

function callBlock(
	chain: JinjaBlock[],
	level: number,
	caught: boolean,
	names: string[],
	args: string[],
	ctx: EmitCtx,
): string {
	const body = chain[level];
	if (body === undefined) return "''";
	if (body.required) {
		return fail(`The block "${body.name}" is required`, body.at);
	}
	const { uses, bodyIds } = ctx.shared;
	const id = bodyIds.get(body) ?? bodyIds.size;
	bodyIds.set(body, id);
	const key = `${id} ${caught} ${names.join(" ")}`;
	let use = uses.get(key);
	if (use === undefined) {
		const fn = `__b${uses.size}`;
		const params = names.map((_, i) => `__p${i}`);
		use = { fn, body, chain, level, caught, names, params };
		uses.set(key, use);
	}
	return `${use.fn}(${args.join(",")})`;
}

/** The code for a `block` tag. */
function emitBlockTag(node: JinjaBlock, ctx: EmitCtx): string {
	const chain = blocksHere(ctx)?.get(node.name) ?? [node];
	if (!node.scoped && !node.at.unit.included) {
		const { names = [], params = [] } = ctx.use ?? {};
		return callBlock(chain, 0, ctx.caught, names, params, ctx);
	}
	const { top } = ctx.shared;
	const seen = [...ctx.locals].filter(([name, js]) => top.get(name) !== js);
	const names = seen.map(([name]) => name);
	const args = seen.map(([, js]) => js);
	return callBlock(chain, 0, ctx.caught, names, args, ctx);
}

const MAX_BLOCK_CALLS = 200;

function emitBlockUse(use: BlockUse, topCtx: EmitCtx): void {
	const { body, params } = use;
	const ctx = childCtx(topCtx);
	ctx.use = use;
	ctx.caught = use.caught;
	ctx.dropped = false;
	ctx.at = body.at;
	ctx.out = nextVar(ctx);
	for (const [i, name] of use.names.entries()) {
		ctx.locals.set(name, params[i] ?? "undefined");
	}
	const endless = fail(`The block "${body.name}" calls itself`, body.at);
	ctx.parts.push(
		`function ${use.fn}(${params.join(",")}){if(++__depth>${MAX_BLOCK_CALLS})${endless};let ${ctx.out}='';const __from=__at;try{`,
	);
	hoistScopeVars(body.body, ctx);
	emitNodes(body.body, ctx);
	syncCounter(topCtx, ctx);
	ctx.parts.push(`__at=__from;return ${ctx.out};}finally{__depth--;}}`);
}

function childCtx(ctx: EmitCtx): EmitCtx {
	return {
		parts: ctx.parts,
		shared: ctx.shared,
		use: ctx.use,
		dropped: ctx.dropped,
		at: ctx.at,
		live: ctx.live,
		places: ctx.places,
		out: ctx.out,
		caught: ctx.caught,
		locals: new Map(ctx.locals),
		scopeOwned: new Set<string>(),
		loopDepth: ctx.loopDepth,
		varCounter: ctx.varCounter,
		used: ctx.used,
		helpers: ctx.helpers,
	};
}

/**
 * A context for text that is caught: it gets a buffer of its own, so `break`
 * and `continue` inside it leave the text before it alone.
 */
function caughtCtx(ctx: EmitCtx): EmitCtx {
	const inner = childCtx(ctx);
	inner.out = nextVar(inner);
	inner.caught = true;
	inner.dropped = false;
	return inner;
}

/** Caught text stays as it is: the place that puts it out inserts it. */
function emitValue(variable: string, ctx: EmitCtx): string {
	const text = `__text(${variable})`;
	return `${ctx.out}+=${variable}==null?'':${ctx.caught ? text : `__value(${text})`};`;
}

function syncCounter(parent: EmitCtx, child: EmitCtx): void {
	parent.varCounter = child.varCounter;
}

function importedNames({ alias, names }: JinjaImport): string[] {
	return alias === undefined ? names.map((name) => name.alias) : [alias];
}

const targetsOf = (
	node: Extract<JinjaAstNode, { kind: "set" | "setBlock" }>,
): SetTarget[] => (node.kind === "set" ? node.targets : [node.target]);

/**
 * Collect all Jinja variable names assigned (`set`, `setBlock`, `macro`, `import`) in
 * the current Jinja scope — recursing into `if`/`elif`/`else` (which do NOT
 * create a new scope in Jinja2) and stopping at scope-creating blocks (`for`,
 * `with`, `macro`, `call`, `setBlock`, `filter`).
 */
function collectScopeAssignedNames(
	nodes: JinjaAstNode[],
	out: Map<string, Place | undefined>,
): void {
	for (const node of nodes) {
		switch (node.kind) {
			case "set":
			case "setBlock":
				for (const { kind, name } of targetsOf(node)) {
					if (kind === "name" && !out.has(name)) out.set(name, node.at);
				}
				break;
			case "macro":
				if (!out.has(node.name)) out.set(node.name, node.at);
				break;
			case "import":
				for (const name of importedNames(node)) {
					if (!out.has(name)) out.set(name, node.at);
				}
				break;
			case "if":
				for (const branch of node.branches) {
					collectScopeAssignedNames(branch.body, out);
				}
				collectScopeAssignedNames(node.elseBody, out);
				break;
			default:
				break;
		}
	}
}

/**
 * Pre-declare every variable assigned in this Jinja scope (including inside
 * `if`/`elif`/`else` branches), initialized from its outer value (parent local
 * or `__name(__scope, name)`). This prevents both JS block-scoping bugs in `if`
 * and JS TDZ errors in `{% set y = y + 1 %}` inside `for`/`with`.
 */
function hoistScopeVars(nodes: JinjaAstNode[], ctx: EmitCtx): void {
	const assigned = new Map<string, Place | undefined>();
	collectScopeAssignedNames(nodes, assigned);
	for (const [name, at] of assigned) {
		assertValidIdent(name, ctx, at);
		if (ctx.scopeOwned.has(name)) continue;
		const outerVar = ctx.locals.get(name);
		const initExpr =
			outerVar !== undefined
				? outerVar
				: `__name(__scope,${JSON.stringify(name)})`;
		const jsVar = nextLocal(ctx);
		ctx.parts.push(`let ${jsVar}=${initExpr};`);
		ctx.locals.set(name, jsVar);
		ctx.scopeOwned.add(name);
	}
}

const usesLoop = (expr: Expression | undefined): boolean =>
	expr?.usesLoop ?? false;

function filtersReferenceLoop(filters: FilterCall[]): boolean {
	return filters.some(
		({ args }) =>
			args.list.some(usesLoop) ||
			args.named.some(({ value }) => usesLoop(value)),
	);
}

const targetReferencesLoop = (target: SetTarget): boolean =>
	target.kind === "key" && usesLoop(target.owner);

const paramsReferenceLoop = (params: Parameter[]): boolean =>
	params.some((param) => usesLoop(param.default));

const caughtReferencesLoop = (
	node: Extract<JinjaAstNode, { kind: "setBlock" | "filter" }>,
): boolean =>
	filtersReferenceLoop(node.filters) || nodesReferenceLoop(node.body);

function nodeReferencesLoop(node: JinjaAstNode): boolean {
	switch (node.kind) {
		case "output":
			return usesLoop(node.expr);
		case "set":
			return usesLoop(node.expr) || node.targets.some(targetReferencesLoop);
		case "if":
			return (
				node.branches.some(
					({ cond, body }) => usesLoop(cond) || nodesReferenceLoop(body),
				) || nodesReferenceLoop(node.elseBody)
			);
		case "for":
			return (
				[node.iterable, node.filter].some(usesLoop) ||
				[node.body, node.elseBody].some(nodesReferenceLoop)
			);
		case "with":
			return (
				node.assignments.some(({ value }) => usesLoop(value)) ||
				nodesReferenceLoop(node.body)
			);
		case "setBlock":
			return targetReferencesLoop(node.target) || caughtReferencesLoop(node);
		case "filter":
			return caughtReferencesLoop(node);
		case "call":
			return usesLoop(node.callee) || nodesReferenceLoop(node.body);
		case "macro":
			return paramsReferenceLoop(node.params) || nodesReferenceLoop(node.body);
		case "block":
			return node.scoped || node.at.unit.included;
		default:
			return false;
	}
}

function nodesReferenceLoop(nodes: JinjaAstNode[]): boolean {
	for (const node of nodes) {
		if (nodeReferencesLoop(node)) return true;
	}
	return false;
}

function emitFilterChain(
	valueExpr: string,
	filters: FilterCall[],
	ctx: EmitCtx,
): string {
	let code = valueExpr;
	for (const { name, args } of filters) {
		const value = code;
		code = atPlace(() => filterCode(name, value, args, codeContext(ctx)), ctx);
	}
	return code;
}

function bindScopeVar(name: string, rhsExpr: string, ctx: EmitCtx): void {
	assertValidIdent(name, ctx);
	const existing = ctx.locals.get(name);
	if (existing !== undefined && ctx.scopeOwned.has(name)) {
		ctx.parts.push(`${existing}=(${rhsExpr});`);
	} else {
		const jsVar = nextLocal(ctx);
		ctx.parts.push(`let ${jsVar}=(${rhsExpr});`);
		ctx.locals.set(name, jsVar);
		ctx.scopeOwned.add(name);
	}
	noteName(name, ctx);
}

/** Only a name that the file set itself can be imported from it. */
function noteName(
	name: string,
	ctx: EmitCtx,
	change: "add" | "delete" = "add",
): void {
	const { isModule, top } = ctx.shared;
	if (!isModule || ctx.locals.get(name) !== top.get(name)) return;
	ctx.parts.push(`__set.${change}(${JSON.stringify(name)});`);
}

/** Without context a file runs once, and all its imports share the result. */
function emitImportNode(node: JinjaImport, ctx: EmitCtx): void {
	const index = [...ctx.shared.template.modules.keys()].indexOf(node.module);
	const module = nextVar(ctx);
	let js = `(__modules[${index}]??=__m${index}({}))`;
	if (node.withContext) {
		const seen = [...ctx.locals].map(
			([name, local]) => `${JSON.stringify(name)}:${local}`,
		);
		js = `__m${index}({...__scope,${seen.join(",")}})`;
	}
	ctx.parts.push(`const ${module}=${js};`);
	if (node.alias !== undefined) bindScopeVar(node.alias, module, ctx);
	for (const { name, alias } of node.names) {
		const missing = fail(`"${node.module.name}" has no name "${name}"`, ctx.at);
		const key = JSON.stringify(name);
		const value = `${key} in ${module}?${module}[${key}]:${missing}`;
		bindScopeVar(alias, value, ctx);
	}
	for (const name of importedNames(node)) noteName(name, ctx, "delete");
}

function emitTarget(target: SetTarget, value: string, ctx: EmitCtx): void {
	if (target.kind === "name") {
		bindScopeVar(target.name, value, ctx);
		return;
	}
	const { key } = target;
	atPlace(() => checkName(key), ctx);
	const owner = emitExpr(target.owner, ctx);
	ctx.parts.push(`__setKey(${owner},${JSON.stringify(key)},${value});`);
}

function emitSetNode(
	{ targets, expr }: Extract<JinjaAstNode, { kind: "set" }>,
	ctx: EmitCtx,
): void {
	const value = emitExpr(expr, ctx);
	const [target, ...others] = targets;
	if (target !== undefined && others.length === 0) {
		emitTarget(target, value, ctx);
		return;
	}
	const items = nextVar(ctx);
	ctx.parts.push(`const ${items}=__toArray(${value});`);
	for (const [i, each] of targets.entries()) {
		emitTarget(each, `${items}[${i}]`, ctx);
	}
}

function emitSetBlockNode(
	node: Extract<JinjaAstNode, { kind: "setBlock" }>,
	ctx: EmitCtx,
): void {
	const inner = caughtCtx(ctx);
	ctx.parts.push(`let ${inner.out}='';`);
	hoistScopeVars(node.body, inner);
	emitNodes(node.body, inner);
	syncCounter(ctx, inner);
	const valVar = nextVar(ctx);
	const filtered =
		node.filters.length > 0
			? emitFilterChain(inner.out, node.filters, ctx)
			: inner.out;
	ctx.parts.push(`const ${valVar}=${filtered};`);
	emitTarget(node.target, valVar, ctx);
}

function emitTargetBindings(
	targets: string[],
	itemExpr: string,
	parts: string[],
	ctx: EmitCtx,
): void {
	if (targets.length <= 1) {
		const key = targets[0];
		if (key !== undefined) {
			assertValidIdent(key, ctx);
			const jsVar = nextLocal(ctx);
			parts.push(`let ${jsVar}=${itemExpr};`);
			ctx.locals.set(key, jsVar);
			ctx.scopeOwned.add(key);
		}
		return;
	}
	const tupleVar = nextVar(ctx);
	parts.push(
		`const ${tupleVar}=Array.isArray(${itemExpr})?${itemExpr}:[${itemExpr}];`,
	);
	for (let ti = 0; ti < targets.length; ti++) {
		const key = targets[ti];
		if (key === undefined) continue;
		assertValidIdent(key, ctx);
		const jsVar = nextLocal(ctx);
		parts.push(`let ${jsVar}=${tupleVar}[${ti}];`);
		ctx.locals.set(key, jsVar);
		ctx.scopeOwned.add(key);
	}
}

function emitForNode(
	node: Extract<JinjaAstNode, { kind: "for" }>,
	ctx: EmitCtx,
): void {
	const rawIterVar = nextVar(ctx);
	const iterVar = nextVar(ctx);
	const idxVar = nextVar(ctx);
	const needsLoop = nodesReferenceLoop(node.body);

	ctx.parts.push(
		`{const ${rawIterVar}=__toArray(${emitExpr(node.iterable, ctx)});`,
	);
	if (node.filter !== undefined) {
		const itemVar = nextVar(ctx);
		const filterCtx = childCtx(ctx);
		const filterParts: string[] = [];
		emitTargetBindings(node.targets, itemVar, filterParts, filterCtx);
		const condJs = emitExpr(node.filter, filterCtx);
		syncCounter(ctx, filterCtx);
		ctx.parts.push(
			`const ${iterVar}=[];for(let __fi=0;__fi<${rawIterVar}.length;__fi++){const ${itemVar}=${rawIterVar}[__fi];${filterParts.join("")}if(__isTruthy(${condJs}))${iterVar}.push(${itemVar});}`,
		);
	} else {
		ctx.parts.push(`const ${iterVar}=${rawIterVar};`);
	}

	if (node.elseBody.length > 0) {
		ctx.parts.push(`if(${iterVar}.length===0){`);
		const elseCtx = childCtx(ctx);
		hoistScopeVars(node.elseBody, elseCtx);
		emitNodes(node.elseBody, elseCtx);
		syncCounter(ctx, elseCtx);
		ctx.parts.push("}else{");
	}

	ctx.parts.push(
		`for(let ${idxVar}=0;${idxVar}<${iterVar}.length;${idxVar}++){`,
	);
	const bodyCtx = childCtx(ctx);
	emitTargetBindings(node.targets, `${iterVar}[${idxVar}]`, ctx.parts, bodyCtx);
	if (needsLoop) {
		const loopVar = nextLocal(bodyCtx);
		ctx.parts.push(`const ${loopVar}=__makeLoop(${iterVar},${idxVar},1);`);
		bodyCtx.locals.set("loop", loopVar);
		bodyCtx.scopeOwned.add("loop");
	}
	hoistScopeVars(node.body, bodyCtx);
	emitNodes(node.body, bodyCtx);
	syncCounter(ctx, bodyCtx);
	ctx.parts.push("}");
	if (node.elseBody.length > 0) {
		ctx.parts.push("}");
	}
	ctx.parts.push("}");
}

function emitMacroNode(
	node: Extract<JinjaAstNode, { kind: "macro" }>,
	ctx: EmitCtx,
): void {
	const bodyCtx = caughtCtx(ctx);
	const paramJsNames: string[] = [];
	for (const p of node.params) {
		assertValidIdent(p.name, ctx);
		const jsVar = nextLocal(bodyCtx);
		paramJsNames.push(jsVar);
		bodyCtx.locals.set(p.name, jsVar);
		bodyCtx.scopeOwned.add(p.name);
	}
	const callerJsVar = nextLocal(bodyCtx);
	if (!bodyCtx.scopeOwned.has("caller")) {
		bodyCtx.locals.set("caller", callerJsVar);
		bodyCtx.scopeOwned.add("caller");
	}

	// Ensure macro variable exists in enclosing scope before emitting body
	// (so recursive macros can call themselves).
	let macroJsVar = ctx.locals.get(node.name);
	if (macroJsVar === undefined || !ctx.scopeOwned.has(node.name)) {
		macroJsVar = nextLocal(ctx);
		ctx.parts.push(`let ${macroJsVar};`);
		ctx.locals.set(node.name, macroJsVar);
		ctx.scopeOwned.add(node.name);
		bodyCtx.locals.set(node.name, macroJsVar);
	}

	ctx.parts.push(
		`${macroJsVar}=__macro(${JSON.stringify(node.params.map(({ name }) => name))},function(${[callerJsVar, ...paramJsNames].join(",")}){let ${bodyCtx.out}='';const __from=__at;`,
	);
	for (let pi = 0; pi < node.params.length; pi++) {
		const p = node.params[pi];
		const pJs = paramJsNames[pi];
		if (p !== undefined && pJs !== undefined && p.default !== undefined) {
			ctx.parts.push(
				`if(${pJs}===undefined)${pJs}=(${emitExpr(p.default, bodyCtx)});`,
			);
		}
	}
	hoistScopeVars(node.body, bodyCtx);
	emitNodes(node.body, bodyCtx);
	syncCounter(ctx, bodyCtx);
	ctx.parts.push(
		`__at=__from;return ${bodyCtx.out};},${ctx.used.has(callerJsVar)});`,
	);
	noteName(node.name, ctx);
}

function emitCallNode(
	node: Extract<JinjaAstNode, { kind: "call" }>,
	ctx: EmitCtx,
): void {
	const callerVar = nextVar(ctx);
	const resVar = nextVar(ctx);
	const callerCtx = caughtCtx(ctx);
	const paramJsNames: string[] = [];
	for (const pName of node.callerParams) {
		assertValidIdent(pName, ctx);
		const jsVar = nextLocal(callerCtx);
		paramJsNames.push(jsVar);
		callerCtx.locals.set(pName, jsVar);
		callerCtx.scopeOwned.add(pName);
	}
	ctx.parts.push(
		`{const ${callerVar}=__macro(${JSON.stringify(node.callerParams)},function(${["_", ...paramJsNames].join(",")}){let ${callerCtx.out}='';const __from=__at;`,
	);
	hoistScopeVars(node.body, callerCtx);
	emitNodes(node.body, callerCtx);
	syncCounter(ctx, callerCtx);
	ctx.parts.push(`__at=__from;return ${callerCtx.out};},false);`);
	const text = atPlace(
		() => callTagCode(node.callee, callerVar, codeContext(ctx)),
		ctx,
	);
	ctx.parts.push(`const ${resVar}=${text};${emitValue(resVar, ctx)}}`);
}

function emitIfNode(
	node: Extract<JinjaAstNode, { kind: "if" }>,
	ctx: EmitCtx,
): void {
	// Jinja2 `if`/`elif`/`else` does NOT introduce a new variable scope:
	// all `set`/`macro` variables in branches are hoisted to the enclosing scope.
	for (let bi = 0; bi < node.branches.length; bi++) {
		const branch = node.branches[bi];
		if (branch === undefined) continue;
		ctx.at = branch.at;
		ctx.parts.push(
			`${bi === 0 ? "" : "else "}if(__isTruthy((${placeCode(ctx)},${emitExpr(branch.cond, ctx)}))){`,
		);
		emitNodes(branch.body, ctx);
		ctx.parts.push("}");
	}
	if (node.elseBody.length > 0) {
		ctx.parts.push("else{");
		emitNodes(node.elseBody, ctx);
		ctx.parts.push("}");
	}
}

function emitWithNode(
	node: Extract<JinjaAstNode, { kind: "with" }>,
	ctx: EmitCtx,
): void {
	ctx.parts.push("{");
	const withCtx = childCtx(ctx);
	for (const assignment of node.assignments) {
		assertValidIdent(assignment.name, ctx);
		// Evaluate RHS before shadowing the name in withCtx (prevents TDZ).
		const rhs = emitExpr(assignment.value, withCtx);
		const jsVar = nextLocal(withCtx);
		ctx.parts.push(`let ${jsVar}=(${rhs});`);
		withCtx.locals.set(assignment.name, jsVar);
		withCtx.scopeOwned.add(assignment.name);
	}
	hoistScopeVars(node.body, withCtx);
	emitNodes(node.body, withCtx);
	syncCounter(ctx, withCtx);
	ctx.parts.push("}");
}

function emitFilterNode(
	node: Extract<JinjaAstNode, { kind: "filter" }>,
	ctx: EmitCtx,
): void {
	const inner = caughtCtx(ctx);
	ctx.parts.push(`{let ${inner.out}='';`);
	hoistScopeVars(node.body, inner);
	emitNodes(node.body, inner);
	syncCounter(ctx, inner);
	const filtered = emitFilterChain(inner.out, node.filters, ctx);
	const resVar = nextVar(ctx);
	ctx.parts.push(`const ${resVar}=${filtered};${emitValue(resVar, ctx)}}`);
}

/** The nodes that only print. */
const PRINTS = new Set<JinjaAstNode["kind"]>([
	"text",
	"live",
	"output",
	"filter",
	"call",
	"block",
]);

function emitLiveNode(placeholder: string, ctx: EmitCtx): void {
	const { use } = ctx;
	if (ctx.caught && use !== undefined) {
		const { name, at } = use.body;
		const where = `the block "${name}" of ${at.unit.name}, whose text is a value here,`;
		ctx.shared.refusals.push(inCaughtTextRefusal(placeholder, where));
	}
	ctx.parts.push(`${ctx.out}+=__live(${ctx.live.push(placeholder) - 1});`);
}

function emitOutputNode(
	{ expr, direct }: Extract<JinjaAstNode, { kind: "output" }>,
	ctx: EmitCtx,
): void {
	const call = direct ? blockCallOf(expr) : undefined;
	const text = call && emitBlockCall(call, ctx.caught, ctx);
	if (text !== undefined) {
		ctx.parts.push(`${ctx.out}+=${text};`);
		return;
	}
	const v = nextVar(ctx);
	ctx.parts.push(`{const ${v}=(${emitExpr(expr, ctx)});${emitValue(v, ctx)}}`);
}

function emitNode(node: JinjaAstNode, ctx: EmitCtx): void {
	switch (node.kind) {
		case "text":
			ctx.parts.push(`${ctx.out}+=${JSON.stringify(node.value)};`);
			return;
		case "live":
			return emitLiveNode(node.value, ctx);
		case "output":
			return emitOutputNode(node, ctx);
		case "set":
			return emitSetNode(node, ctx);
		case "setBlock":
			return emitSetBlockNode(node, ctx);
		case "if":
			return emitIfNode(node, ctx);
		case "for":
			return emitForNode(node, ctx);
		case "with":
			return emitWithNode(node, ctx);
		case "macro":
			return emitMacroNode(node, ctx);
		case "call":
			return emitCallNode(node, ctx);
		case "filter":
			return emitFilterNode(node, ctx);
		case "block":
			ctx.parts.push(`${ctx.out}+=${emitBlockTag(node, ctx)};`);
			return;
		case "extends":
			ctx.dropped = true;
			return;
		case "import":
			return emitImportNode(node, ctx);
		case "break":
		case "continue":
			ctx.parts.push(`${node.kind};`);
			return;
	}
}

function emitNodes(nodes: JinjaAstNode[], ctx: EmitCtx): void {
	for (const node of nodes) {
		ctx.at = node.at ?? ctx.at;
		if (ctx.dropped && PRINTS.has(node.kind)) continue;
		if (node.at !== undefined) ctx.parts.push(`${placeCode(ctx)};`);
		emitNode(node, ctx);
	}
}

export interface LinkedRenderer {
	render: (ctx: Record<string, unknown>, held: HeldOutput) => string;
	refusals: Refusal[];
}

function failRun(message: string): never {
	throw new JinjaTemplateError(message);
}

/** What an import gives: the names that the file set at its top. */
function moduleOf(
	file: string,
	names: Record<string, unknown>,
	set: Set<string>,
): Record<PropertyKey, unknown> {
	const module: Record<PropertyKey, unknown> = Object.create(null);
	for (const name of set) {
		if (!name.startsWith("_")) module[name] = names[name];
	}
	Object.defineProperty(module, Symbol.toPrimitive, {
		value: () => {
			throw new JinjaValueError(
				`"${file}" is imported, so it has names but no text`,
			);
		},
	});
	return module;
}

function emitFiles(ctx: EmitCtx): void {
	const { own, uses, isModule } = ctx.shared;
	// The files share their names at the top, so a block of any file sees them.
	for (const nodes of own.files) hoistScopeVars(nodes, ctx);
	for (const nodes of own.files) {
		ctx.dropped = isModule;
		emitNodes(nodes, ctx);
	}
	// A body can add uses while this runs.
	for (const use of uses.values()) emitBlockUse(use, ctx);
}

/** An imported file is a function in the code of the template. */
function emitModule(
	index: number,
	{ name }: ModuleSource,
	own: LinkedFiles,
	main: EmitCtx,
): void {
	const locals = new Map<string, string>();
	const ctx: EmitCtx = {
		...main,
		shared: newShared(main.shared.template, own, locals, main.shared.refusals),
		use: undefined,
		at: undefined,
		locals,
		scopeOwned: new Set<string>(),
	};
	ctx.shared.isModule = true;
	ctx.parts.push(`function __m${index}(__scope){const __set=new Set();`);
	emitFiles(ctx);
	syncCounter(main, ctx);
	const names = [...locals].map(([key, js]) => `${JSON.stringify(key)}:${js}`);
	ctx.parts.push(
		`return __module(${JSON.stringify(name)},{${names.join(",")}},__set);}`,
	);
}

function newShared(
	template: LinkedTemplate,
	own: LinkedFiles,
	top: Map<string, string>,
	refusals: Refusal[],
): SharedCtx {
	return {
		template,
		own,
		isModule: false,
		refusals,
		uses: new Map(),
		top,
		bodyIds: new Map(),
	};
}

function emitTemplate(ctx: EmitCtx): string {
	ctx.parts.push("try{");
	emitFiles(ctx);
	const { modules } = ctx.shared.template;
	for (const [index, [module, own]] of [...modules].entries()) {
		emitModule(index, module, own, ctx);
	}
	ctx.parts.push("return __out;}catch(__error){throw __locate(__error,__at);}");
	return ctx.parts.join("\n");
}

/** Only a mistake of the template gets a place; other errors stay as they are. */
function locate(error: unknown, at: Place | undefined): unknown {
	return error instanceof JinjaValueError
		? new JinjaTemplateError(error.message, at)
		: error;
}

export function compileJinjaAstToAot(
	template: LinkedTemplate,
	helpers: CodegenHelpers,
): LinkedRenderer {
	const locals = new Map<string, string>();
	const shared = newShared(template, template, locals, []);
	const ctx: EmitCtx = {
		parts: [
			'"use strict";let __out="";let __last;let __at=-1;let __depth=0;const __modules=[];',
		],
		shared,
		use: undefined,
		dropped: false,
		at: undefined,
		live: [],
		places: [],
		out: "__out",
		caught: false,
		locals,
		scopeOwned: new Set<string>(),
		loopDepth: 0,
		varCounter: 0,
		used: new Set(),
		helpers,
	};
	const code = emitTemplate(ctx);
	const fixed = {
		...EXPRESSION_HELPERS,
		__applyFilter: helpers.applyFilter,
		__applyTest: helpers.applyTest,
		__fail: failRun,
		__locate: (error: unknown, at: number) => locate(error, ctx.places[at]),
		__macro: makeMacro,
		__makeLoop: makeLoopContext,
		__module: moduleOf,
		__setKey: writeKey,
		__text: textOf,
		__toArray: itemsOf,
	};
	const run = new Function(
		...Object.keys(fixed),
		"__scope",
		"__live",
		"__value",
		code,
	) as (...values: unknown[]) => string;
	const render: LinkedRenderer["render"] = (scope, held) =>
		run(
			...Object.values(fixed),
			scope,
			(index: number) => held.live(ctx.live[index] ?? ""),
			held.value,
		);
	return { render, refusals: shared.refusals };
}
