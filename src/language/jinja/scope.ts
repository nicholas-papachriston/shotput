/**
 * Lexical scope identifier rewriter and runtime helpers for the Jinja2 AOT compiler.
 * Rewrites free identifiers in generated JS expressions to `__scope.<ident>` so
 * compiled templates run in strict mode without `with(scope)`.
 */

const JS_RESERVED = new Set([
	"true",
	"false",
	"null",
	"undefined",
	"NaN",
	"Infinity",
	"typeof",
	"instanceof",
	"in",
	"void",
	"new",
	"return",
	"this",
	"Math",
	"Number",
	"String",
	"Boolean",
	"Array",
	"Object",
	"JSON",
	"Date",
	"RegExp",
	"Error",
	"parseInt",
	"parseFloat",
	"isNaN",
	"isFinite",
	"__isTruthy",
	"__toArray",
	"__applyFilter",
	"__applyTest",
	"__in",
	"__slice",
	"__callMethod",
	"__namespace",
	"__makeLoop",
	"__scope",
	"__out",
]);

function isIdentStart(ch: number): boolean {
	return (
		(ch >= 65 && ch <= 90) || (ch >= 97 && ch <= 122) || ch === 95 || ch === 36
	);
}

function isIdentPart(ch: number): boolean {
	return isIdentStart(ch) || (ch >= 48 && ch <= 57);
}

function skipStringLiteral(expr: string, start: number): number {
	const quote = expr.charCodeAt(start);
	let i = start + 1;
	while (i < expr.length) {
		const ch = expr.charCodeAt(i);
		if (ch === 92) {
			i += 2;
			continue;
		}
		if (ch === quote) {
			return i + 1;
		}
		i++;
	}
	return expr.length;
}

function prevNonSpaceChar(expr: string, before: number): number {
	let i = before - 1;
	while (i >= 0 && expr.charCodeAt(i) <= 32) i--;
	return i >= 0 ? expr.charCodeAt(i) : 0;
}

function nextNonSpaceChar(expr: string, after: number): number {
	let i = after;
	while (i < expr.length && expr.charCodeAt(i) <= 32) i++;
	return i < expr.length ? expr.charCodeAt(i) : 0;
}

function tryFastPathRewrite(
	expr: string,
	locals: ReadonlySet<string>,
): string | null {
	const len = expr.length;
	if (len === 0 || !isIdentStart(expr.charCodeAt(0))) return null;
	let i = 1;
	while (i < len && isIdentPart(expr.charCodeAt(i))) i++;
	const root = expr.slice(0, i);
	// Check if the rest is strictly `.ident` segments
	let j = i;
	while (j < len) {
		if (expr.charCodeAt(j) !== 46) return null;
		j++;
		if (j >= len || !isIdentStart(expr.charCodeAt(j))) return null;
		j++;
		while (j < len && isIdentPart(expr.charCodeAt(j))) j++;
	}
	if (root.startsWith("__v") || JS_RESERVED.has(root) || locals.has(root)) {
		return expr;
	}
	return `__scope.${expr}`;
}

/**
 * Rewrite free identifiers in a JS expression string to `__scope.<name>`.
 * Identifiers in `locals`, JS keywords/builtins, property accesses (`.foo`),
 * and object literal keys (`{ foo: 1 }`) are left untouched.
 */
export function rewriteIdentifiersForScope(
	expr: string,
	locals: ReadonlySet<string>,
): string {
	const fast = tryFastPathRewrite(expr, locals);
	if (fast !== null) return fast;

	let out = "";
	let i = 0;
	let lastEmit = 0;
	const len = expr.length;

	while (i < len) {
		const ch = expr.charCodeAt(i);
		if (ch === 34 || ch === 39 || ch === 96) {
			i = skipStringLiteral(expr, i);
			continue;
		}
		if (!isIdentStart(ch)) {
			i++;
			continue;
		}
		const start = i;
		i++;
		while (i < len && isIdentPart(expr.charCodeAt(i))) i++;
		const name = expr.slice(start, i);

		if (name.startsWith("__v") || JS_RESERVED.has(name) || locals.has(name)) {
			continue;
		}
		const prev = prevNonSpaceChar(expr, start);
		if (prev === 46) {
			// Property access: obj.name
			continue;
		}
		const next = nextNonSpaceChar(expr, i);
		if (next === 58 && (prev === 123 || prev === 44)) {
			// Object literal key: { name: ... } or , name: ...
			continue;
		}
		out += expr.slice(lastEmit, start);
		out += `__scope.${name}`;
		lastEmit = i;
	}

	if (lastEmit === 0) return expr;
	return out + expr.slice(lastEmit);
}

/**
 * Jinja2 `namespace(...)` constructor: creates a mutable dictionary object
 * that can be updated inside `for` loops via `{% set ns.key = value %}`.
 */
export function createNamespace(
	initial?: Record<string, unknown>,
): Record<string, unknown> {
	const ns: Record<string, unknown> = {};
	if (initial != null && typeof initial === "object") {
		for (const [k, v] of Object.entries(initial)) {
			ns[k] = v;
		}
	}
	return ns;
}

export interface JinjaLoopContext {
	index0: number;
	index: number;
	revindex: number;
	revindex0: number;
	first: boolean;
	last: boolean;
	length: number;
	depth: number;
	depth0: number;
	previtem: unknown;
	nextitem: unknown;
	cycle: (...values: unknown[]) => unknown;
}

export function makeLoopContext(
	iter: unknown[],
	idx: number,
	depth: number,
): JinjaLoopContext {
	const length = iter.length;
	return {
		index0: idx,
		index: idx + 1,
		revindex: length - idx,
		revindex0: length - idx - 1,
		first: idx === 0,
		last: idx === length - 1,
		length,
		depth,
		depth0: depth - 1,
		previtem: idx > 0 ? iter[idx - 1] : undefined,
		nextitem: idx + 1 < length ? iter[idx + 1] : undefined,
		cycle: (...values: unknown[]) =>
			values.length > 0 ? values[idx % values.length] : undefined,
	};
}
