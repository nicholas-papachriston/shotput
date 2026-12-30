import { type Refusal, inCaughtTextRefusal } from "../../heldText";
import { findBlockCalls, isBlockCall } from "./blockCalls";
import { JinjaTemplateError, type Place, type TemplateUnit } from "./lexer";
import {
	createNamespace,
	isBlockedProp,
	makeLoopContext,
	rewriteIdentifiersForScope,
	safePropGet,
	safeScopeGet,
} from "./scope";

/** What the output holds for the parts that a run keeps apart. */
export interface HeldOutput {
	/** For a shell or sqlite placeholder of the template */
	live(placeholder: string): string;
	/** For the value of an expression */
	value(text: string): string;
}

export interface JinjaMacroParam {
	name: string;
	defaultExpr?: string;
}

type JinjaNode =
	| { kind: "text"; value: string }
	| { kind: "live"; value: string }
	| { kind: "output"; expr: string }
	| {
			kind: "if";
			branches: Array<{ cond: string; body: JinjaAstNode[] }>;
			elseBody: JinjaAstNode[];
	  }
	| {
			kind: "for";
			targets: string[];
			iterableExpr: string;
			filterExpr?: string;
			body: JinjaAstNode[];
			elseBody: JinjaAstNode[];
	  }
	| { kind: "set"; name: string; expr: string }
	| { kind: "setAttr"; target: string; prop: string; expr: string }
	| {
			kind: "setBlock";
			name: string;
			filters: Array<{ name: string; args: string[] }>;
			body: JinjaAstNode[];
	  }
	| {
			kind: "with";
			assignments: Array<{ name: string; expr: string }>;
			body: JinjaAstNode[];
	  }
	| {
			kind: "macro";
			name: string;
			params: JinjaMacroParam[];
			body: JinjaAstNode[];
	  }
	| {
			kind: "call";
			calleeExpr: string;
			callerParams: string[];
			body: JinjaAstNode[];
	  }
	| {
			kind: "filter";
			filters: Array<{ name: string; args: string[] }>;
			body: JinjaAstNode[];
	  }
	| { kind: "break" }
	| { kind: "continue" }
	/** What stands after it at the top of a file is not printed */
	| { kind: "extends" }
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
/** The bodies of each block, that of the template first */
export type JinjaBlocks = Map<string, JinjaBlock[]>;

/** The template and the files that it extends, as one. */
export interface LinkedTemplate {
	/** The template first */
	files: JinjaAstNode[][];
	/** The files of `files` have their blocks together, an included file alone */
	blocks: Map<TemplateUnit, JinjaBlocks>;
	/** An expression that cannot be compiled is an error */
	strict: boolean;
}

export interface CodegenHelpers {
	isTruthy: (value: unknown) => boolean;
	toArray: (value: unknown) => unknown[];
	applyFilter: (name: string, value: unknown, args: unknown[]) => unknown;
	applyTest: (name: string, value: unknown, args: unknown[]) => boolean;
	compileExprToJs: (expr: string) => string;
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

/** One for the whole template */
interface SharedCtx {
	template: LinkedTemplate;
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
	helpers: CodegenHelpers;
}

function nextVar(ctx: EmitCtx): string {
	return `__v${ctx.varCounter++}`;
}

const VALID_IDENT_RE = /^[a-zA-Z_$][a-zA-Z0-9_$]*$/;

function assertValidIdent(name: string, ctx: EmitCtx, at = ctx.at): void {
	if (VALID_IDENT_RE.test(name)) return;
	const message = `Invalid Jinja identifier: ${name}`;
	throw ctx.shared.template.strict
		? new JinjaTemplateError(message, at)
		: new Error(message);
}

function nextLocal(ctx: EmitCtx): string {
	return `__l${ctx.varCounter++}`;
}

function emitExpr(expr: string, ctx: EmitCtx): string {
	const { text, locals } = replaceBlockCalls(expr, ctx);
	const rawJs = ctx.helpers.compileExprToJs(text);
	const js = rewriteIdentifiersForScope(rawJs, locals);
	if (ctx.shared.template.strict) assertExpression(js, expr, ctx);
	return js;
}

function assertExpression(js: string, expr: string, ctx: EmitCtx): void {
	try {
		new Function(`"use strict";let __last;return (${js}\n);`);
	} catch {
		throw new JinjaTemplateError(
			`This expression cannot be read: ${expr}`,
			ctx.at,
		);
	}
}

/**
 * Give each block call in an expression a name that the expression does not
 * have. The text of the block is a value there, so it is caught.
 */
function replaceBlockCalls(
	expr: string,
	ctx: EmitCtx,
): { text: string; locals: Map<string, string> } {
	const calls = findBlockCalls(expr);
	if (calls.length === 0) return { text: expr, locals: ctx.locals };
	let prefix = "__block";
	while (expr.includes(prefix)) prefix += "_";
	const locals = new Map(ctx.locals);
	let text = "";
	let last = 0;
	for (const [i, { start, end, name, up }] of calls.entries()) {
		const js = emitBlockCall(name, up, true, ctx);
		if (js === undefined) continue;
		locals.set(`${prefix}${i}`, `(()=>${js})`);
		text += `${expr.slice(last, start)}${prefix}${i}()`;
		last = end;
	}
	return { text: text + expr.slice(last), locals };
}

const fail = (message: string, at?: Place): string =>
	`__fail(${JSON.stringify(new JinjaTemplateError(message, at).message)})`;

function blocksHere(ctx: EmitCtx): JinjaBlocks | undefined {
	return ctx.at && ctx.shared.template.blocks.get(ctx.at.unit);
}

/** The code for `super()` or `self.name()`; undefined for an ordinary name. */
function emitBlockCall(
	name: string | undefined,
	up: number,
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
		`function ${use.fn}(${params.join(",")}){if(++__depth>${MAX_BLOCK_CALLS})${endless};let ${ctx.out}='';try{`,
	);
	hoistScopeVars(body.body, ctx);
	emitNodes(body.body, ctx);
	syncCounter(topCtx, ctx);
	ctx.parts.push(`return ${ctx.out};}finally{__depth--;}}`);
}

function childCtx(ctx: EmitCtx): EmitCtx {
	return {
		parts: ctx.parts,
		shared: ctx.shared,
		use: ctx.use,
		dropped: ctx.dropped,
		at: ctx.at,
		live: ctx.live,
		out: ctx.out,
		caught: ctx.caught,
		locals: new Map(ctx.locals),
		scopeOwned: new Set<string>(),
		loopDepth: ctx.loopDepth,
		varCounter: ctx.varCounter,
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
	const text = `String(${variable})`;
	return `${ctx.out}+=${variable}==null?'':${ctx.caught ? text : `__value(${text})`};`;
}

function syncCounter(parent: EmitCtx, child: EmitCtx): void {
	parent.varCounter = child.varCounter;
}

/**
 * Collect all Jinja variable names assigned (`set`, `setBlock`, `macro`) in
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
			case "macro":
				if (!out.has(node.name)) out.set(node.name, node.at);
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
 * or `__get(__scope, name)`). This prevents both JS block-scoping bugs in `if`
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
				: `__get(__scope,${JSON.stringify(name)})`;
		const jsVar = nextLocal(ctx);
		ctx.parts.push(`let ${jsVar}=${initExpr};`);
		ctx.locals.set(name, jsVar);
		ctx.scopeOwned.add(name);
	}
}

function filtersReferenceLoop(
	filters: Array<{ name: string; args: string[] }>,
): boolean {
	return filters.some((f) => f.args.some((a) => a.includes("loop")));
}

function macroReferencesLoop(
	node: Extract<JinjaAstNode, { kind: "macro" }>,
): boolean {
	const defaults = node.params.map(({ defaultExpr }) => defaultExpr ?? "");
	return (
		defaults.some((expr) => expr.includes("loop")) ||
		nodesReferenceLoop(node.body)
	);
}

function forReferencesLoop(
	node: Extract<JinjaAstNode, { kind: "for" }>,
): boolean {
	return (
		node.iterableExpr.includes("loop") ||
		(node.filterExpr?.includes("loop") ?? false) ||
		nodesReferenceLoop(node.body) ||
		nodesReferenceLoop(node.elseBody)
	);
}

function nodeReferencesLoop(node: JinjaAstNode): boolean {
	switch (node.kind) {
		case "output":
		case "set":
		case "setAttr":
			return node.expr.includes("loop");
		case "if":
			return (
				node.branches.some(
					(b) => b.cond.includes("loop") || nodesReferenceLoop(b.body),
				) || nodesReferenceLoop(node.elseBody)
			);
		case "for":
			return forReferencesLoop(node);
		case "with":
			return (
				node.assignments.some((a) => a.expr.includes("loop")) ||
				nodesReferenceLoop(node.body)
			);
		case "setBlock":
		case "filter":
			return (
				filtersReferenceLoop(node.filters) || nodesReferenceLoop(node.body)
			);
		case "call":
			return node.calleeExpr.includes("loop") || nodesReferenceLoop(node.body);
		case "macro":
			return macroReferencesLoop(node);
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
	filters: Array<{ name: string; args: string[] }>,
	ctx: EmitCtx,
): string {
	let code = valueExpr;
	for (const f of filters) {
		const argsJs = f.args.map((a) => emitExpr(a, ctx)).join(",");
		code = `__applyFilter(${JSON.stringify(f.name)},${code},[${argsJs}])`;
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
}

function emitSetNode(
	node: Extract<JinjaAstNode, { kind: "set" }>,
	ctx: EmitCtx,
): void {
	const rhs = emitExpr(node.expr, ctx);
	bindScopeVar(node.name, rhs, ctx);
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
	bindScopeVar(node.name, valVar, ctx);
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
		`{const ${rawIterVar}=__toArray(${emitExpr(node.iterableExpr, ctx)});`,
	);
	if (node.filterExpr !== undefined) {
		const itemVar = nextVar(ctx);
		const filterCtx = childCtx(ctx);
		const filterParts: string[] = [];
		emitTargetBindings(node.targets, itemVar, filterParts, filterCtx);
		const condJs = emitExpr(node.filterExpr, filterCtx);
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
		const jsVar = nextLocal(bodyCtx);
		paramJsNames.push(jsVar);
		bodyCtx.locals.set(p.name, jsVar);
		bodyCtx.scopeOwned.add(p.name);
	}
	const callerJsVar = nextLocal(bodyCtx);
	bodyCtx.locals.set("caller", callerJsVar);
	bodyCtx.scopeOwned.add("caller");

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
		`${macroJsVar}=function(${paramJsNames.join(",")}){let ${bodyCtx.out}='';const ${callerJsVar}=__caller;__caller=undefined;try{`,
	);
	for (let pi = 0; pi < node.params.length; pi++) {
		const p = node.params[pi];
		const pJs = paramJsNames[pi];
		if (p !== undefined && pJs !== undefined && p.defaultExpr !== undefined) {
			ctx.parts.push(
				`if(${pJs}===undefined)${pJs}=(${emitExpr(p.defaultExpr, bodyCtx)});`,
			);
		}
	}
	hoistScopeVars(node.body, bodyCtx);
	emitNodes(node.body, bodyCtx);
	syncCounter(ctx, bodyCtx);
	ctx.parts.push(`return ${bodyCtx.out};}finally{__caller=${callerJsVar};}};`);
}

function emitCallNode(
	node: Extract<JinjaAstNode, { kind: "call" }>,
	ctx: EmitCtx,
): void {
	const callerVar = nextVar(ctx);
	const prevCallerVar = nextVar(ctx);
	const resVar = nextVar(ctx);
	const callerCtx = caughtCtx(ctx);
	const paramJsNames: string[] = [];
	for (const pName of node.callerParams) {
		const jsVar = nextLocal(callerCtx);
		paramJsNames.push(jsVar);
		callerCtx.locals.set(pName, jsVar);
		callerCtx.scopeOwned.add(pName);
	}
	ctx.parts.push(
		`{const ${callerVar}=function(${paramJsNames.join(",")}){let ${callerCtx.out}='';`,
	);
	hoistScopeVars(node.body, callerCtx);
	emitNodes(node.body, callerCtx);
	syncCounter(ctx, callerCtx);
	ctx.parts.push(`return ${callerCtx.out};};`);
	const calleeJs = emitExpr(node.calleeExpr, ctx);
	ctx.parts.push(
		`const ${prevCallerVar}=__caller;__caller=${callerVar};let ${resVar};try{${resVar}=${calleeJs};}finally{__caller=${prevCallerVar};}${emitValue(resVar, ctx)}}`,
	);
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
		ctx.parts.push(
			bi === 0
				? `if(__isTruthy(${emitExpr(branch.cond, ctx)})){`
				: `else if(__isTruthy(${emitExpr(branch.cond, ctx)})){`,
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
		const rhs = emitExpr(assignment.expr, withCtx);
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

function emitOutputNode(expr: string, ctx: EmitCtx): void {
	const [call] = isBlockCall(expr) ? findBlockCalls(expr) : [];
	const direct = call && emitBlockCall(call.name, call.up, ctx.caught, ctx);
	if (direct !== undefined) {
		ctx.parts.push(`${ctx.out}+=${direct};`);
		return;
	}
	const v = nextVar(ctx);
	ctx.parts.push(`{const ${v}=(${emitExpr(expr, ctx)});${emitValue(v, ctx)}}`);
}

function emitSetAttrNode(
	node: Extract<JinjaAstNode, { kind: "setAttr" }>,
	ctx: EmitCtx,
): void {
	if (isBlockedProp(node.prop)) return;
	const targetJs = emitExpr(node.target, ctx);
	const rhsJs = emitExpr(node.expr, ctx);
	ctx.parts.push(`${targetJs}[${JSON.stringify(node.prop)}]=(${rhsJs});`);
}

function emitNode(node: JinjaAstNode, ctx: EmitCtx): void {
	switch (node.kind) {
		case "text":
			ctx.parts.push(`${ctx.out}+=${JSON.stringify(node.value)};`);
			return;
		case "live":
			return emitLiveNode(node.value, ctx);
		case "output":
			return emitOutputNode(node.expr, ctx);
		case "set":
			return emitSetNode(node, ctx);
		case "setAttr":
			return emitSetAttrNode(node, ctx);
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

/** The code for the template, or null when an expression cannot be compiled. */
function emitTemplate(ctx: EmitCtx): string | null {
	const { files, strict } = ctx.shared.template;
	try {
		// The files share their names at the top, so a block of any file sees them.
		for (const nodes of files) hoistScopeVars(nodes, ctx);
		for (const nodes of files) {
			ctx.dropped = false;
			emitNodes(nodes, ctx);
		}
		// A body can add uses while this runs.
		for (const use of ctx.shared.uses.values()) emitBlockUse(use, ctx);
	} catch (error) {
		if (strict || error instanceof JinjaTemplateError) throw error;
		return null;
	}
	ctx.parts.push("return __out;");
	return ctx.parts.join("\n");
}

export function compileJinjaAstToAot(
	template: LinkedTemplate,
	helpers: CodegenHelpers,
): LinkedRenderer | null {
	const locals = new Map<string, string>();
	const shared: SharedCtx = {
		template,
		refusals: [],
		uses: new Map(),
		top: locals,
		bodyIds: new Map(),
	};
	const ctx: EmitCtx = {
		parts: [
			'"use strict";let __out="";let __caller=undefined;let __last;let __depth=0;',
		],
		shared,
		use: undefined,
		dropped: false,
		at: undefined,
		live: [],
		out: "__out",
		caught: false,
		locals,
		scopeOwned: new Set<string>(),
		loopDepth: 0,
		varCounter: 0,
		helpers,
	};
	const code = emitTemplate(ctx);
	if (code === null) return null;
	try {
		const fn = new Function(
			"__isTruthy",
			"__toArray",
			"__applyFilter",
			"__applyTest",
			"__makeLoop",
			"__namespace",
			"__get",
			"__prop",
			"__scope",
			"__live",
			"__value",
			"__fail",
			code,
		) as (
			it: CodegenHelpers["isTruthy"],
			ta: CodegenHelpers["toArray"],
			af: CodegenHelpers["applyFilter"],
			at: CodegenHelpers["applyTest"],
			ml: typeof makeLoopContext,
			ns: typeof createNamespace,
			sg: typeof safeScopeGet,
			sp: typeof safePropGet,
			scope: Record<string, unknown>,
			li: (index: number) => string,
			va: HeldOutput["value"],
			fa: typeof failRun,
		) => string;
		const render: LinkedRenderer["render"] = (scope, held) =>
			fn(
				helpers.isTruthy,
				helpers.toArray,
				helpers.applyFilter,
				helpers.applyTest,
				makeLoopContext,
				createNamespace,
				safeScopeGet,
				safePropGet,
				scope,
				(index) => held.live(ctx.live[index] ?? ""),
				held.value,
				failRun,
			);
		return { render, refusals: shared.refusals };
	} catch (error) {
		if (template.strict) throw error;
		return null;
	}
}
