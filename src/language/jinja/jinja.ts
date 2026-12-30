import { dirname } from "node:path";
import { type ShotputConfig, createConfig } from "../../config";
import {
	type Refusal,
	hasRun,
	holdValue,
	inCaughtTextRefusal,
	liveReference,
	refuseFirst,
	scanTemplate,
} from "../../heldText";
import { getLogger } from "../../logger";
import { hasNestedPlaceholder, scanPlaceholders } from "../../placeholders";
import { validateRealPath } from "../../security";
import {
	type HeldOutput,
	type JinjaAstNode,
	type JinjaMacroParam,
	JinjaTemplateError,
	compileJinjaAstToAot,
} from "./codegen";
import { createNamespace, isBlockedProp, makeLoopContext } from "./scope";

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
const COMPILED_EXPR_CACHE_CAP = 4096;
const globalCompiledExprCache = new Map<string, CompiledExpr>();
const INCLUDE_TAG_RE = /\{%-?\s*include\s+['"]([^'"]+)['"]\s*-?%\}/g;
const ENDRAW_TAG_RE = /\{%(-?)\s*endraw\s*(-?)%\}/g;
const MAX_INCLUDE_DEPTH = 10;
const log = getLogger("jinja");

type Node = JinjaAstNode;

interface CompiledTemplate {
	ast: Node[];
	render: CompiledJinjaRenderer;
}

type ExprScope = Record<string, unknown>;
type CompiledExpr = (scope: ExprScope) => unknown;
type CompareOp = "==" | "!=" | ">=" | "<=" | ">" | "<";

function evictOldestIfNeeded<K, V>(cache: Map<K, V>, cap: number): void {
	if (cache.size >= cap) {
		const firstKey = cache.keys().next().value;
		if (firstKey !== undefined) cache.delete(firstKey);
	}
}

function isTruthy(value: unknown): boolean {
	if (value == null) return false;
	if (typeof value === "boolean") return value;
	if (typeof value === "number") return value !== 0;
	if (typeof value === "string") return value.length > 0;
	if (Array.isArray(value)) return value.length > 0;
	return true;
}

function toArray(value: unknown): unknown[] {
	if (Array.isArray(value)) return value;
	if (value == null) return [];
	return [value];
}

function splitTopLevel(input: string, separator: string): string[] {
	if (!input.includes(separator)) return [input.trim()];
	const out: string[] = [];
	let depthParen = 0;
	let depthBracket = 0;
	let depthBrace = 0;
	let quote: "'" | '"' | null = null;
	let start = 0;
	for (let i = 0; i < input.length; i++) {
		const c = input[i];
		if (quote !== null) {
			if (c === quote && input[i - 1] !== "\\") quote = null;
			continue;
		}
		if (c === "'" || c === '"') {
			quote = c;
			continue;
		}
		if (c === "(") depthParen++;
		else if (c === ")") depthParen--;
		else if (c === "[") depthBracket++;
		else if (c === "]") depthBracket--;
		else if (c === "{") depthBrace++;
		else if (c === "}") depthBrace--;
		const atTop =
			depthParen === 0 &&
			depthBracket === 0 &&
			depthBrace === 0 &&
			quote === null;
		if (atTop && c === separator) {
			out.push(input.slice(start, i).trim());
			start = i + 1;
		}
	}
	out.push(input.slice(start).trim());
	return out;
}

const pathSplitCache = new Map<string, string[]>();
const PATH_SPLIT_CACHE_CAP = 4096;

function getByPath(scope: ExprScope, path: string): unknown {
	let keys = pathSplitCache.get(path);
	if (keys === undefined) {
		keys = path.split(".");
		if (pathSplitCache.size >= PATH_SPLIT_CACHE_CAP) {
			const first = pathSplitCache.keys().next().value;
			if (first !== undefined) pathSplitCache.delete(first);
		}
		pathSplitCache.set(path, keys);
	}
	let current: unknown = scope;
	for (let i = 0; i < keys.length; i++) {
		const key = keys[i];
		if (key === undefined || isBlockedProp(key)) return undefined;
		if (current == null || typeof current !== "object") return undefined;
		current = (current as Record<string, unknown>)[key];
	}
	return current;
}

type NestDepth = {
	paren: number;
	bracket: number;
	brace: number;
};

function closingQuoteClears(
	ch: number,
	quote: "'" | '"',
	prev: number,
): boolean {
	const matches = (ch === 39 && quote === "'") || (ch === 34 && quote === '"');
	return matches && prev !== 92;
}

function openingQuote(ch: number): "'" | '"' | null {
	if (ch === 39) return "'";
	if (ch === 34) return '"';
	return null;
}

function updateNestDepth(ch: number, depth: NestDepth): void {
	if (ch === 40) depth.paren++;
	else if (ch === 41) depth.paren--;
	else if (ch === 91) depth.bracket++;
	else if (ch === 93) depth.bracket--;
	else if (ch === 123) depth.brace++;
	else if (ch === 125) depth.brace--;
}

function compareOpAt(
	expr: string,
	i: number,
	ch: number,
): { op: CompareOp; opLen: number } | null {
	if (ch === 61 && expr.charCodeAt(i + 1) === 61) {
		return { op: "==", opLen: 2 };
	}
	if (ch === 33 && expr.charCodeAt(i + 1) === 61) {
		return { op: "!=", opLen: 2 };
	}
	if (ch === 62) {
		if (expr.charCodeAt(i + 1) === 61) {
			return { op: ">=", opLen: 2 };
		}
		return { op: ">", opLen: 1 };
	}
	if (ch === 60) {
		if (expr.charCodeAt(i + 1) === 61) {
			return { op: "<=", opLen: 2 };
		}
		return { op: "<", opLen: 1 };
	}
	return null;
}

function parseSimpleCompare(expr: string): {
	left: string;
	op: CompareOp;
	right: string;
} | null {
	const depth: NestDepth = { paren: 0, bracket: 0, brace: 0 };
	let quote: "'" | '"' | null = null;
	for (let i = 0; i < expr.length; i++) {
		const ch = expr.charCodeAt(i);
		if (quote !== null) {
			if (closingQuoteClears(ch, quote, expr.charCodeAt(i - 1))) quote = null;
			continue;
		}
		const opened = openingQuote(ch);
		if (opened !== null) {
			quote = opened;
			continue;
		}
		updateNestDepth(ch, depth);
		if (depth.paren !== 0 || depth.bracket !== 0 || depth.brace !== 0) continue;
		const found = compareOpAt(expr, i, ch);
		if (found === null) continue;
		const left = expr.slice(0, i).trim();
		const right = expr.slice(i + found.opLen).trim();
		if (left.length === 0 || right.length === 0) return null;
		return { left, op: found.op, right };
	}
	return null;
}

function looksNumeric(expr: string): boolean {
	let i = 0;
	if (expr.charCodeAt(0) === 45) i++;
	if (i >= expr.length) return false;
	let hasDot = false;
	let hasDigit = false;
	for (; i < expr.length; i++) {
		const ch = expr.charCodeAt(i);
		if (ch >= 48 && ch <= 57) {
			hasDigit = true;
			continue;
		}
		if (ch === 46 && !hasDot) {
			hasDot = true;
			continue;
		}
		return false;
	}
	return hasDigit;
}

function compileLiteralExpr(expr: string): CompiledExpr | null {
	if (expr === "true") return () => true;
	if (expr === "false") return () => false;
	if (expr === "none" || expr === "null") return () => null;
	if (expr === "undefined") return () => undefined;
	if (looksNumeric(expr)) {
		const num = Number(expr);
		return () => num;
	}
	const first = expr.charCodeAt(0);
	const last = expr.charCodeAt(expr.length - 1);
	if ((first === 34 && last === 34) || (first === 39 && last === 39)) {
		const unwrapped = expr.slice(1, -1);
		return () => unwrapped;
	}
	return null;
}

function isPathExpr(expr: string): boolean {
	if (expr.length === 0) return false;
	const first = expr.charCodeAt(0);
	if (
		!(first >= 65 && first <= 90) &&
		!(first >= 97 && first <= 122) &&
		first !== 95 &&
		first !== 36
	)
		return false;
	for (let i = 1; i < expr.length; i++) {
		const ch = expr.charCodeAt(i);
		if (
			(ch >= 65 && ch <= 90) ||
			(ch >= 97 && ch <= 122) ||
			(ch >= 48 && ch <= 57) ||
			ch === 95 ||
			ch === 36 ||
			ch === 46
		)
			continue;
		return false;
	}
	return true;
}

function compilePathExpr(expr: string): CompiledExpr | null {
	if (!isPathExpr(expr)) return null;
	const path = expr;
	return (scope) => getByPath(scope, path);
}

function compileCallExpr(expr: string): CompiledExpr | null {
	const call = parseCall(expr);
	if (call.name.length === 0) return null;
	if (!expr.endsWith(")")) return null;
	const calleeExpr = compilePathExpr(call.name);
	if (calleeExpr === null) return null;
	const argFns = call.args.map((arg) => compileExpr(arg));
	return (scope) => {
		const callee = calleeExpr(scope);
		if (typeof callee !== "function") return undefined;
		const argValues = argFns.map((fn) => fn(scope));
		return (callee as (...args: unknown[]) => unknown)(...argValues);
	};
}

function compareValues(left: unknown, op: CompareOp, right: unknown): boolean {
	if (op === "==") return left === right;
	if (op === "!=") return left !== right;
	const bothNumbers = typeof left === "number" && typeof right === "number";
	const bothStrings = typeof left === "string" && typeof right === "string";
	if (!bothNumbers && !bothStrings) return false;
	if (op === ">=") return left >= right;
	if (op === "<=") return left <= right;
	if (op === ">") return left > right;
	return left < right;
}

function compileSimpleExpr(expr: string): CompiledExpr | null {
	const literal = compileLiteralExpr(expr);
	if (literal !== null) return literal;
	const callExpr = compileCallExpr(expr);
	if (callExpr !== null) return callExpr;
	const pathExpr = compilePathExpr(expr);
	if (pathExpr !== null) return pathExpr;
	const cmp = parseSimpleCompare(expr);
	if (cmp !== null) {
		const leftFn = compileExpr(cmp.left);
		const rightFn = compileExpr(cmp.right);
		return (scope) => compareValues(leftFn(scope), cmp.op, rightFn(scope));
	}
	return null;
}

const KEYWORD_MAP: Record<string, string> = {
	none: "null",
	None: "null",
	True: "true",
	False: "false",
	true: "true",
	false: "false",
};

function isWordStart(ch: number): boolean {
	return (
		(ch >= 65 && ch <= 90) || (ch >= 97 && ch <= 122) || ch === 95 || ch === 36
	);
}

function isWordPart(ch: number): boolean {
	return isWordStart(ch) || (ch >= 48 && ch <= 57);
}

function skipQuotedSpan(expr: string, start: number): number {
	const quote = expr.charCodeAt(start);
	let i = start + 1;
	while (i < expr.length) {
		const c = expr.charCodeAt(i);
		if (c === 92) {
			i += 2;
			continue;
		}
		if (c === quote) return i + 1;
		i++;
	}
	return expr.length;
}

/** The names in a template string would not be read from the context. */
function refuseTemplateString(expr: string): void {
	let i = 0;
	while (i < expr.length) {
		const ch = expr.charCodeAt(i);
		if (ch === 96) {
			throw new JinjaTemplateError(
				`A template string is not supported in a Jinja2 expression. Join the texts with "+". Expression: ${expr}`,
			);
		}
		i = openingQuote(ch) === null ? i + 1 : skipQuotedSpan(expr, i);
	}
}

function isPropertyOrObjectKey(
	expr: string,
	start: number,
	end: number,
): boolean {
	let prevIdx = start - 1;
	while (prevIdx >= 0 && expr.charCodeAt(prevIdx) <= 32) prevIdx--;
	if (prevIdx >= 0 && expr.charCodeAt(prevIdx) === 46) return true;

	let nextIdx = end;
	while (nextIdx < expr.length && expr.charCodeAt(nextIdx) <= 32) nextIdx++;
	return (
		nextIdx < expr.length &&
		expr.charCodeAt(nextIdx) === 58 &&
		prevIdx >= 0 &&
		(expr.charCodeAt(prevIdx) === 123 || expr.charCodeAt(prevIdx) === 44)
	);
}

function toJsExpr(expr: string): string {
	refuseTemplateString(expr);
	let out = "";
	let i = 0;
	let lastEmit = 0;
	const len = expr.length;

	while (i < len) {
		const ch = expr.charCodeAt(i);
		if (ch === 34 || ch === 39 || ch === 96) {
			i = skipQuotedSpan(expr, i);
			continue;
		}
		if (!isWordStart(ch)) {
			i++;
			continue;
		}
		const start = i;
		i++;
		while (i < len && isWordPart(expr.charCodeAt(i))) i++;
		const replacement = KEYWORD_MAP[expr.slice(start, i)];
		if (replacement === undefined || isPropertyOrObjectKey(expr, start, i)) {
			continue;
		}
		out += expr.slice(lastEmit, start);
		out += replacement;
		lastEmit = i;
	}

	if (lastEmit === 0) return expr;
	return out + expr.slice(lastEmit);
}

function parseCall(part: string): { name: string; args: string[] } {
	const paren = part.indexOf("(");
	if (paren === -1 || !part.endsWith(")")) {
		return { name: part.trim(), args: [] };
	}
	const name = part.slice(0, paren).trim();
	const argStr = part.slice(paren + 1, -1).trim();
	if (argStr.length === 0) return { name, args: [] };
	if (!argStr.includes(",")) return { name, args: [argStr] };
	return { name, args: splitTopLevel(argStr, ",") };
}

function applyFilter(name: string, value: unknown, args: unknown[]): unknown {
	if (name === "trim") {
		return String(value ?? "").trim();
	}
	if (name === "upper") {
		return String(value ?? "").toUpperCase();
	}
	if (name === "lower") {
		return String(value ?? "").toLowerCase();
	}
	if (name === "default") {
		if (value == null || value === "") {
			return args[0] ?? "";
		}
		return value;
	}
	if (name === "length") {
		if (Array.isArray(value) || typeof value === "string") return value.length;
		if (value != null && typeof value === "object") {
			return Object.keys(value as Record<string, unknown>).length;
		}
		return 0;
	}
	return value;
}

function applyTest(name: string, value: unknown, args: unknown[]): boolean {
	if (name === "divisibleby") {
		const by = Number(args[0] ?? 1);
		const num = Number(value ?? 0);
		return by !== 0 && num % by === 0;
	}
	if (name === "defined") {
		return value !== undefined;
	}
	if (name === "undefined") {
		return value === undefined;
	}
	if (name === "odd") {
		return Number(value ?? 0) % 2 === 1;
	}
	if (name === "even") {
		return Number(value ?? 0) % 2 === 0;
	}
	return false;
}

/** Split at a word of Jinja2 that stands outside quotes and brackets. */
function splitAtWord(input: string, word: string): string[] {
	if (!input.includes(word)) return [input];
	const out: string[] = [];
	const depth: NestDepth = { paren: 0, bracket: 0, brace: 0 };
	let last = 0;
	let i = 0;
	while (i < input.length) {
		const ch = input.charCodeAt(i);
		if (openingQuote(ch) !== null || ch === 96) {
			i = skipQuotedSpan(input, i);
			continue;
		}
		if (!isWordPart(ch)) {
			updateNestDepth(ch, depth);
			i++;
			continue;
		}
		const start = i;
		while (i < input.length && isWordPart(input.charCodeAt(i))) i++;
		if (
			input.slice(start, i) === word &&
			depth.paren === 0 &&
			depth.bracket === 0 &&
			depth.brace === 0 &&
			!isPropertyOrObjectKey(input, start, i)
		) {
			out.push(input.slice(last, start).trim());
			last = i;
		}
	}
	out.push(input.slice(last).trim());
	return out;
}

type Logic =
	| { word: "or" | "and"; parts: string[] }
	| { word: "not"; inner: string };

/**
 * The outermost logic word: `or` binds weaker than `and`, `and` weaker than
 * `not`, and `not` weaker than a comparison, a test or a filter.
 */
function parseLogic(expr: string): Logic | null {
	for (const word of ["or", "and"] as const) {
		const parts = splitAtWord(expr, word);
		if (parts.length > 1 && !parts.includes("")) return { word, parts };
	}
	const [before, ...rest] = splitAtWord(expr, "not");
	if (before !== "" || rest.length === 0) return null;
	const inner = expr.slice(expr.indexOf("not") + 3).trim();
	return inner === "" ? null : { word: "not", inner };
}

function compileLogicalExpr(expr: string): CompiledExpr | null {
	const logic = parseLogic(expr);
	if (logic === null) return null;
	if (logic.word === "not") {
		const inner = compileExpr(logic.inner);
		return (scope) => !isTruthy(inner(scope));
	}
	const fns = logic.parts.map((part) => compileExpr(part));
	const stopsAt = logic.word === "or";
	return (scope) => {
		let last: unknown;
		for (const fn of fns) {
			last = fn(scope);
			if (isTruthy(last) === stopsAt) return last;
		}
		return last;
	};
}

/** What the code of `aotExpr` calls. */
const EXPR_HELPERS = {
	__isTruthy: isTruthy,
	__applyFilter: applyFilter,
	__applyTest: applyTest,
	__namespace: createNamespace,
};

/** A name that is not in the context is undefined and not an error. */
function withMissingNames(scope: ExprScope): ExprScope {
	return new Proxy(scope, {
		has: (target, name) =>
			name in target ||
			!(name in globalThis || name in EXPR_HELPERS || name === "__last"),
	});
}

function compileJsExpr(expr: string): CompiledExpr {
	const jsExpr = aotExpr(expr);
	let fn: (scope: ExprScope, ...helpers: unknown[]) => unknown;
	try {
		fn = new Function(
			"scope",
			...Object.keys(EXPR_HELPERS),
			"__last",
			`with (scope) { return (${jsExpr}); }`,
		) as typeof fn;
	} catch (error) {
		log.warn(
			`Failed to compile Jinja expression "${expr}": ${error instanceof Error ? error.message : String(error)}`,
		);
		return () => undefined;
	}
	return (scope) => {
		try {
			return fn(withMissingNames(scope), ...Object.values(EXPR_HELPERS));
		} catch (error) {
			log.warn(
				`Failed to evaluate Jinja expression "${expr}": ${error instanceof Error ? error.message : String(error)}`,
			);
			return undefined;
		}
	};
}

function compileExpr(expr: string): CompiledExpr {
	const trimmed = expr.trim();
	if (trimmed.length === 0) return () => "";

	const named = parseNamespaceCall(trimmed);
	if (named !== null) {
		const values = named.map(({ key, expr: value }) => ({
			key,
			valueOf: compileExpr(value),
		}));
		return (scope) =>
			createNamespace(
				Object.fromEntries(
					values.map(({ key, valueOf }) => [key, valueOf(scope)]),
				),
			);
	}

	const logical = compileLogicalExpr(trimmed);
	if (logical !== null) return logical;

	const hasPipe = trimmed.includes("|");
	const hasIs = trimmed.includes(" is ");

	if (!hasPipe && !hasIs) {
		const simple = compileSimpleExpr(trimmed);
		if (simple !== null) return simple;
		return compileJsExpr(trimmed);
	}

	if (hasIs) {
		const isMatch = trimmed.match(
			/^(.*?)\s+is\s+(not\s+)?([a-zA-Z_][a-zA-Z0-9_]*)(?:\((.*)\))?$/,
		);
		if (isMatch !== null) {
			const left = compileExpr(isMatch[1] ?? "");
			const neg = (isMatch[2] ?? "").trim().startsWith("not");
			const testName = (isMatch[3] ?? "").trim();
			const argExpr = (isMatch[4] ?? "").trim();
			const args = argExpr.length > 0 ? splitTopLevel(argExpr, ",") : [];
			const argFns = args.map((arg) => compileExpr(arg));
			return (scope) => {
				const leftValue = left(scope);
				const argValues = argFns.map((argFn) => argFn(scope));
				const result = applyTest(testName, leftValue, argValues);
				return neg ? !result : result;
			};
		}
	}

	if (hasPipe) {
		const pipeParts = splitFilters(trimmed);
		if (pipeParts.length > 1) {
			const baseExpr = compileExpr(pipeParts[0] ?? "");
			const filters = pipeParts.slice(1).map((part) => {
				const call = parseCall(part);
				return {
					name: call.name,
					argFns: call.args.map((arg) => compileExpr(arg)),
				};
			});
			return (scope) => {
				let value = baseExpr(scope);
				for (const filter of filters) {
					const argValues = filter.argFns.map((argFn) => argFn(scope));
					value = applyFilter(filter.name, value, argValues);
				}
				return value;
			};
		}
	}

	const simple = compileSimpleExpr(trimmed);
	if (simple !== null) return simple;

	return compileJsExpr(trimmed);
}

function parseAssignments(expr: string): Array<{ name: string; expr: string }> {
	const out: Array<{ name: string; expr: string }> = [];
	for (const part of splitTopLevel(expr, ",")) {
		const eq = part.indexOf("=");
		if (eq === -1) continue;
		const name = part.slice(0, eq).trim();
		const valueExpr = part.slice(eq + 1).trim();
		if (name.length === 0 || valueExpr.length === 0) continue;
		out.push({ name, expr: valueExpr });
	}
	return out;
}

type TemplateToken =
	| { type: "text"; value: string }
	| { type: "live"; value: string }
	| { type: "output"; expr: string }
	| { type: "statement"; tag: string; payload: string };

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
};

function stopBitForTag(tag: string): number {
	return STOP_TAG_MAP[tag] ?? STOP_NONE;
}

function parseTagAndPayload(stmtInner: string): {
	tag: string;
	payload: string;
} {
	let i = 0;
	const sLen = stmtInner.length;
	while (i < sLen && stmtInner.charCodeAt(i) <= 32) i++;
	const start = i;
	while (
		i < sLen &&
		stmtInner.charCodeAt(i) > 32 &&
		stmtInner.charCodeAt(i) !== 40
	)
		i++;
	const tag = stmtInner.slice(start, i);
	while (i < sLen && stmtInner.charCodeAt(i) <= 32) i++;
	return { tag, payload: stmtInner.slice(i) };
}

function trimPrevTextToken(tokens: TemplateToken[]): void {
	const last = tokens[tokens.length - 1];
	if (last !== undefined && last.type === "text") {
		last.value = last.value.trimEnd();
	}
}

function skipLeadingSpace(template: string, pos: number): number {
	let i = pos;
	const len = template.length;
	while (i < len && template.charCodeAt(i) <= 32) i++;
	return i;
}

function stripTrimMarkers(
	template: string,
	contentStart: number,
	contentEnd: number,
	tokens: TemplateToken[],
): { innerStart: number; innerEnd: number; trimRight: boolean } {
	let innerStart = contentStart;
	let innerEnd = contentEnd;
	if (innerStart < innerEnd && template.charCodeAt(innerStart) === 45) {
		trimPrevTextToken(tokens);
		innerStart++;
	}
	let trimRight = false;
	if (innerEnd > innerStart && template.charCodeAt(innerEnd - 1) === 45) {
		trimRight = true;
		innerEnd--;
	}
	return { innerStart, innerEnd, trimRight };
}

function lexRawBlock(
	template: string,
	afterOpenTag: number,
	trimRightOpen: boolean,
	tokens: TemplateToken[],
): number {
	const rawStart = trimRightOpen
		? skipLeadingSpace(template, afterOpenTag)
		: afterOpenTag;
	ENDRAW_TAG_RE.lastIndex = rawStart;
	const endRawMatch = ENDRAW_TAG_RE.exec(template);
	if (endRawMatch === null) {
		tokens.push({ type: "text", value: template.slice(rawStart) });
		return template.length;
	}
	let rawText = template.slice(rawStart, endRawMatch.index);
	if (endRawMatch[1] === "-") {
		rawText = rawText.trimEnd();
	}
	tokens.push({ type: "text", value: rawText });
	const afterEndRaw = endRawMatch.index + endRawMatch[0].length;
	return endRawMatch[2] === "-"
		? skipLeadingSpace(template, afterEndRaw)
		: afterEndRaw;
}

function lexTemplate(template: string): TemplateToken[] {
	const tokens: TemplateToken[] = [];
	let cursor = 0;
	let textStart = 0;
	const len = template.length;

	while (cursor < len) {
		const braceIdx = template.indexOf("{", cursor);

		if (braceIdx === -1 || braceIdx >= len - 1) {
			break;
		}

		const next = template.charCodeAt(braceIdx + 1);

		if (next !== 123 && next !== 37 && next !== 35) {
			cursor = braceIdx + 1;
			continue;
		}

		if (braceIdx > textStart) {
			tokens.push({ type: "text", value: template.slice(textStart, braceIdx) });
		}

		const closeDelim = next === 35 ? "#}" : next === 123 ? "}}" : "%}";
		const end = template.indexOf(closeDelim, braceIdx + 2);
		if (end === -1) {
			textStart = braceIdx;
			cursor = len;
			break;
		}
		const { innerStart, innerEnd, trimRight } = stripTrimMarkers(
			template,
			braceIdx + 2,
			end,
			tokens,
		);
		const afterClose = end + 2;

		if (next === 35) {
			cursor = trimRight ? skipLeadingSpace(template, afterClose) : afterClose;
			textStart = cursor;
		} else if (next === 123) {
			tokens.push({
				type: "output",
				expr: template.slice(innerStart, innerEnd).trim(),
			});
			cursor = trimRight ? skipLeadingSpace(template, afterClose) : afterClose;
			textStart = cursor;
		} else {
			const stmtInner = template.slice(innerStart, innerEnd).trim();
			const { tag, payload } = parseTagAndPayload(stmtInner);
			if (tag === "raw") {
				cursor = lexRawBlock(template, afterClose, trimRight, tokens);
				textStart = cursor;
			} else {
				tokens.push({ type: "statement", tag, payload });
				cursor = trimRight
					? skipLeadingSpace(template, afterClose)
					: afterClose;
				textStart = cursor;
			}
		}
	}

	if (textStart < len) {
		tokens.push({ type: "text", value: template.slice(textStart) });
	}
	return tokens;
}

function parseFilterChain(
	expr: string,
): Array<{ name: string; args: string[] }> {
	return splitTopLevel(expr, "|")
		.map((part) => part.trim())
		.filter(Boolean)
		.map((part) => parseCall(part));
}

function parseCallHeader(payload: string): {
	callerParams: string[];
	calleeExpr: string;
} {
	const trimmed = payload.trim();
	if (trimmed.startsWith("(")) {
		let depth = 0;
		for (let i = 0; i < trimmed.length; i++) {
			const ch = trimmed.charCodeAt(i);
			if (ch === 40) depth++;
			else if (ch === 41) {
				depth--;
				if (depth === 0) {
					const paramsRaw = trimmed.slice(1, i).trim();
					const callerParams =
						paramsRaw.length > 0
							? splitTopLevel(paramsRaw, ",")
									.map((p) => p.trim())
									.filter(Boolean)
							: [];
					return { callerParams, calleeExpr: trimmed.slice(i + 1).trim() };
				}
			}
		}
	}
	return { callerParams: [], calleeExpr: trimmed };
}

/** Raw blocks and comments leave neighbouring text tokens: make each run one. */
function joinTextTokens(tokens: TemplateToken[]): TemplateToken[] {
	const out: TemplateToken[] = [];
	let texts: string[] = [];
	const flush = (): void => {
		if (texts.length > 0) out.push({ type: "text", value: texts.join("") });
		texts = [];
	};
	for (const token of tokens) {
		if (token.type === "text") {
			texts.push(token.value);
			continue;
		}
		flush();
		out.push(token);
	}
	flush();
	return out;
}

/**
 * Split the text tokens at the shell and sqlite placeholders of the template.
 * Only text counts: what an expression or a tag puts between two texts is not
 * part of the template, so such a placeholder cannot reach across it.
 */
function separateLiveTokens(lexed: TemplateToken[]): {
	tokens: TemplateToken[];
	refusals: Refusal[];
	whole: boolean;
} {
	const tokens = joinTextTokens(lexed);
	const out: TemplateToken[] = [];
	const refusals: Refusal[] = [];
	let whole = false;
	for (const [i, token] of tokens.entries()) {
		if (token.type !== "text") {
			out.push(token);
			continue;
		}
		const follower = i + 1 < tokens.length ? "value" : undefined;
		const scan = scanTemplate(token.value, follower);
		refusals.push(...scan.refusals);
		whole ||=
			scanPlaceholders(token.value).openStart !== -1 ||
			hasNestedPlaceholder(token.value);
		for (const { kind, value } of scan.pieces) {
			out.push({ type: kind, value });
		}
	}
	return { tokens: out, refusals, whole };
}

class Parser {
	private readonly tokens: TemplateToken[];
	private index = 0;
	private lastStopTag: string | undefined;
	private lastStopPayload: string | undefined;
	/** `break` and `continue` have a loop to act on. */
	private inLoop = false;
	/** The blocks around the current token that catch their text. */
	private readonly catching: string[] = [];
	/** For the shell and sqlite placeholders inside those blocks */
	readonly refusals: Refusal[] = [];

	constructor(tokens: TemplateToken[]) {
		this.tokens = tokens;
	}

	parse(): Node[] {
		return this.parseNodes(STOP_NONE);
	}

	private parseStatement(token: {
		type: "statement";
		tag: string;
		payload: string;
	}): Node | undefined {
		switch (token.tag) {
			case "if":
				return this.parseIf(token.payload);
			case "for":
				return this.parseFor(token.payload);
			case "set":
				return this.parseSet(token.payload);
			case "with":
				return this.parseWith(token.payload);
			case "macro":
				return this.parseMacro(token.payload);
			case "filter":
				return this.parseFilter(token.payload);
			case "call":
				return this.parseCall(token.payload);
			case "break":
			case "continue":
				if (!this.inLoop) {
					throw new JinjaTemplateError(
						`"{% ${token.tag} %}" stands outside of a loop. A macro or call block inside a loop does not count as part of it.`,
					);
				}
				this.index++;
				return { kind: token.tag };
			default:
				this.index++;
				return undefined;
		}
	}

	private parseNodes(stopMask: number): Node[] {
		this.lastStopTag = undefined;
		this.lastStopPayload = undefined;
		const nodes: Node[] = [];
		while (this.index < this.tokens.length) {
			const token = this.tokens[this.index];
			if (token === undefined) break;
			if (token.type === "text" || token.type === "live") {
				const block = this.catching.at(-1);
				if (token.type === "live" && block !== undefined) {
					this.refusals.push(inCaughtTextRefusal(token.value, block));
				}
				nodes.push({ kind: token.type, value: token.value });
				this.index++;
				continue;
			}
			if (token.type === "output") {
				nodes.push({ kind: "output", expr: token.expr });
				this.index++;
				continue;
			}
			const stopBit = stopBitForTag(token.tag);
			if ((stopMask & stopBit) !== 0) {
				this.lastStopTag = token.tag;
				this.lastStopPayload = token.payload;
				this.index++;
				return nodes;
			}
			const stmtNode = this.parseStatement(token);
			if (stmtNode !== undefined) {
				nodes.push(stmtNode);
			}
		}
		return nodes;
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

	private parseIf(condPayload: string): Node {
		this.index++;
		const branches: Array<{ cond: string; body: Node[] }> = [];
		let elseBody: Node[] = [];
		let currentCond = condPayload;
		while (true) {
			const branchBody = this.parseNodes(STOP_ELIF | STOP_ELSE | STOP_ENDIF);
			branches.push({ cond: currentCond, body: branchBody });
			if (this.lastStopTag === "elif") {
				currentCond = this.lastStopPayload ?? "";
				continue;
			}
			if (this.lastStopTag === "else") {
				elseBody = this.parseNodes(STOP_ENDIF);
			}
			break;
		}
		return { kind: "if", branches, elseBody };
	}

	private parseFor(payload: string): Node | undefined {
		this.index++;
		const match = payload.match(/^(.*?)\s+in\s+(.*)$/);
		if (match === null) return undefined;
		const targets = splitTopLevel((match[1] ?? "").trim(), ",")
			.map((v) => v.trim())
			.filter(Boolean);
		const rawIterable = (match[2] ?? "").trim();
		const ifSplit = splitAtWord(rawIterable, "if");
		const iterableExpr = (ifSplit[0] ?? "").trim();
		const filterExpr =
			ifSplit.length > 1 ? ifSplit.slice(1).join(" if ").trim() : undefined;
		const body = this.parseInLoop(true, () =>
			this.parseNodes(STOP_ELSE | STOP_ENDFOR),
		);
		let elseBody: Node[] = [];
		if (this.lastStopTag === "else") {
			elseBody = this.parseNodes(STOP_ENDFOR);
		}
		return {
			kind: "for",
			targets,
			iterableExpr,
			filterExpr,
			body,
			elseBody,
		};
	}

	private parseSet(payload: string): Node | undefined {
		this.index++;
		const eq = findTopLevelEquals(payload);
		if (eq !== -1) {
			const lhs = payload.slice(0, eq).trim();
			const expr = payload.slice(eq + 1).trim();
			const dot = lhs.lastIndexOf(".");
			if (dot !== -1) {
				return {
					kind: "setAttr",
					target: lhs.slice(0, dot).trim(),
					prop: lhs.slice(dot + 1).trim(),
					expr,
				};
			}
			return { kind: "set", name: lhs, expr };
		}
		// Block assignment: {% set name %}...{% endset %} or {% set name | filter %}...{% endset %}
		const pipeParts = splitTopLevel(payload, "|");
		const name = (pipeParts[0] ?? "").trim();
		if (name.length === 0) return undefined;
		const filters =
			pipeParts.length > 1
				? parseFilterChain(pipeParts.slice(1).join("|"))
				: [];
		const body = this.parseCaught(STOP_ENDSET, `the block set "${name}"`);
		return { kind: "setBlock", name, filters, body };
	}

	private parseWith(payload: string): Node {
		this.index++;
		const body = this.parseNodes(STOP_ENDWITH);
		return {
			kind: "with",
			assignments: parseAssignments(payload),
			body,
		};
	}

	private parseMacro(payload: string): Node {
		this.index++;
		const sig = parseMacroSignature(payload);
		const body = this.parseInLoop(false, () =>
			this.parseCaught(STOP_ENDMACRO, `the macro "${sig.name}"`),
		);
		return {
			kind: "macro",
			name: sig.name,
			params: sig.params,
			body,
		};
	}

	private parseFilter(payload: string): Node {
		this.index++;
		const body = this.parseCaught(STOP_ENDFILTER, "a filter block");
		return {
			kind: "filter",
			filters: parseFilterChain(payload),
			body,
		};
	}

	private parseCall(payload: string): Node {
		this.index++;
		const { callerParams, calleeExpr } = parseCallHeader(payload);
		const body = this.parseInLoop(false, () =>
			this.parseCaught(STOP_ENDCALL, "a call block"),
		);
		return {
			kind: "call",
			calleeExpr,
			callerParams,
			body,
		};
	}
}

function findTopLevelEquals(input: string): number {
	const depth: NestDepth = { paren: 0, bracket: 0, brace: 0 };
	let quote: "'" | '"' | null = null;
	for (let i = 0; i < input.length; i++) {
		const ch = input.charCodeAt(i);
		const prev = i > 0 ? input.charCodeAt(i - 1) : 0;
		if (quote !== null) {
			if (closingQuoteClears(ch, quote, prev)) quote = null;
			continue;
		}
		const opened = openingQuote(ch);
		if (opened !== null) {
			quote = opened;
			continue;
		}
		updateNestDepth(ch, depth);
		if (
			ch === 61 &&
			depth.paren === 0 &&
			depth.bracket === 0 &&
			depth.brace === 0 &&
			input.charCodeAt(i + 1) !== 61 &&
			prev !== 33 &&
			prev !== 60 &&
			prev !== 62
		) {
			return i;
		}
	}
	return -1;
}

function parseMacroSignature(payload: string): {
	name: string;
	params: JinjaMacroParam[];
} {
	const match = payload.match(/^([a-zA-Z_][a-zA-Z0-9_]*)\s*\((.*)\)$/);
	if (match === null) {
		return { name: payload.trim(), params: [] };
	}
	const name = (match[1] ?? "").trim();
	const argsRaw = (match[2] ?? "").trim();
	const rawParams = argsRaw.length > 0 ? splitTopLevel(argsRaw, ",") : [];
	const params: JinjaMacroParam[] = [];
	for (const raw of rawParams) {
		const trimmed = raw.trim();
		if (trimmed.length === 0) continue;
		const eq = findTopLevelEquals(trimmed);
		if (eq !== -1) {
			params.push({
				name: trimmed.slice(0, eq).trim(),
				defaultExpr: trimmed.slice(eq + 1).trim(),
			});
		} else {
			params.push({ name: trimmed });
		}
	}
	return { name, params };
}

type Caller = (...args: unknown[]) => string;

interface RenderControl {
	signal: "none" | "break" | "continue";
	/** One for the whole template: a macro can be called from any block. */
	call: { caller?: Caller };
	held: HeldOutput;
}

function bindLoopTargets(
	scope: ExprScope,
	targets: string[],
	item: unknown,
): void {
	if (targets.length <= 1) {
		const key = targets[0];
		if (key !== undefined) scope[key] = item;
		return;
	}
	const tuple = Array.isArray(item) ? item : [item];
	for (const [idx, key] of targets.entries()) {
		scope[key] = tuple[idx];
	}
}

function applyNodeFilters(
	initial: unknown,
	filters: Array<{ name: string; args: string[] }>,
	scope: ExprScope,
	getExpr: (expr: string) => CompiledExpr,
): unknown {
	let val = initial;
	for (const f of filters) {
		const args = f.args.map((a) => getExpr(a)(scope));
		val = applyFilter(f.name, val, args);
	}
	return val;
}

function renderForNode(
	node: Extract<Node, { kind: "for" }>,
	scope: ExprScope,
	getExpr: (expr: string) => CompiledExpr,
	ctrl: RenderControl,
): string {
	const rawIterable = toArray(getExpr(node.iterableExpr)(scope));
	const iterable =
		node.filterExpr !== undefined
			? rawIterable.filter((item) => {
					const filterScope = Object.create(scope) as ExprScope;
					bindLoopTargets(filterScope, node.targets, item);
					return isTruthy(getExpr(node.filterExpr as string)(filterScope));
				})
			: rawIterable;
	if (iterable.length === 0) {
		return renderNodes(node.elseBody, Object.create(scope), getExpr, ctrl);
	}
	let out = "";
	for (let idx = 0; idx < iterable.length; idx++) {
		const child = Object.create(scope) as ExprScope;
		bindLoopTargets(child, node.targets, iterable[idx]);
		child["loop"] = makeLoopContext(iterable, idx, 1);
		const loopCtrl: RenderControl = {
			signal: "none",
			call: ctrl.call,
			held: ctrl.held,
		};
		out += renderNodes(node.body, child, getExpr, loopCtrl);
		if (loopCtrl.signal === "break") break;
	}
	return out;
}

function renderCallNode(
	node: Extract<Node, { kind: "call" }>,
	scope: ExprScope,
	getExpr: (expr: string) => CompiledExpr,
	ctrl: RenderControl,
): string {
	const { call } = ctrl;
	const prevCaller = call.caller;
	call.caller = (...args: unknown[]) => {
		const child = Object.create(scope) as ExprScope;
		for (const [idx, paramName] of node.callerParams.entries()) {
			child[paramName] = args[idx];
		}
		return renderNodes(node.body, child, getExpr, {
			signal: "none",
			call,
			held: asWritten,
		});
	};
	try {
		const val = getExpr(node.calleeExpr)(scope);
		return val == null ? "" : ctrl.held.value(String(val));
	} finally {
		call.caller = prevCaller;
	}
}

/**
 * The filtered text of a block that catches it. Undefined when `break` or
 * `continue` left the block; `ctrl` then has the signal.
 */
function renderCaught(
	node: Extract<Node, { kind: "setBlock" | "filter" }>,
	scope: ExprScope,
	getExpr: (expr: string) => CompiledExpr,
	ctrl: RenderControl,
): unknown {
	const inner: RenderControl = {
		signal: "none",
		call: ctrl.call,
		held: asWritten,
	};
	const text = renderNodes(node.body, Object.create(scope), getExpr, inner);
	ctrl.signal = inner.signal;
	if (inner.signal !== "none") return undefined;
	return applyNodeFilters(text, node.filters, scope, getExpr);
}

function setAttribute(
	node: Extract<Node, { kind: "setAttr" }>,
	scope: ExprScope,
	getExpr: (expr: string) => CompiledExpr,
): void {
	if (isBlockedProp(node.prop)) return;
	const target = getExpr(node.target)(scope);
	if (target == null || typeof target !== "object") return;
	(target as Record<string, unknown>)[node.prop] = getExpr(node.expr)(scope);
}

function renderIfNode(
	node: Extract<Node, { kind: "if" }>,
	scope: ExprScope,
	getExpr: (expr: string) => CompiledExpr,
	ctrl: RenderControl,
): string {
	for (const branch of node.branches) {
		if (isTruthy(getExpr(branch.cond)(scope))) {
			return renderNodes(branch.body, scope, getExpr, ctrl);
		}
	}
	return renderNodes(node.elseBody, scope, getExpr, ctrl);
}

function macroFunction(
	node: Extract<Node, { kind: "macro" }>,
	scope: ExprScope,
	getExpr: (expr: string) => CompiledExpr,
	ctrl: RenderControl,
): Caller {
	return (...args: unknown[]) => {
		const child = Object.create(scope) as ExprScope;
		const { call } = ctrl;
		const { caller } = call;
		child["caller"] = caller;
		// A macro that this one calls must not get its caller.
		call.caller = undefined;
		try {
			for (const [idx, param] of node.params.entries()) {
				child[param.name] =
					args[idx] !== undefined
						? args[idx]
						: param.defaultExpr !== undefined
							? getExpr(param.defaultExpr)(child)
							: undefined;
			}
			return renderNodes(node.body, child, getExpr, {
				signal: "none",
				call,
				held: asWritten,
			});
		} finally {
			call.caller = caller;
		}
	};
}

function renderSingleNode(
	node: Node,
	scope: ExprScope,
	getExpr: (expr: string) => CompiledExpr,
	ctrl: RenderControl,
): string {
	switch (node.kind) {
		case "text":
			return node.value;
		case "live":
			return ctrl.held.live(node.value);
		case "output": {
			const val = getExpr(node.expr)(scope);
			return val == null ? "" : ctrl.held.value(String(val));
		}
		case "set":
			scope[node.name] = getExpr(node.expr)(scope);
			return "";
		case "setAttr":
			setAttribute(node, scope, getExpr);
			return "";
		case "setBlock": {
			const val = renderCaught(node, scope, getExpr, ctrl);
			if (ctrl.signal === "none") scope[node.name] = val;
			return "";
		}
		case "filter": {
			const val = renderCaught(node, scope, getExpr, ctrl);
			return val == null ? "" : ctrl.held.value(String(val));
		}
		case "with": {
			const child = Object.create(scope) as ExprScope;
			for (const assignment of node.assignments) {
				child[assignment.name] = getExpr(assignment.expr)(child);
			}
			return renderNodes(node.body, child, getExpr, ctrl);
		}
		case "macro":
			scope[node.name] = macroFunction(node, scope, getExpr, ctrl);
			return "";
		case "call":
			return renderCallNode(node, scope, getExpr, ctrl);
		case "if":
			return renderIfNode(node, scope, getExpr, ctrl);
		case "for":
			return renderForNode(node, scope, getExpr, ctrl);
		case "break":
			ctrl.signal = "break";
			return "";
		case "continue":
			ctrl.signal = "continue";
			return "";
	}
}

function renderNodes(
	nodes: Node[],
	scope: ExprScope,
	getExpr: (expr: string) => CompiledExpr,
	ctrl: RenderControl,
): string {
	let out = "";
	for (const node of nodes) {
		if (ctrl.signal !== "none") break;
		out += renderSingleNode(node, scope, getExpr, ctrl);
	}
	return out;
}

const AOT_EXPR_MATCH_REGEX =
	/^(.*?)\s+is\s+(not\s+)?([a-zA-Z_][a-zA-Z0-9_]*)(?:\((.*)\))?$/;
const NAMESPACE_CALL_RE = /^namespace\s*\(([\s\S]*)\)$/;

/** The named values of `namespace(...)`, or null for another expression. */
function parseNamespaceCall(
	trimmed: string,
): Array<{ key: string; expr: string }> | null {
	const nsMatch = trimmed.match(NAMESPACE_CALL_RE);
	if (nsMatch === null) return null;
	const inner = (nsMatch[1] ?? "").trim();
	if (inner.length === 0) return [];
	const values: Array<{ key: string; expr: string }> = [];
	for (const part of splitTopLevel(inner, ",")) {
		const entry = part.trim();
		if (entry.length === 0) continue;
		const eq = findTopLevelEquals(entry);
		if (eq === -1) return null;
		values.push({
			key: entry.slice(0, eq).trim(),
			expr: entry.slice(eq + 1).trim(),
		});
	}
	return values;
}

function rewriteNamespaceExpr(trimmed: string): string | null {
	const values = parseNamespaceCall(trimmed);
	if (values === null) return null;
	const pairs = values.map(
		({ key, expr }) => `${JSON.stringify(key)}:${aotExpr(expr)}`,
	);
	return `__namespace({${pairs.join(",")}})`;
}

/** The parts of a filter chain. `||` leaves an empty part and is not one. */
function splitFilters(expr: string): string[] {
	const parts = splitTopLevel(expr, "|");
	return parts.includes("") ? [expr] : parts;
}

/**
 * The code for logic words. They decide as `if` does, so an empty list is
 * false, and `or` and `and` give one of their values.
 */
function aotLogic(logic: Logic): string {
	if (logic.word === "not") return `!__isTruthy(${aotExpr(logic.inner)})`;
	return logic.parts
		.map((part) => aotExpr(part))
		.reduce((left, right) =>
			logic.word === "or"
				? `(__isTruthy(__last=(${left}))?__last:(${right}))`
				: `(__isTruthy(__last=(${left}))?(${right}):__last)`,
		);
}

/** The end of a bracket group, or the end of the text if it stays open. */
function groupEnd(expr: string, open: number): number {
	const depth: NestDepth = { paren: 0, bracket: 0, brace: 0 };
	let i = open;
	while (i < expr.length) {
		const ch = expr.charCodeAt(i);
		if (openingQuote(ch) !== null || ch === 96) {
			i = skipQuotedSpan(expr, i);
			continue;
		}
		updateNestDepth(ch, depth);
		if (depth.paren + depth.bracket + depth.brace === 0) return i;
		i++;
	}
	return expr.length;
}

/** `,`, `:` or the `?` of a condition; not `?.` or `??`. */
function isSeparator(expr: string, i: number): boolean {
	const ch = expr.charCodeAt(i);
	if (ch === 44 || ch === 58) return true;
	if (ch !== 63) return false;
	const next = expr.charCodeAt(i + 1);
	return next !== 46 && next !== 63 && expr.charCodeAt(i - 1) !== 63;
}

function isOpenBracket(ch: number): boolean {
	return ch === 40 || ch === 91 || ch === 123;
}

/** Translate each part between separators on its own. */
function aotExpr(expr: string): string {
	const out: string[] = [];
	let last = 0;
	let i = 0;
	const add = (end: number): void => {
		const part = expr.slice(last, end);
		out.push(part.trim() === "" ? part : aotExpr(part));
	};
	while (i < expr.length) {
		const ch = expr.charCodeAt(i);
		if (openingQuote(ch) !== null || ch === 96) {
			i = skipQuotedSpan(expr, i);
		} else if (isOpenBracket(ch)) {
			i = groupEnd(expr, i) + 1;
		} else {
			if (isSeparator(expr, i)) {
				add(i);
				out.push(expr.charAt(i));
				last = i + 1;
			}
			i++;
		}
	}
	if (last === 0) return aotSingle(expr.trim());
	add(expr.length);
	return out.join("");
}

/** Translate what stands in the brackets of an expression. */
function aotGroups(expr: string): string {
	let out = "";
	let last = 0;
	let i = 0;
	while (i < expr.length) {
		const ch = expr.charCodeAt(i);
		if (openingQuote(ch) !== null || ch === 96) {
			i = skipQuotedSpan(expr, i);
		} else if (isOpenBracket(ch)) {
			const end = groupEnd(expr, i);
			out += toJsExpr(expr.slice(last, i + 1));
			out += aotExpr(expr.slice(i + 1, end));
			last = end;
			i = end + 1;
		} else {
			i++;
		}
	}
	return out + toJsExpr(expr.slice(last));
}

/** An expression without a separator outside of its brackets. */
function aotSingle(trimmed: string): string {
	if (trimmed.startsWith("namespace")) {
		const rewritten = rewriteNamespaceExpr(trimmed);
		if (rewritten !== null) return rewritten;
	}

	const logic = parseLogic(trimmed);
	if (logic !== null) return aotLogic(logic);

	if (trimmed.includes(" is ")) {
		const isMatch = trimmed.match(AOT_EXPR_MATCH_REGEX);
		if (isMatch !== null) {
			const leftJs = aotExpr(isMatch[1] ?? "");
			const neg = (isMatch[2] ?? "").trim().startsWith("not");
			const testName = (isMatch[3] ?? "").trim();
			const argExpr = (isMatch[4] ?? "").trim();
			const argParts = argExpr.length > 0 ? splitTopLevel(argExpr, ",") : [];
			const argsJs = argParts.map((a) => aotExpr(a)).join(",");
			const call = `__applyTest(${JSON.stringify(testName)},${leftJs},[${argsJs}])`;
			return neg ? `!${call}` : call;
		}
	}

	if (trimmed.includes("|")) {
		const pipeParts = splitFilters(trimmed);
		if (pipeParts.length > 1) {
			let code = aotExpr(pipeParts[0] ?? "");
			for (let fi = 1; fi < pipeParts.length; fi++) {
				const call = parseCall(pipeParts[fi] ?? "");
				const argsJs = call.args.map((a) => aotExpr(a)).join(",");
				code = `__applyFilter(${JSON.stringify(call.name)},${code},[${argsJs}])`;
			}
			return code;
		}
	}

	return aotGroups(trimmed);
}

function compileToAot(ast: Node[]): CompiledJinjaRenderer | null {
	const compiled = compileJinjaAstToAot(ast, {
		isTruthy,
		toArray,
		applyFilter,
		applyTest,
		compileExprToJs: aotExpr,
	});
	if (compiled === null) {
		log.warn("Failed to build Jinja AOT renderer; falling back to interpreter");
		return null;
	}
	return (ctx, held = asWritten) => compiled(ctx, held);
}

function compileValid(template: string): CompiledTemplate {
	const { tokens, refusals, whole } = separateLiveTokens(lexTemplate(template));
	const parser = new Parser(tokens);
	const ast = parser.parse();
	refusals.push(...parser.refusals);

	const aotRender = compileToAot(ast);
	if (aotRender !== null) {
		return { ast, render: Object.assign(aotRender, { refusals, whole }) };
	}

	const compiledExprCache = new Map<string, CompiledExpr>();
	const getExpr = (expr: string): CompiledExpr => {
		const cached = compiledExprCache.get(expr);
		if (cached !== undefined) return cached;
		const globalCached = globalCompiledExprCache.get(expr);
		if (globalCached !== undefined) {
			compiledExprCache.set(expr, globalCached);
			return globalCached;
		}
		const compiled = compileExpr(expr);
		compiledExprCache.set(expr, compiled);
		evictOldestIfNeeded(globalCompiledExprCache, COMPILED_EXPR_CACHE_CAP);
		globalCompiledExprCache.set(expr, compiled);
		return compiled;
	};
	const render: CompiledJinjaRenderer = (ctx, held = asWritten) => {
		const scope = Object.create(null) as ExprScope;
		scope["namespace"] = createNamespace;
		for (const [k, v] of Object.entries(ctx)) scope[k] = v;
		return renderNodes(ast, scope, getExpr, {
			signal: "none",
			call: {},
			held,
		});
	};
	return { ast, render: Object.assign(render, { refusals, whole }) };
}

/** An error of the author fails the run, also of a template compiled before. */
function compileTemplate(template: string): CompiledTemplate {
	try {
		return compileValid(template);
	} catch (error) {
		if (!(error instanceof JinjaTemplateError)) throw error;
		const render = (): string => {
			throw error;
		};
		return { ast: [], render };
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

/** Stands for an include tag while the text around it is checked. */
const INCLUDE_MARK = "\u001einclude\u001e";

/**
 * An include tag inside a shell or sqlite placeholder would insert a file into it. An
 * included file must not leave one open either.
 */
function refuseIncludeInLiveText(
	config: ShotputConfig,
	template: string,
	included: boolean,
): void {
	if (!hasRun(config)) return;
	const marked = template.replace(INCLUDE_TAG_RE, INCLUDE_MARK);
	const tokens = joinTextTokens(lexTemplate(marked));
	for (const [index, token] of tokens.entries()) {
		if (token.type !== "text") continue;
		const parts = token.value.split(INCLUDE_MARK);
		const endsFile = included && index === tokens.length - 1;
		for (const part of endsFile ? parts : parts.slice(0, -1)) {
			refuseFirst(config, scanTemplate(part, "file").refusals);
		}
	}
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

export async function resolveTemplateIncludes(
	template: string,
	templateDir: string,
	depth = 0,
	config?: ShotputConfig,
): Promise<string> {
	const activeConfig =
		config ?? createConfig({ allowedBasePaths: [templateDir] });
	refuseIncludeInLiveText(activeConfig, template, depth > 0);

	if (depth >= MAX_INCLUDE_DEPTH || !template.includes("include")) {
		return template;
	}

	const matches: Array<{ index: number; length: number; path: string }> = [];
	const re = new RegExp(INCLUDE_TAG_RE.source, "g");
	for (;;) {
		const match = re.exec(template);
		if (match === null) break;
		const includePath = match[1];
		if (includePath === undefined || includePath.length === 0) continue;
		matches.push({
			index: match.index,
			length: match[0].length,
			path: includePath,
		});
	}

	if (matches.length === 0) return template;

	let result = template;
	for (let i = matches.length - 1; i >= 0; i--) {
		const current = matches[i];
		if (current === undefined) continue;
		const filePath = await validateRealPath(
			activeConfig,
			current.path,
			templateDir,
		);
		const included = await Bun.file(filePath).text();
		const resolved = await resolveTemplateIncludes(
			included,
			dirname(filePath),
			depth + 1,
			activeConfig,
		);
		result =
			result.slice(0, current.index) +
			resolved +
			result.slice(current.index + current.length);
	}

	return result;
}

export function getCompiledJinjaRenderer(
	template: string,
): CompiledJinjaRenderer {
	const cached = compiledTemplateCache.get(template);
	if (cached !== undefined) return cached.render;
	const compiled = compileTemplate(template);
	evictOldestIfNeeded(compiledTemplateCache, COMPILED_CACHE_CAP);
	compiledTemplateCache.set(template, compiled);
	return compiled.render;
}

export async function renderJinjaTemplate(
	template: string,
	config: ShotputConfig,
	precompiled?: CompiledJinjaRenderer,
): Promise<string> {
	if (precompiled !== undefined) {
		return renderJinja(precompiled, config);
	}
	const resolvedTemplate = await resolveTemplateIncludes(
		template,
		config.templateDir,
		0,
		config,
	);
	return renderJinja(getCompiledJinjaRenderer(resolvedTemplate), config);
}
