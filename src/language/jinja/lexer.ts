import {
	type Follower,
	type Refusal,
	crossingRefusal,
	refuseCut,
	scanTemplate,
} from "../../heldText";
import { hasNestedPlaceholder, scanPlaceholders } from "../../placeholders";
import { isBlockCall } from "./blockCalls";
import type { ModuleSource } from "./imports";

const ENDRAW_TAG_RE = /\{%(-?)\s*endraw\s*(-?)%\}/g;

/** One use of a file: a file that is included twice counts twice. */
export interface TemplateUnit {
	/** Relative to the template folder; the template itself is `template` */
	name: string;
	included: boolean;
}

export interface Place {
	unit: TemplateUnit;
	line: number;
}

/** A template that must not run, with the reason for its author. */
export class JinjaTemplateError extends Error {
	constructor(message: string, at?: Place) {
		super(
			at === undefined ? message : `${at.unit.name}:${at.line}: ${message}`,
		);
		this.name = "JinjaTemplateError";
	}
}

export type TemplateToken =
	| { type: "text"; value: string }
	| { type: "live"; value: string }
	/** `line` is where the text of the tag begins. */
	| { type: "output"; expr: string; at: Place; line: number }
	| {
			type: "statement";
			tag: string;
			payload: string;
			at: Place;
			line: number;
			/** The file of an `import` or `from` tag */
			module?: ModuleSource;
	  }
	/** Around the tokens of an included file */
	| { type: "file"; edge: "start" | "end" };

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

/** The line of each position; the positions have to go up. */
function lineCounter(template: string): (position: number) => number {
	let line = 1;
	let next = template.indexOf("\n");
	return (position) => {
		while (next !== -1 && next < position) {
			line++;
			next = template.indexOf("\n", next + 1);
		}
		return line;
	};
}

/** A placeholder outside of a raw block; no expression begins like this. */
const PLACEHOLDER_START = /\s*(?:[a-zA-Z_]\w*:|[./~$@])/y;

/** A kind such as `shell:`, or a path */
export const isPlaceholder = (text: string): boolean =>
	/^\s*(?:[a-zA-Z_]\w*:|(?:\.{0,2}|~)\/)/.test(text);

const TAG_PART = /'(?:[^'\\]|\\[^])*'|"(?:[^"\\]|\\[^])*"|[[{(]|[\]})]|%\}/g;

/**
 * Where a tag ends. The end does not count inside quotes and brackets. When
 * they stay open, the first end counts, and reading the tag gives the error.
 */
function findTagEnd(template: string, start: number, close: string): number {
	const first = template.indexOf(close, start);
	if (first === -1) return -1;
	PLACEHOLDER_START.lastIndex = start;
	if (PLACEHOLDER_START.test(template)) return first;
	let depth = 0;
	TAG_PART.lastIndex = start;
	for (;;) {
		const match = TAG_PART.exec(template);
		if (match === null) return first;
		const [part] = match;
		const isEnd = template.startsWith(close, match.index);
		if (isEnd && depth === 0) return match.index;
		if ("[{(".includes(part)) depth++;
		else if ("]})".includes(part)) depth--;
		if (depth < 0) return first;
	}
}

export function lexTemplate(
	template: string,
	unit: TemplateUnit = { name: "template", included: false },
): TemplateToken[] {
	const tokens: TemplateToken[] = [];
	const lineAt = lineCounter(template);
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
		const end =
			next === 35
				? template.indexOf(closeDelim, braceIdx + 2)
				: findTagEnd(template, braceIdx + 2, closeDelim);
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
			const line = lineAt(braceIdx);
			tokens.push({
				type: "output",
				expr: template.slice(innerStart, innerEnd).trim(),
				at: { unit, line },
				line: lineAt(skipLeadingSpace(template, innerStart)),
			});
			cursor = trimRight ? skipLeadingSpace(template, afterClose) : afterClose;
			textStart = cursor;
		} else {
			const stmtInner = template.slice(innerStart, innerEnd).trim();
			const { tag, payload } = parseTagAndPayload(stmtInner);
			const line = lineAt(braceIdx);
			const payloadStart =
				skipLeadingSpace(template, innerStart) +
				stmtInner.length -
				payload.length;
			if (tag === "raw") {
				cursor = lexRawBlock(template, afterClose, trimRight, tokens);
				textStart = cursor;
			} else {
				tokens.push({
					type: "statement",
					tag,
					payload,
					at: { unit, line },
					line: lineAt(payloadStart),
				});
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

/** Where text of another block or file follows or comes before. */
function isBorder(token: TemplateToken): boolean {
	if (token.type === "output") return isBlockCall(token.expr);
	return token.type === "statement" && BORDER_TAGS.has(token.tag);
}

const BORDER_TAGS = new Set(["block", "endblock", "extends"]);

function openPlaceholder(text: string): string | undefined {
	const { openStart } = scanPlaceholders(text);
	return openStart === -1 ? undefined : text.slice(openStart);
}

/**
 * Find the placeholders that go over the border of a block or a file. A value
 * counts as a letter. An included file can stand inside a placeholder of the
 * text around it, but not leave one open.
 */
function findCrossings(tokens: TemplateToken[]): Refusal[] {
	const refusals: Refusal[] = [];
	const outer: string[] = [];
	let parts: string[] = [];
	const check = (): void => {
		const open = openPlaceholder(parts.join(""));
		if (open !== undefined) refusals.push(crossingRefusal(open));
		parts = [];
	};
	for (const token of tokens) {
		if (token.type === "text" || token.type === "live") {
			parts.push(token.value);
		} else if (token.type === "file" && token.edge === "start") {
			outer.push(parts.join(""));
			parts = [];
		} else if (token.type === "file") {
			check();
			parts = [outer.pop() ?? "", "x"];
		} else if (isBorder(token)) {
			check();
		} else if (token.type === "output") {
			parts.push("x");
		}
	}
	return refusals;
}

/**
 * Find the shell and sqlite placeholders that exist only when the text of an
 * included file is joined to the text around it. They cannot run.
 */
function findCutPlaceholders(tokens: TemplateToken[]): Refusal[] {
	const refusals: Refusal[] = [];
	let text = "";
	let edges: number[] = [];
	const check = (): void => {
		if (edges.length > 0) refusals.push(...refuseCut(text, edges));
		text = "";
		edges = [];
	};
	for (const token of tokens) {
		if (token.type === "text") text += token.value;
		else if (token.type === "file") edges.push(text.length);
		else if (isBorder(token)) check();
		else if (token.type === "output") text += "x";
	}
	check();
	return refusals;
}

/** What is inserted between a text and the token after it. */
function followerOf(token: TemplateToken | undefined): Follower {
	if (token === undefined) return undefined;
	return token.type === "file" && token.edge === "start" ? "file" : "value";
}

/**
 * Split the text tokens at the shell and sqlite placeholders of the template.
 * Only text counts: what an expression or a tag puts between two texts is not
 * part of the template, so such a placeholder cannot reach across it.
 */
export function separateLiveTokens(lexed: TemplateToken[]): {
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
		const scan = scanTemplate(token.value, followerOf(tokens[i + 1]));
		refusals.push(...scan.refusals);
		whole ||=
			scanPlaceholders(token.value).openStart !== -1 ||
			hasNestedPlaceholder(token.value);
		for (const { kind, value } of scan.pieces) {
			out.push({ type: kind, value });
		}
	}
	refusals.push(...findCrossings(tokens), ...findCutPlaceholders(tokens));
	return { tokens: out, refusals, whole };
}
