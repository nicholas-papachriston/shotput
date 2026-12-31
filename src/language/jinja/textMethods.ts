/** The methods of a text: those of Python, and beside them some of JavaScript */
import {
	JinjaValueError,
	argCount,
	argText,
	checkSize,
	isDict,
	optionalCount,
	textOf,
} from "./checks";

type TextMethods = Record<
	string,
	(text: string, ...args: unknown[]) => unknown
>;

/** One text `times` times */
export function repeatText(text: string, times: number): string {
	checkSize(text.length * times);
	return times > 0 ? text.repeat(times) : "";
}

export function replaceText(
	text: string,
	from: string,
	to: string,
	count?: number,
): string {
	const parts = from === "" ? ["", ...text, ""] : text.split(from);
	const limit = count === undefined || count < 0 ? parts.length : count;
	const swaps = Math.min(parts.length - 1, limit);
	checkSize(text.length + swaps * to.length);
	return (
		parts.slice(0, swaps + 1).join(to) +
		parts
			.slice(swaps + 1)
			.map((part) => from + part)
			.join("")
	);
}

function splitText(text: string, separator: unknown, limit: unknown): string[] {
	const max = argCount(limit, -1);
	const parts =
		separator == null
			? text.trim().split(/\s+/).filter(Boolean)
			: text.split(argText(separator));
	if (separator === "") {
		throw new JinjaValueError("The text to split at is empty");
	}
	if (max < 0 || parts.length <= max + 1) return parts;
	if (separator != null) {
		const rest = parts.slice(max).join(argText(separator));
		return [...parts.slice(0, max), rest];
	}
	let from = 0;
	for (const part of parts.slice(0, max)) {
		from = text.indexOf(part, from) + part.length;
	}
	return [...parts.slice(0, max), text.slice(from).trimStart()];
}

/** Without `chars` white space goes, else each of these characters. */
export function strip(
	text: string,
	chars?: unknown,
	side: "both" | "start" | "end" = "both",
): string {
	if (chars == null) {
		if (side === "both") return text.trim();
		return side === "start" ? text.trimStart() : text.trimEnd();
	}
	const gone = new Set(argText(chars));
	const parts = [...text];
	let from = 0;
	let to = parts.length;
	if (side !== "end") while (from < to && gone.has(parts[from] ?? "")) from++;
	if (side !== "start") while (to > from && gone.has(parts[to - 1] ?? "")) to--;
	return parts.slice(from, to).join("");
}

/** The first letter large and the others small */
export function capitalize(text: string): string {
	const [first = "", ...rest] = text;
	return first.toUpperCase() + rest.join("").toLowerCase();
}

/** Some letters have two cases, and all of those here are small (or large). */
export function hasOnlyCase(text: string, which: "lower" | "upper"): boolean {
	const lower = text.toLowerCase();
	const upper = text.toUpperCase();
	return lower !== upper && text === (which === "lower" ? lower : upper);
}

/** The space on both sides; an odd one goes where Python puts it. */
export function center(text: string, width: number, fill = " "): string {
	checkSize(width);
	const space = Math.max(0, width - [...text].length);
	const left = Math.floor(space / 2) + (space % 2 && width % 2);
	return fill.repeat(left) + text + fill.repeat(space - left);
}

function pad(
	text: string,
	width: unknown,
	fill: unknown,
	side: "start" | "end",
): string {
	const size = argCount(width);
	checkSize(size);
	const space = fillText(fill).repeat(Math.max(0, size - [...text].length));
	return side === "start" ? space + text : text + space;
}

function fillText(fill: unknown): string {
	const text = fill === undefined ? " " : argText(fill);
	if ([...text].length === 1) return text;
	throw new JinjaValueError("The text to fill with needs one character");
}

function fillZeros(text: string, width: unknown): string {
	const sign = /^[+-]/.exec(text)?.[0] ?? "";
	const size = argCount(width) - sign.length;
	return sign + pad(text.slice(sign.length), size, "0", "start");
}

/** The part of a text between two places, as in a slice */
function within(
	text: string,
	[from, to]: unknown[],
): { start: number; inside: string } {
	const all = [...text];
	const place = (at: number): number =>
		Math.min(Math.max(at < 0 ? at + all.length : at, 0), all.length);
	const start = place(optionalCount(from) ?? 0);
	const end = place(optionalCount(to) ?? all.length);
	return { start, inside: all.slice(start, end).join("") };
}

/** The place of a part in characters, or -1 */
function find(
	text: string,
	part: unknown,
	range: unknown[],
	last: boolean,
): number {
	const { start, inside } = within(text, range);
	const at = last
		? inside.lastIndexOf(argText(part))
		: inside.indexOf(argText(part));
	return at === -1 ? -1 : start + [...inside.slice(0, at)].length;
}

function indexOf(
	text: string,
	part: unknown,
	range: unknown[],
	last: boolean,
): number {
	const at = find(text, part, range, last);
	if (at === -1) throw new JinjaValueError("This part is not in the text");
	return at;
}

/** Splits from the end. */
function splitRight(
	text: string,
	separator: unknown,
	limit: unknown,
): string[] {
	const max = argCount(limit, -1);
	const parts = splitText(text, separator, undefined);
	if (max < 0 || parts.length <= max) return parts;
	const cut = parts.length - max;
	if (separator != null) {
		const rest = parts.slice(0, cut).join(argText(separator));
		return [rest, ...parts.slice(cut)];
	}
	let to = text.length;
	for (const part of parts.slice(cut).toReversed()) {
		to = text.lastIndexOf(part, to - part.length);
	}
	return [text.slice(0, to).trimEnd(), ...parts.slice(cut)];
}

function partition(text: string, separator: unknown, last: boolean): string[] {
	const part = argText(separator);
	if (part === "") throw new JinjaValueError("The text to split at is empty");
	const at = last ? text.lastIndexOf(part) : text.indexOf(part);
	if (at === -1) return last ? ["", "", text] : [text, "", ""];
	return [text.slice(0, at), part, text.slice(at + part.length)];
}

const swapCase = (text: string): string =>
	[...text]
		.map((char) =>
			char === char.toUpperCase() ? char.toLowerCase() : char.toUpperCase(),
		)
		.join("");

const splitLines = (text: string): string[] => {
	const lines = text.split(/\r\n|\r|\n/);
	return lines.at(-1) === "" ? lines.slice(0, -1) : lines;
};

/** One text or a list of them */
const anyOf = (parts: unknown, matches: (part: string) => boolean): boolean =>
	(Array.isArray(parts) ? parts : [parts]).some((part) =>
		matches(argText(part)),
	);

const PYTHON_METHODS: TextMethods = {
	upper: (s) => s.toUpperCase(),
	lower: (s) => s.toLowerCase(),
	casefold: (s) => s.toLowerCase(),
	swapcase: (s) => swapCase(s),
	capitalize: (s) => capitalize(s),
	title: (s) => s.replace(/\p{L}+/gu, (word) => capitalize(word)),
	strip: (s, chars) => strip(s, chars),
	lstrip: (s, chars) => strip(s, chars, "start"),
	rstrip: (s, chars) => strip(s, chars, "end"),
	removeprefix: (s, start) =>
		s.startsWith(argText(start)) ? s.slice(argText(start).length) : s,
	removesuffix: (s, end) =>
		s.endsWith(argText(end)) ? s.slice(0, s.length - argText(end).length) : s,
	startswith: (s, part, from, to) =>
		anyOf(part, (each) => within(s, [from, to]).inside.startsWith(each)),
	endswith: (s, part, from, to) =>
		anyOf(part, (each) => within(s, [from, to]).inside.endsWith(each)),
	replace: (s, from, to, count) =>
		replaceText(s, argText(from), argText(to), optionalCount(count)),
	split: (s, separator, limit) => splitText(s, separator, limit),
	rsplit: (s, separator, limit) => splitRight(s, separator, limit),
	splitlines: (s) => splitLines(s),
	partition: (s, separator) => partition(s, separator, false),
	rpartition: (s, separator) => partition(s, separator, true),
	join: (s, items) => joinTexts(s, items),
	count: (s, part, from, to) => count(within(s, [from, to]).inside, part),
	find: (s, part, from, to) => find(s, part, [from, to], false),
	rfind: (s, part, from, to) => find(s, part, [from, to], true),
	index: (s, part, from, to) => indexOf(s, part, [from, to], false),
	rindex: (s, part, from, to) => indexOf(s, part, [from, to], true),
	center: (s, width, fill) => center(s, argCount(width), fillText(fill)),
	ljust: (s, width, fill) => pad(s, width, fill, "end"),
	rjust: (s, width, fill) => pad(s, width, fill, "start"),
	zfill: (s, width) => fillZeros(s, width),
	isdigit: (s) => /^\p{Nd}+$/u.test(s),
	isdecimal: (s) => /^\p{Nd}+$/u.test(s),
	isnumeric: (s) => /^\p{N}+$/u.test(s),
	isalpha: (s) => /^\p{L}+$/u.test(s),
	isalnum: (s) => /^[\p{L}\p{N}]+$/u.test(s),
	isspace: (s) => /^\s+$/.test(s),
	islower: (s) => hasOnlyCase(s, "lower"),
	isupper: (s) => hasOnlyCase(s, "upper"),
};

export function joinParts(parts: string[], separator: string): string {
	const size = parts.reduce((sum, part) => sum + part.length, 0);
	checkSize(size + separator.length * Math.max(0, parts.length - 1));
	return parts.join(separator);
}

/** As in Python, each item has to be a text. */
function joinTexts(separator: string, value: unknown): string {
	const items = isDict(value)
		? Object.keys(value)
		: typeof value === "string"
			? [...value]
			: value;
	if (!Array.isArray(items)) throw new JinjaValueError("A list is needed here");
	return joinParts(items.map(argText), separator);
}

const count = (text: string, part: unknown): number =>
	part === "" ? [...text].length + 1 : text.split(argText(part)).length - 1;

/** The methods of Python take no more arguments than they have. */
const strict = (methods: TextMethods): TextMethods =>
	Object.fromEntries(
		Object.entries(methods).map(([name, method]) => [
			name,
			(text, ...args) => {
				if (args.length < method.length) return method(text, ...args);
				throw new JinjaValueError(
					`"${name}" takes at most ${method.length - 1} arguments`,
				);
			},
		]),
	);

const JS_METHODS: TextMethods = {
	toUpperCase: (s) => s.toUpperCase(),
	toLowerCase: (s) => s.toLowerCase(),
	trim: (s) => s.trim(),
	trimStart: (s) => s.trimStart(),
	trimEnd: (s) => s.trimEnd(),
	startsWith: (s, start) => s.startsWith(argText(start)),
	endsWith: (s, end) => s.endsWith(argText(end)),
	includes: (s, part) => s.includes(argText(part)),
	indexOf: (s, part) => s.indexOf(argText(part)),
	lastIndexOf: (s, part) => s.lastIndexOf(argText(part)),
	replaceAll: (s, from, to) => replaceText(s, argText(from), argText(to)),
	charAt: (s, at) => s.charAt(argCount(at)),
	at: (s, at) => s.at(argCount(at)),
	slice: (s, from, to) => s.slice(argCount(from), optionalCount(to)),
	substring: (s, from, to) => s.substring(argCount(from), optionalCount(to)),
	concat: (s, ...others) => s + others.map((other) => textOf(other)).join(""),
	repeat: (s, times) => repeatText(s, argCount(times)),
	padStart: (s, width, fill) => {
		checkSize(argCount(width));
		return s.padStart(argCount(width), fill === undefined ? " " : textOf(fill));
	},
	padEnd: (s, width, fill) => {
		checkSize(argCount(width));
		return s.padEnd(argCount(width), fill === undefined ? " " : textOf(fill));
	},
	toString: (s: string) => s,
};

export const TEXT_METHODS: TextMethods = {
	...JS_METHODS,
	...strict(PYTHON_METHODS),
};
