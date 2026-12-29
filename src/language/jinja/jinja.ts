import { dirname, join } from "node:path";
import type { ShotputConfig } from "../../config";
import { getLogger } from "../../logger";
import { validateRealPath } from "../../security";
import {
	type JinjaAstNode,
	type JinjaMacroParam,
	compileJinjaAstToAot,
} from "./codegen";
import {
	hasAsyncCompositionTags,
	resolveTemplateComposition,
} from "./composition";
import { applyJinjaFilter } from "./filters";
import { createNamespace, isBlockedProp, makeLoopContext } from "./scope";
import { applyJinjaTest } from "./tests";

export type CompiledJinjaRenderer = (ctx: Record<string, unknown>) => string;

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
		if (current == null || typeof current !== "object") return undefined;
		current = (current as Record<string, unknown>)[keys[i]];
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
	if (
		((first === 34 && last === 34) || (first === 39 && last === 39)) &&
		skipQuotedSpan(expr, 0) === expr.length
	) {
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
	and: "&&",
	or: "||",
	not: "!",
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

function applyFilter(
	name: string,
	value: unknown,
	args: unknown[],
	kwargs: Record<string, unknown> = {},
): unknown {
	return applyJinjaFilter(name, value, args, kwargs);
}

function applyTest(name: string, value: unknown, args: unknown[]): boolean {
	return applyJinjaTest(name, value, args);
}

function splitTopLevelKeyword(input: string, keyword: string): string[] {
	if (!input.includes(keyword)) return [input];
	const out: string[] = [];
	let depthParen = 0;
	let depthBracket = 0;
	let depthBrace = 0;
	let quote: "'" | '"' | null = null;
	let start = 0;
	const kLen = keyword.length;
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
		if (
			depthParen === 0 &&
			depthBracket === 0 &&
			depthBrace === 0 &&
			input.startsWith(keyword, i)
		) {
			out.push(input.slice(start, i).trim());
			start = i + kLen;
			i += kLen - 1;
		}
	}
	out.push(input.slice(start).trim());
	return out;
}

function compileLogicalExpr(expr: string): CompiledExpr | null {
	const orParts = splitTopLevelKeyword(expr, " or ");
	if (orParts.length > 1) {
		const fns = orParts.map((p) => compileExpr(p));
		return (scope) => {
			for (const fn of fns) {
				const v = fn(scope);
				if (isTruthy(v)) return v;
			}
			return false;
		};
	}
	const andParts = splitTopLevelKeyword(expr, " and ");
	if (andParts.length > 1) {
		const fns = andParts.map((p) => compileExpr(p));
		return (scope) => {
			let last: unknown = true;
			for (const fn of fns) {
				last = fn(scope);
				if (!isTruthy(last)) return last;
			}
			return last;
		};
	}
	if (expr.startsWith("not ")) {
		const inner = compileExpr(expr.slice(4));
		return (scope) => !isTruthy(inner(scope));
	}
	return null;
}

function compileJsExpr(expr: string): CompiledExpr {
	const jsExpr = toJsExpr(expr);
	let fn: ((scopeObj: ExprScope) => unknown) | undefined;
	try {
		fn = new Function("scope", `with (scope) { return (${jsExpr}); }`) as (
			scopeObj: ExprScope,
		) => unknown;
	} catch (error) {
		log.warn(
			`Failed to compile Jinja expression "${expr}": ${error instanceof Error ? error.message : String(error)}`,
		);
		return () => undefined;
	}
	return (scope) => {
		try {
			return fn(scope);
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

	const hasPipe = trimmed.includes("|");
	const hasIs = trimmed.includes(" is ");

	if (!hasPipe && !hasIs) {
		const simple = compileSimpleExpr(trimmed);
		if (simple !== null) return simple;
		const logical = compileLogicalExpr(trimmed);
		if (logical !== null) return logical;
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
		const pipeParts = splitTopLevel(trimmed, "|");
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

	const logical = compileLogicalExpr(trimmed);
	if (logical !== null) return logical;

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

class Parser {
	private readonly tokens: TemplateToken[];
	private index = 0;
	private lastStopTag: string | undefined;
	private lastStopPayload: string | undefined;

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
				this.index++;
				return { kind: "break" };
			case "continue":
				this.index++;
				return { kind: "continue" };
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
			if (token.type === "text") {
				nodes.push({ kind: "text", value: token.value });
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
		const ifSplit = splitTopLevelKeyword(rawIterable, "if");
		const iterableExpr = (ifSplit[0] ?? "").trim();
		const filterExpr =
			ifSplit.length > 1 ? ifSplit.slice(1).join(" if ").trim() : undefined;
		const body = this.parseNodes(STOP_ELSE | STOP_ENDFOR);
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
		const body = this.parseNodes(STOP_ENDSET);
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
		const body = this.parseNodes(STOP_ENDMACRO);
		return {
			kind: "macro",
			name: sig.name,
			params: sig.params,
			body,
		};
	}

	private parseFilter(payload: string): Node {
		this.index++;
		const body = this.parseNodes(STOP_ENDFILTER);
		return {
			kind: "filter",
			filters: parseFilterChain(payload),
			body,
		};
	}

	private parseCall(payload: string): Node {
		this.index++;
		const { callerParams, calleeExpr } = parseCallHeader(payload);
		const body = this.parseNodes(STOP_ENDCALL);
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

interface RenderControl {
	signal: "none" | "break" | "continue";
	caller?: (...args: unknown[]) => string;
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
		const loopCtrl: RenderControl = { signal: "none", caller: ctrl.caller };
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
	const prevCaller = ctrl.caller;
	ctrl.caller = (...args: unknown[]) => {
		const child = Object.create(scope) as ExprScope;
		for (const [idx, paramName] of node.callerParams.entries()) {
			child[paramName] = args[idx];
		}
		return renderNodes(node.body, child, getExpr, {
			signal: "none",
			caller: prevCaller,
		});
	};
	try {
		const val = getExpr(node.calleeExpr)(scope);
		return val == null ? "" : String(val);
	} finally {
		ctrl.caller = prevCaller;
	}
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

function renderSingleNode(
	node: Node,
	scope: ExprScope,
	getExpr: (expr: string) => CompiledExpr,
	ctrl: RenderControl,
): string {
	switch (node.kind) {
		case "text":
			return node.value;
		case "output": {
			const val = getExpr(node.expr)(scope);
			return val == null ? "" : String(val);
		}
		case "set":
			scope[node.name] = getExpr(node.expr)(scope);
			return "";
		case "setAttr": {
			if (!isBlockedProp(node.prop)) {
				const target = getExpr(node.target)(scope);
				if (target != null && typeof target === "object") {
					(target as Record<string, unknown>)[node.prop] = getExpr(node.expr)(
						scope,
					);
				}
			}
			return "";
		}
		case "setBlock": {
			const rendered = renderNodes(node.body, Object.create(scope), getExpr, {
				signal: "none",
				caller: ctrl.caller,
			});
			scope[node.name] = applyNodeFilters(
				rendered,
				node.filters,
				scope,
				getExpr,
			);
			return "";
		}
		case "filter": {
			const rendered = renderNodes(node.body, Object.create(scope), getExpr, {
				signal: "none",
				caller: ctrl.caller,
			});
			const val = applyNodeFilters(rendered, node.filters, scope, getExpr);
			return val == null ? "" : String(val);
		}
		case "with": {
			const child = Object.create(scope) as ExprScope;
			for (const assignment of node.assignments) {
				child[assignment.name] = getExpr(assignment.expr)(child);
			}
			return renderNodes(node.body, child, getExpr, ctrl);
		}
		case "macro":
			scope[node.name] = (...args: unknown[]) => {
				const child = Object.create(scope) as ExprScope;
				child["caller"] = ctrl.caller;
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
					caller: ctrl.caller,
				});
			};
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
	ctrl: RenderControl = { signal: "none" },
): string {
	let out = "";
	for (const node of nodes) {
		if (ctrl.signal !== "none") break;
		out += renderSingleNode(node, scope, getExpr, ctrl);
	}
	return out;
}

const AOT_EXPR_MATCH_REGEX =
	/^(.*?)\s+is\s+(not\s+)?([a-zA-Z_][a-zA-Z0-9_]*)(?:\((.*)\)|\s+(.+))?$/;
const NAMESPACE_CALL_RE = /^namespace\s*\(([\s\S]*)\)$/;
const PY_METHOD_RE =
	/^([\s\S]+)\.(items|keys|values|get|startswith|endswith|strip|lstrip|rstrip|lower|upper|replace|split)\(([^()]*)\)$/;
const PY_SLICE_RE = /^([a-zA-Z_$][a-zA-Z0-9_$.]*)\[([^\]\[]*:[^\]\[]*)\]$/;

function rewriteNamespaceExpr(trimmed: string): string | null {
	const nsMatch = trimmed.match(NAMESPACE_CALL_RE);
	if (nsMatch === null) return null;
	const inner = (nsMatch[1] ?? "").trim();
	if (inner.length === 0) return "__namespace()";
	const entries = splitTopLevel(inner, ",")
		.map((part) => part.trim())
		.filter(Boolean);
	const pairs: string[] = [];
	for (const entry of entries) {
		const eq = findTopLevelEquals(entry);
		if (eq === -1) return null;
		const key = entry.slice(0, eq).trim();
		const val = aotExpr(entry.slice(eq + 1).trim());
		pairs.push(`${JSON.stringify(key)}:${val}`);
	}
	return `__namespace({${pairs.join(",")}})`;
}

function rewriteTernaryExpr(trimmed: string): string | null {
	const ifParts = splitTopLevelKeyword(trimmed, "if");
	if (ifParts.length !== 2) return null;
	const elseParts = splitTopLevelKeyword(ifParts[1] ?? "", "else");
	if (elseParts.length !== 2) return null;
	const thenJs = aotExpr(ifParts[0] ?? "");
	const condJs = aotExpr(elseParts[0] ?? "");
	const elseJs = aotExpr(elseParts[1] ?? "");
	return `(__isTruthy(${condJs})?(${thenJs}):(${elseJs}))`;
}

function rewriteInExpr(trimmed: string): string | null {
	const notInParts = splitTopLevelKeyword(trimmed, "not in");
	if (notInParts.length === 2) {
		return `(!__in(${aotExpr(notInParts[0] ?? "")},${aotExpr(notInParts[1] ?? "")}))`;
	}
	const inParts = splitTopLevelKeyword(trimmed, "in");
	if (inParts.length === 2) {
		return `(__in(${aotExpr(inParts[0] ?? "")},${aotExpr(inParts[1] ?? "")}))`;
	}
	return null;
}

function rewriteSliceExpr(trimmed: string): string | null {
	const m = trimmed.match(PY_SLICE_RE);
	if (m === null) return null;
	const targetJs = aotExpr(m[1] ?? "");
	const sliceParts = (m[2] ?? "").split(":");
	const start = sliceParts[0]?.trim() ? aotExpr(sliceParts[0]) : "null";
	const end = sliceParts[1]?.trim() ? aotExpr(sliceParts[1]) : "null";
	const step = sliceParts[2]?.trim() ? aotExpr(sliceParts[2]) : "null";
	return `__slice(${targetJs},${start},${end},${step})`;
}

function rewritePyMethodExpr(trimmed: string): string | null {
	const m = trimmed.match(PY_METHOD_RE);
	if (m === null) return null;
	const objJs = aotExpr(m[1] ?? "");
	const method = m[2] ?? "";
	const rawArgs = (m[3] ?? "").trim();
	const argsJs =
		rawArgs.length > 0
			? splitTopLevel(rawArgs, ",")
					.map((a) => aotExpr(a))
					.join(",")
			: "";
	return `__callMethod(${objJs},${JSON.stringify(method)},[${argsJs}])`;
}

function emitFilterCallJs(rawFilter: string, inputCode: string): string {
	const trimmed = rawFilter.trim();
	const headMatch = trimmed.match(
		/^([a-zA-Z_][a-zA-Z0-9_]*)(?:\(([\s\S]*?)\))?([\s\S]*)$/,
	);
	if (headMatch === null) {
		return inputCode;
	}
	const name = headMatch[1] ?? "";
	const argStr = (headMatch[2] ?? "").trim();
	const trailing = (headMatch[3] ?? "").trim();
	const rawArgs =
		argStr.length === 0
			? []
			: argStr.includes(",")
				? splitTopLevel(argStr, ",")
				: [argStr];
	const posArgs: string[] = [];
	const kwPairs: string[] = [];
	for (const rawArg of rawArgs) {
		const eq = findTopLevelEquals(rawArg);
		if (eq !== -1) {
			const k = rawArg.slice(0, eq).trim();
			const v = aotExpr(rawArg.slice(eq + 1).trim());
			kwPairs.push(`${JSON.stringify(k)}:${v}`);
		} else {
			posArgs.push(aotExpr(rawArg));
		}
	}
	const kwargsJs = kwPairs.length > 0 ? `,{${kwPairs.join(",")}}` : "";
	const callJs = `__applyFilter(${JSON.stringify(name)},${inputCode},[${posArgs.join(",")}]${kwargsJs})`;
	return trailing.length > 0 ? `(${callJs} ${toJsExpr(trailing)})` : callJs;
}

function isWrappedInOuterParens(expr: string): boolean {
	if (expr.length < 2 || !expr.startsWith("(") || !expr.endsWith(")")) {
		return false;
	}
	let depth = 0;
	let i = 0;
	while (i < expr.length) {
		const ch = expr.charCodeAt(i);
		if (ch === 34 || ch === 39 || ch === 96) {
			i = skipQuotedSpan(expr, i);
			continue;
		}
		if (ch === 40) depth++;
		else if (ch === 41) {
			depth--;
			if (depth === 0 && i < expr.length - 1) return false;
		}
		i++;
	}
	return depth === 0;
}

function rewriteBinaryOrPipeExpr(trimmed: string): string | null {
	if (trimmed.includes(" or ")) {
		const orParts = splitTopLevelKeyword(trimmed, "or");
		if (orParts.length > 1) {
			return `(${orParts.map((p) => aotExpr(p)).join("||")})`;
		}
	}
	if (trimmed.includes(" and ")) {
		const andParts = splitTopLevelKeyword(trimmed, "and");
		if (andParts.length > 1) {
			return `(${andParts.map((p) => aotExpr(p)).join("&&")})`;
		}
	}
	// Jinja2 `~` (string concatenation) has LOWER precedence than `|` (filter),
	// so `name | upper ~ '!'` parses as `(name | upper) ~ '!'`.
	if (trimmed.includes("~")) {
		const concatParts = splitTopLevel(trimmed, "~");
		if (concatParts.length > 1) {
			return `(${concatParts.map((p) => `(""+((${aotExpr(p)})??""))`).join("+")})`;
		}
	}
	if (trimmed.includes("|")) {
		const pipeParts = splitTopLevel(trimmed, "|");
		if (pipeParts.length > 1) {
			let code = aotExpr(pipeParts[0] ?? "");
			for (let fi = 1; fi < pipeParts.length; fi++) {
				code = emitFilterCallJs(pipeParts[fi] ?? "", code);
			}
			return code;
		}
	}
	return null;
}

function rewriteIsTestExpr(trimmed: string): string | null {
	const isMatch = trimmed.match(AOT_EXPR_MATCH_REGEX);
	if (isMatch === null) return null;
	const leftJs = aotExpr(isMatch[1] ?? "");
	const neg = (isMatch[2] ?? "").trim().startsWith("not");
	const testName = (isMatch[3] ?? "").trim();
	const parenArgExpr = (isMatch[4] ?? "").trim();
	const spaceArgExpr = (isMatch[5] ?? "").trim();
	const argParts =
		parenArgExpr.length > 0
			? splitTopLevel(parenArgExpr, ",")
			: spaceArgExpr.length > 0
				? [spaceArgExpr]
				: [];
	const argsJs = argParts.map((a) => aotExpr(a)).join(",");
	const call = `__applyTest(${JSON.stringify(testName)},${leftJs},[${argsJs}])`;
	return neg ? `!${call}` : call;
}

function aotExpr(expr: string): string {
	const trimmed = expr.trim();
	if (isPathExpr(trimmed)) return trimmed;

	if (isWrappedInOuterParens(trimmed)) {
		return `(${aotExpr(trimmed.slice(1, -1))})`;
	}

	if (trimmed.includes(" if ") && trimmed.includes(" else ")) {
		const ternary = rewriteTernaryExpr(trimmed);
		if (ternary !== null) return ternary;
	}

	const binaryOrPipe = rewriteBinaryOrPipeExpr(trimmed);
	if (binaryOrPipe !== null) return binaryOrPipe;

	if (trimmed.includes(" in ")) {
		const inJs = rewriteInExpr(trimmed);
		if (inJs !== null) return inJs;
	}

	if (trimmed.includes(" is ")) {
		const isJs = rewriteIsTestExpr(trimmed);
		if (isJs !== null) return isJs;
	}

	if (trimmed.startsWith("namespace")) {
		const rewritten = rewriteNamespaceExpr(trimmed);
		if (rewritten !== null) return rewritten;
	}

	if (trimmed.includes(":") && trimmed.includes("[")) {
		const sliced = rewriteSliceExpr(trimmed);
		if (sliced !== null) return sliced;
	}

	if (trimmed.includes(".") && trimmed.endsWith(")")) {
		const methodJs = rewritePyMethodExpr(trimmed);
		if (methodJs !== null) return methodJs;
	}

	return toJsExpr(trimmed);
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
	}
	return compiled;
}

function compileTemplate(template: string): CompiledTemplate {
	const tokens = lexTemplate(template);
	const ast = new Parser(tokens).parse();

	const aotRender = compileToAot(ast);
	if (aotRender !== null) {
		return { ast, render: aotRender };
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
	const render: CompiledJinjaRenderer = (ctx) => {
		const scope = Object.create(null) as ExprScope;
		scope["namespace"] = createNamespace;
		for (const [k, v] of Object.entries(ctx)) scope[k] = v;
		return renderNodes(ast, scope, getExpr);
	};
	return { ast, render };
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

export async function resolveTemplateIncludes(
	template: string,
	templateDir: string,
	depth = 0,
	config?: ShotputConfig,
): Promise<string> {
	if (depth >= MAX_INCLUDE_DEPTH) {
		return template;
	}

	let result = await resolveTemplateComposition(
		template,
		templateDir,
		depth,
		config,
	);
	if (!result.includes("include")) {
		return result;
	}

	const matches: Array<{ index: number; length: number; path: string }> = [];
	const re = new RegExp(INCLUDE_TAG_RE.source, "g");
	for (;;) {
		const match = re.exec(result);
		if (match === null) break;
		const includePath = match[1];
		if (includePath === undefined || includePath.length === 0) continue;
		matches.push({
			index: match.index,
			length: match[0].length,
			path: includePath,
		});
	}

	if (matches.length === 0) return result;

	for (let i = matches.length - 1; i >= 0; i--) {
		const current = matches[i];
		if (current === undefined) continue;
		const filePath =
			config !== undefined
				? await validateRealPath(config, current.path, templateDir)
				: join(templateDir, current.path);
		const included = await Bun.file(filePath).text();
		const resolved = await resolveTemplateIncludes(
			included,
			dirname(filePath),
			depth + 1,
			config,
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
	if (hasAsyncCompositionTags(template)) {
		throw new Error(
			"Synchronous Jinja2 template compilation does not support extends/import; use shotput().template(...).run() instead",
		);
	}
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
	const ctx = buildJinjaContext(config);
	if (precompiled !== undefined) {
		return precompiled(ctx);
	}
	const resolvedTemplate = await resolveTemplateIncludes(
		template,
		config.templateDir,
		0,
		config,
	);
	return getCompiledJinjaRenderer(resolvedTemplate)(ctx);
}
