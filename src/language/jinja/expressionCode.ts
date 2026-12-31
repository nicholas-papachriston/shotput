/**
 * Turn the tree of an expression into code. No text of the template goes into
 * the code: names and texts are JSON, and all else is a call of a helper.
 */
import { type Arguments, type Expression, ExpressionError } from "./expression";
import {
	call,
	callKey,
	compare,
	compareRow,
	concat,
	isBlockedKey,
	isTruthy,
	makeDict,
	math,
	readKey,
	readName,
	signed,
	slice,
} from "./values";

/** What the code calls. `__last` and `__scope` are variables around it. */
export const EXPRESSION_HELPERS = {
	__call: call,
	__callKey: callKey,
	__compare: compare,
	__compareRow: compareRow,
	__concat: concat,
	__dict: makeDict,
	__isTruthy: isTruthy,
	__key: readKey,
	__math: math,
	__name: readName,
	__sign: signed,
	__slice: slice,
};

/** `super()`, `super.super()` or `self.name()` */
export interface BlockCall {
	/** Undefined for `super` */
	name?: string;
	/** How many parents up */
	up: number;
}

export interface CodeContext {
	/** The variables of the code, by their name in the template */
	/** The JS variable of a name; undefined for a name of the context */
	local(name: string): string | undefined;
	hasFilter(name: string): boolean;
	hasTest(name: string): boolean;
	/** Undefined when `super` or `self` is an ordinary name here */
	blockCall(call: BlockCall): string | undefined;
}

const refuse = (message: string): never => {
	throw new ExpressionError(message, 0);
};

export function checkName(name: string): void {
	if (isBlockedKey(name)) refuse(`The name "${name}" cannot be used`);
}

/** The text of a name or path, for messages; undefined for other values */
function pathOf(node: Expression): string | undefined {
	if (node.kind === "name") return node.name;
	if (node.kind !== "key" || node.key.kind !== "literal") return undefined;
	const target = pathOf(node.target);
	return target && `${target}.${String(node.key.value)}`;
}

export function blockCallOf(node: Expression): BlockCall | undefined {
	if (node.kind !== "call") return undefined;
	const { target, args } = node;
	if (args.list.length + args.named.length > 0) return undefined;
	const path = pathOf(target)?.split(".") ?? [];
	if (path.length > 0 && path.every((part) => part === "super")) {
		return { up: path.length };
	}
	const [first, name] = path;
	return first === "self" && name !== undefined && path.length === 2
		? { name, up: 0 }
		: undefined;
}

const json = (value: unknown): string => JSON.stringify(value) ?? "undefined";

function namedCode({ named }: Arguments, ctx: CodeContext): string {
	if (named.length === 0) return "undefined";
	const seen = new Set<string>();
	for (const { name } of named) {
		checkName(name);
		if (seen.has(name)) refuse(`The argument "${name}" stands twice`);
		seen.add(name);
	}
	const entries = named.map(
		({ name, value }) => `[${json(name)},${expressionCode(value, ctx)}]`,
	);
	return `__dict([${entries.join(",")}])`;
}

function listCode(items: Expression[], ctx: CodeContext): string {
	return `[${items.map((item) => expressionCode(item, ctx)).join(",")}]`;
}

function callCode(
	node: Extract<Expression, { kind: "call" }>,
	ctx: CodeContext,
	caller?: string,
): string {
	const { target, args } = node;
	const blockCall = caller === undefined ? blockCallOf(node) : undefined;
	const block = blockCall && ctx.blockCall(blockCall);
	if (block !== undefined) return block;
	const rest = [
		listCode(args.list, ctx),
		namedCode(args, ctx),
		json(pathOf(target)),
		caller,
	]
		.filter((part) => part !== undefined)
		.join(",");
	if (target.kind !== "key") {
		return `__call(${expressionCode(target, ctx)},undefined,${rest})`;
	}
	checkKey(target.key);
	const owner = expressionCode(target.target, ctx);
	return `__callKey(${owner},${expressionCode(target.key, ctx)},${rest})`;
}

/** An author who writes such a key gets an error, not an empty text. */
function checkKey(key: Expression): void {
	if (key.kind === "literal" && typeof key.value === "string") {
		checkName(key.value);
	}
}

/** `caller` is the JS variable with the text of a call tag. */
export function callTagCode(
	callee: Expression,
	caller: string,
	ctx: CodeContext,
): string {
	return callee.kind === "call"
		? callCode(callee, ctx, caller)
		: refuse('"call" needs a macro with ( )');
}

export function filterCode(
	name: string,
	value: string,
	args: Arguments,
	ctx: CodeContext,
): string {
	if (!ctx.hasFilter(name)) refuse(`There is no filter "${name}"`);
	return `__applyFilter(${json(name)},${value},${listCode(args.list, ctx)},${namedCode(args, ctx)})`;
}

function testCode(
	{ name, value, args, negated }: Extract<Expression, { kind: "test" }>,
	ctx: CodeContext,
): string {
	if (!ctx.hasTest(name)) refuse(`There is no test "${name}"`);
	if (args.named.length > 0) refuse("A test takes no arguments with a name");
	const code = `__applyTest(${json(name)},${expressionCode(value, ctx)},${listCode(args.list, ctx)})`;
	return negated ? `!${code}` : code;
}

function compareCode(
	{ first, rest }: Extract<Expression, { kind: "compare" }>,
	ctx: CodeContext,
): string {
	const left = expressionCode(first, ctx);
	const [only] = rest;
	if (only !== undefined && rest.length === 1) {
		return `__compare(${json(only.op)},${left},${expressionCode(only.value, ctx)})`;
	}
	const row = rest.map(
		({ op, value }) => `[${json(op)},()=>${expressionCode(value, ctx)}]`,
	);
	return `__compareRow(${left},[${row.join(",")}])`;
}

/** JSON has no word for a number that is too large. */
const literalCode = (value: unknown): string =>
	value === Number.POSITIVE_INFINITY ? "Infinity" : json(value);

/** Every result can stand inside other code as it is. */
export function expressionCode(node: Expression, ctx: CodeContext): string {
	const code = (child: Expression | undefined): string =>
		child === undefined ? "undefined" : expressionCode(child, ctx);
	switch (node.kind) {
		case "literal":
			return literalCode(node.value);
		case "name":
			checkName(node.name);
			return ctx.local(node.name) ?? `__name(__scope,${json(node.name)})`;
		case "list":
			return listCode(node.items, ctx);
		case "dict": {
			for (const { key } of node.entries) checkKey(key);
			const entries = node.entries.map(
				({ key, value }) => `[${code(key)},${code(value)}]`,
			);
			return `__dict([${entries.join(",")}])`;
		}
		case "sign":
			return `__sign(${json(node.op)},${code(node.value)},${json(pathOf(node.value))})`;
		case "not":
			return `!__isTruthy(${code(node.value)})`;
		case "math": {
			const { op, left, right } = node;
			return `__math(${json(op)},${code(left)},${code(right)},${json(pathOf(left))},${json(pathOf(right))})`;
		}
		case "concat":
			return `__concat(${listCode(node.parts, ctx)})`;
		case "compare":
			return compareCode(node, ctx);
		case "logic": {
			const test = `__isTruthy(__last=${code(node.left)})`;
			const right = code(node.right);
			return node.op === "and"
				? `(${test}?${right}:__last)`
				: `(${test}?__last:${right})`;
		}
		case "choice":
			return `(__isTruthy(${code(node.test)})?${code(node.yes)}:${code(node.no)})`;
		case "key":
			checkKey(node.key);
			return `__key(${code(node.target)},${code(node.key)})`;
		case "slice":
			return `__slice(${code(node.target)},${code(node.from)},${code(node.to)},${code(node.step)})`;
		case "call":
			return callCode(node, ctx);
		case "filter":
			return filterCode(node.name, code(node.value), node.args, ctx);
		case "test":
			return testCode(node, ctx);
	}
}
