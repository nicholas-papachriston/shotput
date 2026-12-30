import { type Refusal, scanTemplate } from "../../heldText";
import { hasNestedPlaceholder, scanPlaceholders } from "../../placeholders";

const ENDRAW_TAG_RE = /\{%(-?)\s*endraw\s*(-?)%\}/g;

export type TemplateToken =
	| { type: "text"; value: string }
	| { type: "live"; value: string }
	| { type: "output"; expr: string }
	| { type: "statement"; tag: string; payload: string };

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

export function lexTemplate(template: string): TemplateToken[] {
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

/** Raw blocks and comments leave neighbouring text tokens: make each run one. */
export function joinTextTokens(tokens: TemplateToken[]): TemplateToken[] {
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
