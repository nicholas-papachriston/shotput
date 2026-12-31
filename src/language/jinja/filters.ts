/** The filters of Jinja2 */
import {
	type Dict,
	JinjaValueError,
	argCount,
	argText,
	asNumber,
	checkDepth,
	checkSize,
	isDict,
	textOf,
	typeName,
} from "./checks";
import { checkDigits, fixed, formatList, formatPercent } from "./format";
import { applyTest } from "./tests";
import {
	capitalize,
	center,
	joinParts,
	replaceText,
	strip,
} from "./textMethods";
import {
	isEqual,
	isTruthy,
	itemsOf,
	math,
	order,
	readKey,
	readPath,
} from "./values";

// --- Lists ------------------------------------------------------------------

type KeyOf = (item: unknown) => unknown;

const ignoreCase = (value: unknown): unknown =>
	typeof value === "string" ? value.toLowerCase() : value;

/** What an item is compared by. Without `attribute` it is the item itself. */
function keyOf(attribute: unknown, caseSensitive?: unknown): KeyOf {
	const read: KeyOf =
		attribute == null ? (item) => item : (item) => readPath(item, attribute);
	return isTruthy(caseSensitive) ? read : (item) => ignoreCase(read(item));
}

function sortBy(items: unknown[], key: KeyOf, reverse: unknown): unknown[] {
	const sign = isTruthy(reverse) ? -1 : 1;
	return items
		.map((item) => ({ item, key: key(item) }))
		.sort((a, b) => sign * order(a.key, b.key))
		.map(({ item }) => item);
}

/** `attribute='a,b'` sorts by `a`, and by `b` where `a` is the same. */
function sort(
	value: unknown,
	reverse: unknown,
	caseSensitive: unknown,
	attribute: unknown,
): unknown[] {
	const names =
		typeof attribute === "string" ? attribute.split(",") : [attribute];
	const keys = names.map((name) => keyOf(name, caseSensitive));
	const [first] = keys;
	const key: KeyOf =
		first !== undefined && keys.length === 1
			? first
			: (item) => keys.map((each) => each(item));
	return sortBy(itemsOf(value), key, reverse);
}

/** The first of the smallest items, or with -1 of the largest */
function smallest(
	value: unknown,
	sign: number,
	caseSensitive: unknown,
	attribute: unknown,
): unknown {
	const key = keyOf(attribute, caseSensitive);
	const [first, ...rest] = itemsOf(value);
	let best = first;
	for (const item of rest) {
		if (sign * order(key(item), key(best)) < 0) best = item;
	}
	return best;
}

function unique(
	value: unknown,
	caseSensitive: unknown,
	attribute: unknown,
): unknown[] {
	const key = keyOf(attribute, caseSensitive);
	const seen = new Set<unknown>();
	return itemsOf(value).filter((item) => {
		const found = key(item);
		if (typeof found === "object" && found !== null) {
			throw new JinjaValueError(`"unique" cannot compare ${typeName(found)}`);
		}
		// As in Python, true is the same as 1.
		const same = asNumber(found) ?? found;
		if (seen.has(same)) return false;
		seen.add(same);
		return true;
	});
}

/** Each group is a pair, and it has the names `grouper` and `list` too. */
function groupby(
	value: unknown,
	attribute: unknown,
	fallback: unknown,
	caseSensitive: unknown,
): unknown[] {
	const read: KeyOf = (item) => readPath(item, attribute) ?? fallback;
	const key: KeyOf = isTruthy(caseSensitive)
		? read
		: (item) => ignoreCase(read(item));
	const groups: unknown[][] = [];
	for (const item of sortBy(itemsOf(value), key, false)) {
		const last = groups.at(-1);
		if (last !== undefined && isEqual(key(last[0]), key(item))) last.push(item);
		else groups.push([item]);
	}
	return groups.map((list) => {
		const grouper = read(list[0]);
		return Object.assign([grouper, list], { grouper, list });
	});
}

const positive = (name: string, count: unknown): number => {
	const size = argCount(count);
	if (size > 0) return size;
	throw new JinjaValueError(`"${name}" needs a number above 0`);
};

function batch(value: unknown, count: unknown, fill: unknown): unknown[][] {
	const items = itemsOf(value);
	const size = positive("batch", count);
	const out: unknown[][] = [];
	for (let i = 0; i < items.length; i += size) {
		out.push(items.slice(i, i + size));
	}
	const last = out.at(-1);
	if (fill != null && last !== undefined) {
		checkSize(size);
		while (last.length < size) last.push(fill);
	}
	return out;
}

/** So many columns; the first ones take what is left over. */
function columns(value: unknown, count: unknown, fill: unknown): unknown[][] {
	const items = itemsOf(value);
	const size = positive("slice", count);
	checkSize(size);
	const each = Math.floor(items.length / size);
	const longer = items.length % size;
	let from = 0;
	return Array.from({ length: size }, (_, i) => {
		const column = items.slice(from, from + each + Number(i < longer));
		from += column.length;
		if (fill != null && i >= longer) column.push(fill);
		return column;
	});
}

const entriesOf = (name: string, value: unknown): Array<[unknown, unknown]> => {
	if (value instanceof Map) return [...value];
	if (isDict(value)) return Object.entries(value);
	throw new JinjaValueError(`"${name}" needs a dict, not ${typeName(value)}`);
};

function dictsort(
	value: unknown,
	caseSensitive: unknown,
	by: unknown = "key",
	reverse: unknown = false,
): unknown[] {
	if (by !== "key" && by !== "value") {
		throw new JinjaValueError('"dictsort" sorts by "key" or "value"');
	}
	const key = keyOf(by === "key" ? 0 : 1, caseSensitive);
	return sortBy(entriesOf("dictsort", value), key, reverse);
}

/** `map('upper')` uses a filter on each item, `map(attribute='a')` reads it. */
function map(value: unknown, args: unknown[], names: Dict): unknown[] {
	const items = itemsOf(value);
	const [name, ...rest] = args;
	if (args.length > 0) {
		return items.map((item) => applyFilter(argText(name), item, rest, names));
	}
	const { attribute, default: fallback, ...others } = names;
	if (attribute == null || Object.keys(others).length > 0) {
		throw new JinjaValueError('"map" needs the name of a filter or attribute');
	}
	return items.map((item) => readPath(item, attribute) ?? fallback);
}

/** `select`, `reject`, and with `attribute` the same for a key of the items */
function choose(
	value: unknown,
	test: unknown[],
	keep: boolean,
	attribute?: unknown,
): unknown[] {
	const key: KeyOf =
		attribute === undefined
			? (item) => item
			: (item) => readPath(item, attribute);
	const [name, ...args] = test;
	return itemsOf(value).filter((item) => {
		const passes =
			test.length === 0
				? isTruthy(key(item))
				: applyTest(argText(name), key(item), args);
		return passes === keep;
	});
}

function chooseByKey(
	value: unknown,
	args: unknown[],
	keep: boolean,
): unknown[] {
	const [attribute, ...test] = args;
	if (attribute === undefined) {
		throw new JinjaValueError("The name of an attribute is missing");
	}
	return choose(value, test, keep, attribute);
}

function sum(value: unknown, attribute: unknown, start: unknown = 0): unknown {
	let total = start;
	for (const item of itemsOf(value)) {
		total = math(
			"+",
			total,
			attribute == null ? item : readPath(item, attribute),
		);
	}
	return total;
}

function reverse(value: unknown): unknown {
	const items = itemsOf(value).toReversed();
	return typeof value === "string" ? items.join("") : items;
}

// --- Numbers ----------------------------------------------------------------

const numberFor = (name: string, value: unknown): number => {
	const number = asNumber(value);
	if (number !== undefined) return number;
	throw new JinjaValueError(`"${name}" needs a number, not ${typeName(value)}`);
};

function round(value: unknown, precision: unknown, method: unknown): number {
	const number = numberFor("round", value);
	const digits = checkDigits(argCount(precision));
	if (!Number.isFinite(number)) return number;
	if (method === "ceil" || method === "floor") {
		const factor = 10 ** digits;
		const scaled = number * factor;
		if (Number.isFinite(scaled)) return Math[method](scaled) / factor;
		throw new JinjaValueError("This number is too large to round");
	}
	if (method !== "common") {
		throw new JinjaValueError('"round" knows "common", "ceil" and "floor"');
	}
	const sign = number < 0 ? -1 : 1;
	if (digits >= 0) return sign * Number(fixed(Math.abs(number), digits));
	const factor = 10 ** -digits;
	return sign * Number(fixed(Math.abs(number) / factor, 0)) * factor;
}

/** One way to read each digit: two would be slow on a long text of digits. */
const FLOAT =
	/^[+-]?(?:\d+(?:_\d+)*(?:\.(?:\d+(?:_\d+)*)?)?|\.\d+(?:_\d+)*)(?:[eE][+-]?\d+)?$/;
const WORDS: Record<string, number> = {
	inf: Number.POSITIVE_INFINITY,
	infinity: Number.POSITIVE_INFINITY,
	nan: Number.NaN,
};

function readFloat(text: string): number | undefined {
	const trimmed = text.trim();
	if (FLOAT.test(trimmed)) return Number(trimmed.replaceAll("_", ""));
	const [, sign, word = ""] = /^([+-]?)(\w+)$/.exec(trimmed) ?? [];
	const value = WORDS[word.toLowerCase()];
	return value !== undefined && sign === "-" ? -value : value;
}

const PREFIXES: Record<number, RegExp> = { 16: /^0x/i, 8: /^0o/i, 2: /^0b/i };

function readWhole(text: string, base: number): number | undefined {
	const [, sign, written = ""] = /^\s*([+-]?)(\w+)\s*$/.exec(text) ?? [];
	const prefix = PREFIXES[base];
	const digits = prefix ? written.replace(prefix, "") : written;
	if (!/^[\da-z]+(?:_[\da-z]+)*$/i.test(digits)) return undefined;
	const plain = digits.replaceAll("_", "");
	const isValid = [...plain].every(
		(digit) => Number.parseInt(digit, 36) < base,
	);
	if (!isValid) return undefined;
	const value = Number.parseInt(plain, base);
	return sign === "-" ? 0 - value : value;
}

function toInt(value: unknown, fallback: unknown, base: unknown): unknown {
	const radix = argCount(base, 10);
	if (radix < 2 || radix > 36) {
		throw new JinjaValueError('"int" needs a base from 2 to 36');
	}
	const number =
		typeof value === "string"
			? (readWhole(value, radix) ?? readFloat(value))
			: asNumber(value);
	return number !== undefined && Number.isFinite(number)
		? Math.trunc(number)
		: fallback;
}

/** As in Jinja2, `int` and `float` have no answer for a missing value. */
function present(name: string, value: unknown): unknown {
	if (value !== undefined) return value;
	throw new JinjaValueError(`"${name}" does not work with a missing value`);
}

const toFloat = (value: unknown, fallback: unknown): unknown =>
	(typeof value === "string" ? readFloat(value) : asNumber(value)) ?? fallback;

// --- Text -------------------------------------------------------------------

const ENTITIES: Record<string, string> = {
	"&": "&amp;",
	"<": "&lt;",
	">": "&gt;",
	'"': "&#34;",
	"'": "&#39;",
};

const escape = (value: unknown): string =>
	textOf(value).replace(/[&<>"']/g, (char) => ENTITIES[char] ?? char);

/** A word begins after a space, a bracket or a hyphen, not after `'`. */
const title = (value: unknown): string =>
	textOf(value)
		.split(/([-\s({[<]+)/)
		.map((part) => capitalize(part))
		.join("");

function indent(
	value: unknown,
	width: unknown,
	first: unknown,
	blank: unknown,
): string {
	const space = typeof width === "string" ? width : " ".repeat(widthOf(width));
	const lines = textOf(value).split(/\r\n|\r|\n/);
	checkSize(lines.length * space.length);
	return lines
		.map((line, i) => {
			const skip = i === 0 ? !isTruthy(first) : !line && !isTruthy(blank);
			return skip ? line : space + line;
		})
		.join("\n");
}

function widthOf(value: unknown): number {
	const width = Math.max(0, argCount(value));
	checkSize(width);
	return width;
}

function truncate(
	value: unknown,
	length: unknown,
	killwords: unknown,
	end: unknown,
	leeway: unknown,
): string {
	const text = [...textOf(value)];
	const size = argCount(length);
	const tail = argText(end);
	const room = size - [...tail].length;
	const more = argCount(leeway);
	if (room < 0 || more < 0) {
		throw new JinjaValueError(
			'"truncate" needs a length for its end, and no leeway below 0',
		);
	}
	if (text.length <= size + more) return text.join("");
	const cut = text.slice(0, room).join("");
	const space = cut.lastIndexOf(" ");
	return isTruthy(killwords) || space === -1
		? cut + tail
		: cut.slice(0, space) + tail;
}

// --- JSON -------------------------------------------------------------------

/** What could end a script or an attribute, and all that is not ASCII */
const jsonText = (text: string): string =>
	JSON.stringify(text).replace(
		/[<>&'\u007f-\uffff]/g,
		(char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`,
	);

interface JsonStyle {
	/** Undefined for one line */
	indent: string | undefined;
	/** How much there is up to now */
	parts: number;
}

function jsonRow(
	[open, close]: [string, string],
	items: string[],
	style: JsonStyle,
	depth: number,
): string {
	if (items.length === 0) return open + close;
	const { indent: space } = style;
	if (space === undefined) return open + items.join(", ") + close;
	style.parts += items.length * space.length * (depth + 1);
	checkSize(style.parts);
	const line = `\n${space.repeat(depth)}`;
	return `${open}${line}${space}${items.join(`,${line}${space}`)}${line}${close}`;
}

function jsonOf(value: unknown, style: JsonStyle, depth = 0): string {
	checkDepth(depth);
	checkSize(++style.parts);
	const inner = (item: unknown): string => jsonOf(item, style, depth + 1);
	if (value === null || typeof value === "boolean") return String(value);
	if (typeof value === "string") return jsonText(value);
	if (typeof value === "bigint" || typeof value === "number") {
		return String(value);
	}
	if (value instanceof Date) {
		const text = value.toJSON() as string | null;
		return text === null ? "null" : jsonText(text);
	}
	if (Array.isArray(value) || value instanceof Set) {
		return jsonRow(["[", "]"], [...value].map(inner), style, depth);
	}
	if (value instanceof Map || isDict(value)) {
		const entries = entriesOf("tojson", value)
			.map(([key, item]): [string, unknown] => [textOf(key), item])
			.filter(([, item]) => item !== undefined)
			.sort(([a], [b]) => order(a, b))
			.map(([key, item]) => `${jsonText(key)}: ${inner(item)}`);
		return jsonRow(["{", "}"], entries, style, depth);
	}
	throw new JinjaValueError(`"tojson" cannot write ${typeName(value)}`);
}

const tojson = (value: unknown, width: unknown): string =>
	jsonOf(value, {
		indent: width == null ? undefined : " ".repeat(widthOf(width)),
		parts: 0,
	});

// --- The list ---------------------------------------------------------------

type Run = (value: unknown, ...args: unknown[]) => unknown;

interface Filter {
	/** The names of the arguments after the value, with their defaults */
	params: Array<string | [name: string, fallback: unknown]>;
	run: Run;
}

const plain = (run: (value: unknown) => unknown): Filter => ({
	params: [],
	run: (value) => run(value),
});

const defaultFilter: Filter = {
	params: [
		["default_value", ""],
		["boolean", false],
	],
	run: (value, instead, boolean) =>
		value === undefined || (isTruthy(boolean) && !isTruthy(value))
			? instead
			: value,
};
const length = plain((value) => itemsOf(value).length);
const byKey: Filter["params"] = [
	["case_sensitive", false],
	["attribute", null],
];

const FILTERS = new Map<string, Filter>(
	Object.entries({
		trim: {
			params: [["chars", null]],
			run: (value, chars) => strip(textOf(value), chars),
		},
		upper: plain((value) => textOf(value).toUpperCase()),
		lower: plain((value) => textOf(value).toLowerCase()),
		capitalize: plain((value) => capitalize(textOf(value))),
		title: plain(title),
		string: plain((value) => textOf(value)),
		safe: plain((value) => textOf(value)),
		escape: plain(escape),
		e: plain(escape),
		wordcount: plain(
			(value) => textOf(value).match(/[\p{L}\p{N}_]+/gu)?.length ?? 0,
		),
		replace: {
			params: ["old", "new", ["count", null]],
			run: (value, from, to, count) =>
				replaceText(
					textOf(value),
					textOf(from),
					textOf(to),
					count === null ? undefined : argCount(count),
				),
		},
		center: {
			params: [["width", 80]],
			run: (value, width) => center(textOf(value), argCount(width)),
		},
		indent: {
			params: [
				["width", 4],
				["first", false],
				["blank", false],
			],
			run: indent,
		},
		truncate: {
			params: [
				["length", 255],
				["killwords", false],
				["end", "..."],
				["leeway", 5],
			],
			run: truncate,
		},
		tojson: { params: [["indent", null]], run: tojson },
		default: defaultFilter,
		d: defaultFilter,
		length,
		count: length,
		first: plain((value) => itemsOf(value)[0]),
		last: plain((value) => itemsOf(value).at(-1)),
		list: plain((value) => [...itemsOf(value)]),
		reverse: plain(reverse),
		items: plain((value) =>
			value === undefined ? [] : entriesOf("items", value),
		),
		join: {
			params: [
				["d", ""],
				["attribute", null],
			],
			run: (value, separator, attribute) =>
				joinParts(
					itemsOf(value).map((item) =>
						textOf(attribute === null ? item : readPath(item, attribute)),
					),
					textOf(separator),
				),
		},
		sort: {
			params: [["reverse", false], ...byKey],
			run: sort,
		},
		unique: { params: byKey, run: unique },
		min: {
			params: byKey,
			run: (value, sensitive, attribute) =>
				smallest(value, 1, sensitive, attribute),
		},
		max: {
			params: byKey,
			run: (value, sensitive, attribute) =>
				smallest(value, -1, sensitive, attribute),
		},
		groupby: {
			params: ["attribute", ["default", null], ["case_sensitive", false]],
			run: (value, attribute, fallback, sensitive) =>
				groupby(value, attribute, fallback ?? undefined, sensitive),
		},
		dictsort: {
			params: [
				["case_sensitive", false],
				["by", "key"],
				["reverse", false],
			],
			run: dictsort,
		},
		batch: { params: ["linecount", ["fill_with", null]], run: batch },
		slice: { params: ["slices", ["fill_with", null]], run: columns },
		sum: {
			params: [
				["attribute", null],
				["start", 0],
			],
			run: sum,
		},
		abs: plain((value) => Math.abs(numberFor("abs", value))),
		round: {
			params: [
				["precision", 0],
				["method", "common"],
			],
			run: round,
		},
		int: {
			params: [
				["default", 0],
				["base", 10],
			],
			run: (value, fallback, base) =>
				toInt(present("int", value), fallback, base),
		},
		float: {
			params: [["default", 0]],
			run: (value, fallback) => toFloat(present("float", value), fallback),
		},
	} satisfies Record<string, Filter>),
);

type OpenFilter = (value: unknown, args: unknown[], names: Dict) => unknown;

/** The arguments belong to the test, and a test takes none with a name. */
const withTest =
	(run: (value: unknown, args: unknown[]) => unknown): OpenFilter =>
	(value, args, names) => {
		const [name] = Object.keys(names);
		if (name === undefined) return run(value, args);
		throw new JinjaValueError(`A test cannot take the argument "${name}"`);
	};

function format(value: unknown, args: unknown[], names: Dict): string {
	if (Object.keys(names).length === 0) {
		return formatList(textOf(value), args);
	}
	if (args.length === 0) return formatPercent(textOf(value), names, readKey);
	throw new JinjaValueError(
		'"format" takes arguments with names or without, not both',
	);
}

/** Filters that take arguments of any number */
const OPEN_FILTERS = new Map<string, OpenFilter>([
	["map", map],
	["select", withTest((value, args) => choose(value, args, true))],
	["reject", withTest((value, args) => choose(value, args, false))],
	["selectattr", withTest((value, args) => chooseByKey(value, args, true))],
	["rejectattr", withTest((value, args) => chooseByKey(value, args, false))],
	["format", format],
]);

/**
 * A missing value works as in Jinja2 here: it is an empty text, it is false, or
 * it is what a filter gives instead. For each other argument it is an error.
 */
const TAKES_MISSING = new Set([
	"default_value",
	"default",
	"boolean",
	"d",
	"old",
	"new",
	"reverse",
	"case_sensitive",
	"killwords",
	"first",
	"blank",
]);

export const filterNames = (): string[] => [
	...FILTERS.keys(),
	...OPEN_FILTERS.keys(),
];

export const hasFilter = (name: string): boolean =>
	FILTERS.has(name) || OPEN_FILTERS.has(name);

/** Bring the arguments into the order of the filter. */
function argumentsOf(
	filter: string,
	params: Filter["params"],
	args: unknown[],
	names: Dict,
): unknown[] {
	if (args.length > params.length) {
		throw new JinjaValueError(
			`"${filter}" takes at most ${params.length} arguments`,
		);
	}
	const left = new Set(Object.keys(names));
	const all = params.map((param, i) => {
		const [name, fallback] = typeof param === "string" ? [param] : param;
		const isNamed = i >= args.length && left.delete(name);
		const value = isNamed ? names[name] : args[i];
		if (isNamed || i < args.length) {
			if (value !== undefined || TAKES_MISSING.has(name)) return value;
			throw new JinjaValueError(
				`"${filter}" does not work with a missing value for "${name}"`,
			);
		}
		if (typeof param !== "string") return fallback;
		throw new JinjaValueError(`"${filter}" needs the argument "${name}"`);
	});
	for (const name of left) {
		throw new JinjaValueError(
			`"${filter}" cannot take the argument "${name}" here`,
		);
	}
	return all;
}

export function applyFilter(
	name: string,
	value: unknown,
	args: unknown[],
	names: Dict = {},
): unknown {
	const open = OPEN_FILTERS.get(name);
	if (open !== undefined) return open(value, args, names);
	const filter = FILTERS.get(name);
	if (filter === undefined) {
		throw new JinjaValueError("There is no filter with this name");
	}
	return filter.run(value, ...argumentsOf(name, filter.params, args, names));
}
