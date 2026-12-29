/**
 * Lexical scope identifier rewriter and runtime helpers for the Jinja2 AOT compiler.
 * Rewrites free identifiers in generated JS expressions to `__get(__scope, "<ident>")`
 * and local variables to unique JS identifiers so compiled templates run in strict mode
 * without `with(scope)`, without TDZ/block-shadowing bugs, and without exposing JS globals.
 */

const BLOCKED_PROPS = new Set(["__proto__", "constructor", "prototype"]);

const JS_KEYWORDS = new Set([
	"true",
	"false",
	"null",
	"undefined",
	"in",
	"__isTruthy",
	"__toArray",
	"__applyFilter",
	"__applyTest",
	"__in",
	"__slice",
	"__callMethod",
	"__namespace",
	"__makeLoop",
	"__get",
	"__prop",
	"__scope",
	"__out",
	"__caller",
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

export function isBlockedProp(prop: string): boolean {
	return BLOCKED_PROPS.has(prop);
}

/**
 * Own-property scope lookup that never walks `Object.prototype` and blocks
 * prototype-chain keys (`__proto__`, `constructor`, `prototype`).
 */
export function safeScopeGet(
	scope: Record<string, unknown>,
	key: string,
): unknown {
	if (BLOCKED_PROPS.has(key)) return undefined;
	if (Object.prototype.hasOwnProperty.call(scope, key)) {
		return scope[key];
	}
	return undefined;
}

/**
 * Safe property access for dynamic indexing (`obj[key]`) that blocks
 * prototype-chain keys (`__proto__`, `constructor`, `prototype`).
 */
export function safePropGet(obj: unknown, key: unknown): unknown {
	if (obj == null) return undefined;
	if (typeof key === "string" && BLOCKED_PROPS.has(key)) return undefined;
	return (obj as Record<PropertyKey, unknown>)[key as PropertyKey];
}

function findMatchingBracket(expr: string, openIdx: number): number {
	let depth = 0;
	let i = openIdx;
	const len = expr.length;
	while (i < len) {
		const ch = expr.charCodeAt(i);
		if (ch === 34 || ch === 39 || ch === 96) {
			i = skipStringLiteral(expr, i);
			continue;
		}
		if (ch === 91) depth++;
		else if (ch === 93) {
			depth--;
			if (depth === 0) return i;
		}
		i++;
	}
	return -1;
}

function isBracketObjectPrefix(expr: string, bracketIdx: number): boolean {
	const prev = prevNonSpaceChar(expr, bracketIdx);
	// A `[` is an index/property access if preceded by identifier, `)`, `]`, or quote.
	return (
		isIdentPart(prev) ||
		prev === 41 ||
		prev === 93 ||
		prev === 34 ||
		prev === 39 ||
		prev === 96
	);
}

function findNextDynamicBracket(expr: string, from: number): number {
	let i = from;
	while (i < expr.length) {
		const ch = expr.charCodeAt(i);
		if (ch === 34 || ch === 39 || ch === 96) {
			i = skipStringLiteral(expr, i);
			continue;
		}
		if (ch === 91 && isBracketObjectPrefix(expr, i)) {
			return i;
		}
		i++;
	}
	return -1;
}

function walkBackToQuote(
	expr: string,
	quoteEnd: number,
	quote: number,
): number {
	let pos = quoteEnd - 2;
	while (pos > 0) {
		if (expr.charCodeAt(pos) === quote && expr.charCodeAt(pos - 1) !== 92) {
			return pos;
		}
		pos--;
	}
	return pos;
}

function findBracketTargetStart(expr: string, targetEnd: number): number {
	let start = targetEnd;
	let parenDepth = 0;
	let bracketDepth = 0;
	while (start > 0) {
		const ch = expr.charCodeAt(start - 1);
		if (ch === 41) {
			parenDepth++;
			start--;
		} else if (ch === 40) {
			if (parenDepth === 0) break;
			parenDepth--;
			start--;
		} else if (ch === 93) {
			bracketDepth++;
			start--;
		} else if (ch === 91) {
			if (bracketDepth === 0) break;
			bracketDepth--;
			start--;
		} else if (parenDepth > 0 || bracketDepth > 0) {
			start--;
		} else if (ch === 34 || ch === 39 || ch === 96) {
			return walkBackToQuote(expr, start, ch);
		} else if (isIdentPart(ch) || ch === 46) {
			start--;
		} else {
			break;
		}
	}
	return start;
}

/**
 * Rewrite dynamic bracket indexing `target[key]` to `__prop(target, key)` so
 * `obj["constructor"]` and `obj[k]` with `k = "__proto__"` cannot escape.
 */
function rewriteDynamicBrackets(expr: string): string {
	if (!expr.includes("[")) return expr;
	let current = expr;
	let searchFrom = 0;
	while (searchFrom < current.length) {
		const bracketIdx = findNextDynamicBracket(current, searchFrom);
		if (bracketIdx === -1) break;
		const closeIdx = findMatchingBracket(current, bracketIdx);
		if (closeIdx === -1) break;

		let targetEnd = bracketIdx;
		while (targetEnd > 0 && current.charCodeAt(targetEnd - 1) <= 32) {
			targetEnd--;
		}
		const targetStart = findBracketTargetStart(current, targetEnd);
		const target = current.slice(targetStart, targetEnd);
		const keyExpr = rewriteDynamicBrackets(
			current.slice(bracketIdx + 1, closeIdx),
		);
		const replacement = `__prop(${target},${keyExpr})`;
		current =
			current.slice(0, targetStart) + replacement + current.slice(closeIdx + 1);
		searchFrom = targetStart + replacement.length;
	}
	return current;
}

function tryFastPathRewrite(
	expr: string,
	locals: ReadonlyMap<string, string>,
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
		const propStart = j;
		if (j >= len || !isIdentStart(expr.charCodeAt(j))) return null;
		j++;
		while (j < len && isIdentPart(expr.charCodeAt(j))) j++;
		if (BLOCKED_PROPS.has(expr.slice(propStart, j))) return null;
	}
	const localJs = locals.get(root);
	if (localJs !== undefined) {
		return localJs + expr.slice(i);
	}
	if (
		root.startsWith("__v") ||
		root.startsWith("__l") ||
		JS_KEYWORDS.has(root)
	) {
		return expr;
	}
	if (BLOCKED_PROPS.has(root)) {
		return "undefined";
	}
	return `__get(__scope,${JSON.stringify(root)})${expr.slice(i)}`;
}

/**
 * Rewrite identifiers in a JS expression string:
 * - Local variables in `locals` are replaced with their unique JS variable names.
 * - Free identifiers are replaced with `__get(__scope, "<name>")`.
 * - Static blocked properties (`.constructor`, `.__proto__`, `.prototype`) are
 *   rewritten to `.__blocked__`.
 * - Dynamic bracket accesses (`obj[key]`) are wrapped in `__prop(obj, key)`.
 */
export function rewriteIdentifiersForScope(
	expr: string,
	locals: ReadonlyMap<string, string>,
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

		const prev = prevNonSpaceChar(expr, start);
		if (prev === 46) {
			// Property access: obj.name
			if (BLOCKED_PROPS.has(name)) {
				out += expr.slice(lastEmit, start);
				out += "__blocked__";
				lastEmit = i;
			}
			continue;
		}

		const next = nextNonSpaceChar(expr, i);
		if (next === 58 && (prev === 123 || prev === 44)) {
			// Object literal key: { name: ... } or , name: ...
			continue;
		}

		const localJs = locals.get(name);
		if (localJs !== undefined) {
			out += expr.slice(lastEmit, start);
			out += localJs;
			lastEmit = i;
			continue;
		}

		if (
			name.startsWith("__v") ||
			name.startsWith("__l") ||
			JS_KEYWORDS.has(name)
		) {
			continue;
		}

		out += expr.slice(lastEmit, start);
		out += BLOCKED_PROPS.has(name)
			? "undefined"
			: `__get(__scope,${JSON.stringify(name)})`;
		lastEmit = i;
	}

	const rewritten = lastEmit === 0 ? expr : out + expr.slice(lastEmit);
	return rewriteDynamicBrackets(rewritten);
}

/**
 * Jinja2 `namespace(...)` constructor: creates a mutable dictionary object
 * that can be updated inside `for` loops via `{% set ns.key = value %}`.
 */
export function createNamespace(
	initial?: Record<string, unknown>,
): Record<string, unknown> {
	const ns: Record<string, unknown> = Object.create(null) as Record<
		string,
		unknown
	>;
	if (initial != null && typeof initial === "object") {
		for (const [k, v] of Object.entries(initial)) {
			if (!BLOCKED_PROPS.has(k)) {
				ns[k] = v;
			}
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
		cycle(...values: unknown[]): unknown {
			if (values.length === 0) return undefined;
			return values[idx % values.length];
		},
	};
}
