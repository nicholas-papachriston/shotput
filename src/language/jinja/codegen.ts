import {
	createNamespace,
	isBlockedProp,
	makeLoopContext,
	rewriteIdentifiersForScope,
	safePropGet,
	safeScopeGet,
} from "./scope";

/** A template that must not run, with the reason for its author. */
export class JinjaTemplateError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "JinjaTemplateError";
	}
}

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

export type JinjaAstNode =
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
	| { kind: "continue" };

export interface CodegenHelpers {
	isTruthy: (value: unknown) => boolean;
	toArray: (value: unknown) => unknown[];
	applyFilter: (name: string, value: unknown, args: unknown[]) => unknown;
	applyTest: (name: string, value: unknown, args: unknown[]) => boolean;
	compileExprToJs: (expr: string) => string;
}

interface EmitCtx {
	parts: string[];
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

function assertValidIdent(name: string): void {
	if (!VALID_IDENT_RE.test(name)) {
		throw new Error(`Invalid Jinja identifier: ${name}`);
	}
}

function nextLocal(ctx: EmitCtx): string {
	return `__l${ctx.varCounter++}`;
}

function emitExpr(expr: string, ctx: EmitCtx): string {
	const rawJs = ctx.helpers.compileExprToJs(expr);
	return rewriteIdentifiersForScope(rawJs, ctx.locals);
}

function childCtx(ctx: EmitCtx): EmitCtx {
	return {
		parts: ctx.parts,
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
	out: Set<string>,
): void {
	for (const node of nodes) {
		switch (node.kind) {
			case "set":
			case "setBlock":
			case "macro":
				out.add(node.name);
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
	const assigned = new Set<string>();
	collectScopeAssignedNames(nodes, assigned);
	for (const name of assigned) {
		assertValidIdent(name);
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
			return (
				node.iterableExpr.includes("loop") ||
				(node.filterExpr?.includes("loop") ?? false) ||
				nodesReferenceLoop(node.body) ||
				nodesReferenceLoop(node.elseBody)
			);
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
	assertValidIdent(name);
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
			assertValidIdent(key);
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
		assertValidIdent(key);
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
		assertValidIdent(assignment.name);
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

function emitNodes(nodes: JinjaAstNode[], ctx: EmitCtx): void {
	for (let ni = 0; ni < nodes.length; ni++) {
		const node = nodes[ni];
		if (node === undefined) continue;
		if (node.kind === "text") {
			ctx.parts.push(`${ctx.out}+=${JSON.stringify(node.value)};`);
		} else if (node.kind === "live") {
			ctx.parts.push(`${ctx.out}+=__live(${ctx.live.push(node.value) - 1});`);
		} else if (node.kind === "output") {
			const v = nextVar(ctx);
			ctx.parts.push(
				`{const ${v}=(${emitExpr(node.expr, ctx)});${emitValue(v, ctx)}}`,
			);
		} else if (node.kind === "set") {
			emitSetNode(node, ctx);
		} else if (node.kind === "setAttr") {
			if (!isBlockedProp(node.prop)) {
				const targetJs = emitExpr(node.target, ctx);
				const rhsJs = emitExpr(node.expr, ctx);
				ctx.parts.push(`${targetJs}[${JSON.stringify(node.prop)}]=(${rhsJs});`);
			}
		} else if (node.kind === "setBlock") {
			emitSetBlockNode(node, ctx);
		} else if (node.kind === "if") {
			emitIfNode(node, ctx);
		} else if (node.kind === "for") {
			emitForNode(node, ctx);
		} else if (node.kind === "with") {
			emitWithNode(node, ctx);
		} else if (node.kind === "macro") {
			emitMacroNode(node, ctx);
		} else if (node.kind === "call") {
			emitCallNode(node, ctx);
		} else if (node.kind === "filter") {
			emitFilterNode(node, ctx);
		} else if (node.kind === "break") {
			ctx.parts.push("break;");
		} else if (node.kind === "continue") {
			ctx.parts.push("continue;");
		}
	}
}

export function compileJinjaAstToAot(
	ast: JinjaAstNode[],
	helpers: CodegenHelpers,
): ((ctx: Record<string, unknown>, held: HeldOutput) => string) | null {
	const ctx: EmitCtx = {
		parts: ['"use strict";let __out="";let __caller=undefined;let __last;'],
		live: [],
		out: "__out",
		caught: false,
		locals: new Map<string, string>(),
		scopeOwned: new Set<string>(),
		loopDepth: 0,
		varCounter: 0,
		helpers,
	};
	try {
		hoistScopeVars(ast, ctx);
		emitNodes(ast, ctx);
	} catch (error) {
		if (error instanceof JinjaTemplateError) throw error;
		return null;
	}
	ctx.parts.push("return __out;");
	const code = ctx.parts.join("\n");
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
		) => string;
		return (scope, held) =>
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
			);
	} catch {
		return null;
	}
}
