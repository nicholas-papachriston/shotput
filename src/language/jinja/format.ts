/** `'%s' % value` and `'{}'.format(value)`, by the rules of Python */
import {
	type Dict,
	JinjaValueError,
	asNumber,
	checkSize,
	isDict,
	textOf,
	typeName,
} from "./checks";

interface Style {
	type: string;
	precision?: number | undefined;
	/** `#` */
	alternate?: boolean;
	/** What stands before a number that is not negative */
	plus?: string;
	/** Between each three digits */
	group?: string;
}

/** JavaScript writes at most 100 digits. */
const MAX_DIGITS = 100;

function checkDigits(digits: number): number {
	if (digits <= MAX_DIGITS) return digits;
	throw new JinjaValueError(`A number can have at most ${MAX_DIGITS} digits`);
}

/**
 * A number of 0 or more with so many decimals. Half goes to the even digit, as
 * in Python; `toFixed` would go up.
 */
export function fixed(value: number, decimals: number): string {
	const digits = checkDigits(decimals);
	if (value >= 1e21) {
		const zeros = digits > 0 ? `.${"0".repeat(digits)}` : "";
		return BigInt(value) + zeros;
	}
	const up = value.toFixed(digits);
	const exact = value.toFixed(Math.min(MAX_DIGITS, digits + 40));
	const cut = exact.length - Math.min(MAX_DIGITS, digits + 40) + digits;
	const isHalf = /^\.?50*$/.test(exact.slice(cut));
	const down = exact.slice(0, digits === 0 ? cut - 1 : cut);
	return isHalf && /[02468]$/.test(down) ? down : up;
}

/** The exponent has a sign and at least two digits. */
const withExponent = (text: string): string =>
	text.replace(/e([+-])(\d)$/, "e$10$2");

const withoutZeros = (text: string): string =>
	text.replace(/(\.\d*?)0+(?=e|$)/, "$1").replace(/\.(?=e|$)/, "");

function general(value: number, { precision, alternate }: Style): string {
	const digits = checkDigits(precision ?? 6) || 1;
	const wide = value.toExponential(digits - 1);
	const exponent = Number(wide.split("e")[1]);
	const text =
		exponent < -4 || exponent >= digits
			? withExponent(wide)
			: fixed(value, digits - 1 - exponent);
	return alternate ? text : withoutZeros(text);
}

const BASES: Record<string, [base: number, sign: string]> = {
	x: [16, "0x"],
	o: [8, "0o"],
	b: [2, "0b"],
};

function wholeText(value: number, { type, alternate }: Style): string {
	if (!Number.isInteger(value)) {
		throw new JinjaValueError(`"${type}" needs a whole number`);
	}
	const [base, sign] = BASES[type] ?? [10, ""];
	return (alternate ? sign : "") + BigInt(value).toString(base);
}

/** The text of a number of 0 or more */
function digitsOf(value: number, style: Style): string {
	const { type, precision = 6 } = style;
	if (type === "%") return `${digitsOf(value * 100, { ...style, type: "f" })}%`;
	if (!Number.isFinite(value)) return Number.isNaN(value) ? "nan" : "inf";
	switch (type) {
		case "f":
			return fixed(value, precision);
		case "e":
			return withExponent(value.toExponential(checkDigits(precision)));
		case "g":
			return general(value, style);
		case "":
			return style.precision === undefined
				? String(value)
				: general(value, style);
		default:
			return wholeText(value, style);
	}
}

const NUMBER_TYPES = new Set(["", "d", "f", "e", "g", "x", "o", "b", "%"]);

/** The sign and the digits, apart for zeros between them */
function numberParts(value: number, style: Style): [string, string] {
	const type = style.type.toLowerCase();
	if (!NUMBER_TYPES.has(type)) {
		throw new JinjaValueError(`"${style.type}" is no way to write a number`);
	}
	const sign = value < 0 ? "-" : (style.plus ?? "");
	const digits = digitsOf(Math.abs(value), { ...style, type });
	const { group } = style;
	const grouped = group
		? digits.replace(/^\d+/, (whole) =>
				whole.replace(/\B(?=(?:\d{3})+$)/g, group),
			)
		: digits;
	return [sign, type === style.type ? grouped : grouped.toUpperCase()];
}

interface Box {
	width: number;
	align: string;
	fill: string;
}

/** `=` puts the fill between the sign and the digits. */
function boxed(
	[sign, body]: [string, string],
	{ width, align, fill }: Box,
): string {
	checkSize(width);
	const space = Math.max(0, width - [...sign, ...body].length);
	switch (align) {
		case "<":
			return sign + body + fill.repeat(space);
		case "=":
			return sign + fill.repeat(space) + body;
		case "^": {
			const left = Math.floor(space / 2);
			return fill.repeat(left) + sign + body + fill.repeat(space - left);
		}
		default:
			return fill.repeat(space) + sign + body;
	}
}

function numberFor(value: unknown, type: string): number {
	const number = asNumber(value);
	if (number !== undefined) return number;
	throw new JinjaValueError(`"${type}" needs a number, not ${typeName(value)}`);
}

const cutText = (text: string, precision: string | undefined): string =>
	precision === undefined
		? text
		: [...text].slice(0, Number(precision)).join("");

const digitsIn = (text: string | undefined): number | undefined =>
	text === undefined ? undefined : Number(text);

// --- % ----------------------------------------------------------------------

type ReadKey = (target: unknown, key: unknown) => unknown;

const PERCENT =
	/%(?:\((?<name>[^)]{0,1000})\))?(?<flags>[-+ #0]*)(?<width>\d+)?(?:\.(?<digits>\d*))?[hlL]?(?<type>[^])?/g;

function percentPart(value: unknown, part: Record<string, string>): string {
	const { flags = "", width, digits, type = "" } = part;
	const box = { width: Number(width ?? 0), align: ">", fill: " " };
	if (flags.includes("-")) box.align = "<";
	if (type === "s") return boxed(["", cutText(textOf(value), digits)], box);
	if (!/[diufFeEgGxXo]/.test(type)) {
		throw new JinjaValueError(`"%${type}" is not supported`);
	}
	if (flags.includes("0") && box.align === ">") {
		box.align = "=";
		box.fill = "0";
	}
	const number = numberFor(value, `%${type}`);
	const isWhole = "diu".includes(type);
	const style = {
		type: isWhole ? "d" : type,
		precision: digits === undefined ? undefined : Number(digits),
		alternate: flags.includes("#"),
		plus: /[+ ]/.exec(flags.includes("+") ? "+" : flags)?.[0] ?? "",
	};
	return boxed(numberParts(isWhole ? Math.trunc(number) : number, style), box);
}

/** Replace each part of a text, and stop before the text gets too large. */
function replaceParts(
	text: string,
	parts: RegExp,
	read: (all: string, groups: Record<string, string>) => string,
): string {
	let size = text.length;
	return text.replace(parts, (...match: unknown[]) => {
		const [all] = match as string[];
		const out = read(all ?? "", match.at(-1) as Record<string, string>);
		size += out.length;
		checkSize(size);
		return out;
	});
}

/** One value for each part */
export function formatList(text: string, values: unknown[]): string {
	let used = 0;
	const out = replaceParts(text, PERCENT, (_, part) => {
		if (part["type"] === "%") return "%";
		if (part["name"] !== undefined) {
			throw new JinjaValueError("This text needs values with names");
		}
		if (used < values.length) return percentPart(values[used++], part);
		throw new JinjaValueError("There are not enough values for this text");
	});
	if (used === values.length) return out;
	throw new JinjaValueError("There are too many values for this text");
}

/**
 * `text % value`. A list has the values for the parts; it is the value itself
 * where the text has one part and the list does not have one item.
 */
export function formatPercent(
	text: string,
	value: unknown,
	readKey: ReadKey,
): string {
	const parts = [...text.matchAll(PERCENT)]
		.map(({ groups }) => groups)
		.filter((groups) => groups?.["type"] !== "%");
	if (Array.isArray(value)) {
		const isOne = parts.length === 1 && value.length !== 1;
		return formatList(text, isOne ? [value] : value);
	}
	const isNamed = parts.some((groups) => groups?.["name"] !== undefined);
	const isKeyed = isDict(value) || value instanceof Map;
	if (!isKeyed || (parts.length > 0 && !isNamed)) {
		return formatList(text, [value]);
	}
	return replaceParts(text, PERCENT, (_, part) => {
		const { name, type } = part;
		if (type === "%") return "%";
		const named = name === undefined ? undefined : readKey(value, name);
		if (named !== undefined) return percentPart(named, part);
		throw new JinjaValueError(`There is no value "${name}" for this text`);
	});
}

// --- {} ---------------------------------------------------------------------

const FIELD =
	/\{\{|\}\}|\{(?<name>\w*)(?<path>(?:\.\w+|\[[^\]{}]+\])*)(?:!(?<change>\w))?(?::(?<style>[^{}]*))?\}|[{}]/g;
const STYLE =
	/^(?:(?<fill>[^])?(?<align>[<>=^]))?(?<plus>[-+ ])?(?<alternate>#)?(?<zero>0)?(?<width>\d+)?(?<group>[,_])?(?:\.(?<digits>\d+))?(?<type>[a-zA-Z%])?$/u;

type StyleParts = Partial<
	Record<
		| "fill"
		| "align"
		| "plus"
		| "alternate"
		| "zero"
		| "width"
		| "group"
		| "digits"
		| "type",
		string
	>
>;

const isNumeric = (value: unknown): value is number | bigint =>
	typeof value === "number" || typeof value === "bigint";

function formatNumber(value: number, style: StyleParts): string {
	const { zero, width, digits, type = "", group, plus } = style;
	const box = {
		width: Number(width ?? 0),
		align: style.align ?? (zero ? "=" : ">"),
		fill: style.fill ?? (zero ? "0" : " "),
	};
	const parts = numberParts(value, {
		type,
		precision: digitsIn(digits),
		alternate: style.alternate !== undefined,
		plus: plus === "-" ? "" : (plus ?? ""),
		group: group ?? "",
	});
	return boxed(parts, box);
}

export function formatValue(value: unknown, written: string): string {
	const style: StyleParts | undefined = STYLE.exec(written)?.groups;
	if (style === undefined) {
		throw new JinjaValueError("This way to write a value is not supported");
	}
	const { zero, width, digits, type = "", align = "<" } = style;
	const isText = type === "" || type === "s";
	if (isNumeric(value) || (typeof value === "boolean" && !isText)) {
		return formatNumber(Number(value), style);
	}
	if (value === undefined && written !== "") {
		throw new JinjaValueError("A missing value cannot be written this way");
	}
	if (!isText || align === "=" || style.plus !== undefined || style.group) {
		throw new JinjaValueError(`${typeName(value)} cannot be written this way`);
	}
	const fill = style.fill ?? (zero ? "0" : " ");
	const box = { width: Number(width ?? 0), align, fill };
	return boxed(["", cutText(textOf(value), digits)], box);
}

function readField(start: unknown, path: string, readKey: ReadKey): unknown {
	let value = start;
	for (const [part] of path.matchAll(/\.\w+|\[[^\]]+\]/g)) {
		const key = part.startsWith(".") ? part.slice(1) : part.slice(1, -1);
		value = readKey(value, /^\d+$/.test(key) ? Number(key) : key);
		if (value === undefined) {
			throw new JinjaValueError(`There is no "${key}" for this text`);
		}
	}
	return value;
}

export function formatBraces(
	text: string,
	values: unknown[],
	names: Dict,
	readKey: ReadKey,
): string {
	let used = 0;
	const valueOf = (name: string): unknown => {
		const at = name === "" ? used++ : Number(name);
		if (Number.isInteger(at) ? at < values.length : Object.hasOwn(names, name))
			return Number.isInteger(at) ? values[at] : readKey(names, name);
		throw new JinjaValueError(
			`There is no value "${name || at}" for this text`,
		);
	};
	return replaceParts(text, FIELD, (all, field) => {
		if (all === "{{") return "{";
		if (all === "}}") return "}";
		const { name, path = "", change = "s", style = "" } = field;
		if (name === undefined || change !== "s") {
			throw new JinjaValueError("This part in { } is not supported");
		}
		const value = readField(valueOf(name), path, readKey);
		return formatValue(field["change"] ? textOf(value) : value, style);
	});
}
