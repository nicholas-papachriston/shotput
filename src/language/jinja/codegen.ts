import { jinjaCallMethod, jinjaSlice } from "./expr";
import {
	createNamespace,
	makeLoopContext,
	rewriteIdentifiersForScope,
} from "./scope";
import { jinjaContains } from "./tests";

export interface JinjaMacroParam {
	name: string;
	defaultExpr?: string;
}

export type JinjaAstNode =
	| { kind: "text"; value: string }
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
	applyFilter: (
		name: string,
		value: unknown,
		args: unknown[],
		kwargs?: Record<string, unknown>,
	) => unknown;
	applyTest: (name: string, value: unknown, args: unknown[]) => boolean;
	compileExprToJs: (expr: string) => string;
}

interface EmitCtx {
	parts: string[];
	locals: Set<string>;
	declaredInBlock: Set<string>;
	loopDepth: number;
	varCounter: number;
	helpers: CodegenHelpers;
}

function nextVar(ctx: EmitCtx): string {
	return `__v${ctx.varCounter++}`;
}

function emitExpr(expr: string, ctx: EmitCtx): string {
	const rawJs = ctx.helpers.compileExprToJs(expr);
	return rewriteIdentifiersForScope(rawJs, ctx.locals);
}

function childCtx(ctx: EmitCtx, extraLocals?: string[]): EmitCtx {
	const locals = new Set(ctx.locals);
	const declaredInBlock = new Set<string>();
	if (extraLocals !== undefined) {
		for (const name of extraLocals) {
			locals.add(name);
			declaredInBlock.add(name);
		}
	}
	return {
		parts: ctx.parts,
		locals,
		declaredInBlock,
		loopDepth: ctx.loopDepth,
		varCounter: ctx.varCounter,
		helpers: ctx.helpers,
	};
}

function syncCounter(parent: EmitCtx, child: EmitCtx): void {
	parent.varCounter = child.varCounter;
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
		case "setBlock":
		case "filter":
		case "call":
			return nodesReferenceLoop(node.body);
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

function emitSetNode(
	node: Extract<JinjaAstNode, { kind: "set" }>,
	ctx: EmitCtx,
): void {
	const rhs = emitExpr(node.expr, ctx);
	if (ctx.declaredInBlock.has(node.name)) {
		ctx.parts.push(`${node.name}=(${rhs});`);
	} else {
		ctx.locals.add(node.name);
		ctx.declaredInBlock.add(node.name);
		ctx.parts.push(`let ${node.name}=(${rhs});`);
	}
}

function emitSetBlockNode(
	node: Extract<JinjaAstNode, { kind: "setBlock" }>,
	ctx: EmitCtx,
): void {
	const savedOut = nextVar(ctx);
	ctx.parts.push(`const ${savedOut}=__out;__out='';`);
	const inner = childCtx(ctx);
	emitNodes(node.body, inner);
	syncCounter(ctx, inner);
	const valVar = nextVar(ctx);
	const filtered =
		node.filters.length > 0
			? emitFilterChain("__out", node.filters, ctx)
			: "__out";
	ctx.parts.push(`const ${valVar}=${filtered};__out=${savedOut};`);
	if (ctx.declaredInBlock.has(node.name)) {
		ctx.parts.push(`${node.name}=${valVar};`);
	} else {
		ctx.locals.add(node.name);
		ctx.declaredInBlock.add(node.name);
		ctx.parts.push(`let ${node.name}=${valVar};`);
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
		const filterCtx = childCtx(ctx, node.targets);
		const filterParts: string[] = [];
		emitTargetBindings(node.targets, itemVar, filterParts, filterCtx);
		syncCounter(ctx, filterCtx);
		const condJs = emitExpr(node.filterExpr, filterCtx);
		ctx.parts.push(
			`const ${iterVar}=[];for(let __fi=0;__fi<${rawIterVar}.length;__fi++){const ${itemVar}=${rawIterVar}[__fi];${filterParts.join("")}if(__isTruthy(${condJs}))${iterVar}.push(${itemVar});}`,
		);
	} else {
		ctx.parts.push(`const ${iterVar}=${rawIterVar};`);
	}

	if (node.elseBody.length > 0) {
		ctx.parts.push(`if(${iterVar}.length===0){`);
		const elseCtx = childCtx(ctx);
		emitNodes(node.elseBody, elseCtx);
		syncCounter(ctx, elseCtx);
		ctx.parts.push("}else{");
	}

	ctx.parts.push(
		`for(let ${idxVar}=0;${idxVar}<${iterVar}.length;${idxVar}++){`,
	);
	const loopLocals = needsLoop ? [...node.targets, "loop"] : [...node.targets];
	const bodyCtx = childCtx(ctx, loopLocals);
	emitTargetBindings(node.targets, `${iterVar}[${idxVar}]`, ctx.parts, bodyCtx);
	if (needsLoop) {
		ctx.parts.push(`const loop=__makeLoop(${iterVar},${idxVar},1);`);
	}
	emitNodes(node.body, bodyCtx);
	syncCounter(ctx, bodyCtx);
	ctx.parts.push("}");
	if (node.elseBody.length > 0) {
		ctx.parts.push("}");
	}
	ctx.parts.push("}");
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
			parts.push(`let ${key}=${itemExpr};`);
		}
		return;
	}
	const tupleVar = nextVar(ctx);
	parts.push(
		`const ${tupleVar}=Array.isArray(${itemExpr})?${itemExpr}:[${itemExpr}];`,
	);
	for (let ti = 0; ti < targets.length; ti++) {
		parts.push(`let ${targets[ti]}=${tupleVar}[${ti}];`);
	}
}

function emitMacroNode(
	node: Extract<JinjaAstNode, { kind: "macro" }>,
	ctx: EmitCtx,
): void {
	const paramNames = node.params.map((p) => p.name);
	const macroLocals = [...paramNames, "caller"];
	const fnSignature = paramNames.join(",");
	ctx.locals.add(node.name);
	ctx.declaredInBlock.add(node.name);
	ctx.parts.push(
		`const ${node.name}=function(${fnSignature}){let __out='';const caller=__caller;`,
	);
	const bodyCtx = childCtx(ctx, macroLocals);
	for (const p of node.params) {
		if (p.defaultExpr !== undefined) {
			ctx.parts.push(
				`if(${p.name}===undefined)${p.name}=(${emitExpr(p.defaultExpr, bodyCtx)});`,
			);
		}
	}
	emitNodes(node.body, bodyCtx);
	syncCounter(ctx, bodyCtx);
	ctx.parts.push("return __out;};");
}

function emitCallNode(
	node: Extract<JinjaAstNode, { kind: "call" }>,
	ctx: EmitCtx,
): void {
	const callerVar = nextVar(ctx);
	const prevCallerVar = nextVar(ctx);
	const resVar = nextVar(ctx);
	const callerCtx = childCtx(ctx, node.callerParams);
	ctx.parts.push(
		`{const ${callerVar}=function(${node.callerParams.join(",")}){let __out='';`,
	);
	emitNodes(node.body, callerCtx);
	syncCounter(ctx, callerCtx);
	ctx.parts.push("return __out;};");
	const calleeJs = emitExpr(node.calleeExpr, ctx);
	ctx.parts.push(
		`const ${prevCallerVar}=__caller;__caller=${callerVar};let ${resVar};try{${resVar}=${calleeJs};}finally{__caller=${prevCallerVar};}__out+=${resVar}==null?'':String(${resVar});}`,
	);
}

function emitNodes(nodes: JinjaAstNode[], ctx: EmitCtx): void {
	for (let ni = 0; ni < nodes.length; ni++) {
		const node = nodes[ni];
		if (node === undefined) continue;
		if (node.kind === "text") {
			let merged = node.value;
			while (ni + 1 < nodes.length && nodes[ni + 1]?.kind === "text") {
				ni++;
				merged += (nodes[ni] as { kind: "text"; value: string }).value;
			}
			ctx.parts.push(`__out+=${JSON.stringify(merged)};`);
		} else if (node.kind === "output") {
			const v = nextVar(ctx);
			ctx.parts.push(
				`{const ${v}=(${emitExpr(node.expr, ctx)});__out+=${v}==null?'':String(${v});}`,
			);
		} else if (node.kind === "set") {
			emitSetNode(node, ctx);
		} else if (node.kind === "setAttr") {
			const targetJs = emitExpr(node.target, ctx);
			const rhsJs = emitExpr(node.expr, ctx);
			ctx.parts.push(`${targetJs}[${JSON.stringify(node.prop)}]=(${rhsJs});`);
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

function emitIfNode(
	node: Extract<JinjaAstNode, { kind: "if" }>,
	ctx: EmitCtx,
): void {
	for (let bi = 0; bi < node.branches.length; bi++) {
		const branch = node.branches[bi];
		if (branch === undefined) continue;
		ctx.parts.push(
			bi === 0
				? `if(__isTruthy(${emitExpr(branch.cond, ctx)})){`
				: `else if(__isTruthy(${emitExpr(branch.cond, ctx)})){`,
		);
		const branchCtx = childCtx(ctx);
		emitNodes(branch.body, branchCtx);
		syncCounter(ctx, branchCtx);
		ctx.parts.push("}");
	}
	if (node.elseBody.length > 0) {
		ctx.parts.push("else{");
		const elseCtx = childCtx(ctx);
		emitNodes(node.elseBody, elseCtx);
		syncCounter(ctx, elseCtx);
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
		const rhs = emitExpr(assignment.expr, withCtx);
		withCtx.locals.add(assignment.name);
		withCtx.declaredInBlock.add(assignment.name);
		ctx.parts.push(`let ${assignment.name}=(${rhs});`);
	}
	emitNodes(node.body, withCtx);
	syncCounter(ctx, withCtx);
	ctx.parts.push("}");
}

function emitFilterNode(
	node: Extract<JinjaAstNode, { kind: "filter" }>,
	ctx: EmitCtx,
): void {
	const savedOut = nextVar(ctx);
	ctx.parts.push(`{const ${savedOut}=__out;__out='';`);
	const inner = childCtx(ctx);
	emitNodes(node.body, inner);
	syncCounter(ctx, inner);
	const filtered = emitFilterChain("__out", node.filters, ctx);
	const resVar = nextVar(ctx);
	ctx.parts.push(
		`const ${resVar}=${filtered};__out=${savedOut}+(${resVar}==null?'':String(${resVar}));}`,
	);
}

export function compileJinjaAstToAot(
	ast: JinjaAstNode[],
	helpers: CodegenHelpers,
): ((ctx: Record<string, unknown>) => string) | null {
	const ctx: EmitCtx = {
		parts: ['"use strict";let __out="";let __caller=undefined;'],
		locals: new Set(["namespace", "__caller"]),
		declaredInBlock: new Set(["namespace", "__caller"]),
		loopDepth: 0,
		varCounter: 0,
		helpers,
	};
	try {
		emitNodes(ast, ctx);
	} catch {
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
			"__in",
			"__slice",
			"__callMethod",
			"__makeLoop",
			"namespace",
			"__scope",
			code,
		) as (
			it: CodegenHelpers["isTruthy"],
			ta: CodegenHelpers["toArray"],
			af: CodegenHelpers["applyFilter"],
			at: CodegenHelpers["applyTest"],
			inc: typeof jinjaContains,
			sl: typeof jinjaSlice,
			cm: typeof jinjaCallMethod,
			ml: typeof makeLoopContext,
			ns: typeof createNamespace,
			scope: Record<string, unknown>,
		) => string;
		return (scope) =>
			fn(
				helpers.isTruthy,
				helpers.toArray,
				helpers.applyFilter,
				helpers.applyTest,
				jinjaContains,
				jinjaSlice,
				jinjaCallMethod,
				makeLoopContext,
				createNamespace,
				scope,
			);
	} catch {
		return null;
	}
}
