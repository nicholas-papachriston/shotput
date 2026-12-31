import {
	isIdentPart,
	isIdentStart,
	prevNonSpaceChar,
	skipStringLiteral,
} from "./scope";

/** `super()`, `super.super()` or `self.name()`, as it is written. */
export interface BlockCall {
	start: number;
	end: number;
	/** Undefined for `super` */
	name?: string;
	/** How many parents up */
	up: number;
}

const SUPER_CALL = /super(?:\s*\.\s*super)*\s*\(\s*\)/y;
const SELF_CALL = /self\s*\.\s*([a-zA-Z_][a-zA-Z0-9_]*)\s*\(\s*\)/y;

function callAt(expr: string, start: number, word: string): BlockCall | null {
	const pattern = word === "super" ? SUPER_CALL : SELF_CALL;
	pattern.lastIndex = start;
	const match = pattern.exec(expr);
	if (match === null) return null;
	const [text, name] = match;
	const end = start + text.length;
	return name === undefined
		? { start, end, up: text.split("super").length - 1 }
		: { start, end, name, up: 0 };
}

/**
 * The calls of blocks in an expression. Only the written forms count; anywhere
 * else `super` and `self` are names like others.
 */
export function findBlockCalls(expr: string): BlockCall[] {
	if (!expr.includes("super") && !expr.includes("self")) return [];
	const calls: BlockCall[] = [];
	let i = 0;
	while (i < expr.length) {
		const ch = expr.charCodeAt(i);
		if (ch === 34 || ch === 39) {
			i = skipStringLiteral(expr, i);
			continue;
		}
		if (!isIdentStart(ch)) {
			i++;
			continue;
		}
		const start = i;
		while (i < expr.length && isIdentPart(expr.charCodeAt(i))) i++;
		const word = expr.slice(start, i);
		if (word !== "super" && word !== "self") continue;
		if (prevNonSpaceChar(expr, start) === 46) continue;
		const call = callAt(expr, start, word);
		if (call === null) continue;
		calls.push(call);
		i = call.end;
	}
	return calls;
}

/** True when the expression is one such call and nothing else. */
export function isBlockCall(expr: string): boolean {
	const [call] = findBlockCalls(expr);
	return call !== undefined && call.start === 0 && call.end === expr.length;
}
