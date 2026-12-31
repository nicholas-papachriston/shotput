/**
 * What the operators of an expression do with values, by the rules of Jinja2.
 * `readKey` is the only place that reads a key of a value.
 */
import type { CompareOp, MathOp } from "./expression";

/** A mistake in the template. The caller adds the file and the line. */
export class JinjaValueError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "JinjaValueError";
	}
}

type Dict = Record<string, unknown>;
type Method = (...args: unknown[]) => unknown;
type Methods<T> = Record<string, (value: T, ...args: unknown[]) => unknown>;

/** Of a text or list that one operation makes */
const MAX_SIZE = 1_000_000;
const MAX_RANGE = 100_000;
/** Lists in lists. A list that holds itself has no end. */
const MAX_VALUE_DEPTH = 100;

const BLOCKED_KEYS = new Set(["__proto__", "constructor", "prototype"]);

/** These keys are missing in every value. */
export function isBlockedKey(key: string): boolean {
	return BLOCKED_KEYS.has(key);
}

/** For messages. They never show the value, which can be a secret. */
function typeName(value: unknown): string {
	if (value === undefined) return "a missing value";
	if (value === null) return "none";
	if (Array.isArray(value)) return "a list";
	switch (typeof value) {
		case "string":
			return "a text";
		case "number":
		case "bigint":
			return "a number";
		case "boolean":
			return "true or false";
		case "function":
			return "a function";
		default:
			return "a dict";
	}
}

function checkSize(size: number): void {
	if (size > MAX_SIZE) {
		throw new JinjaValueError(
			`A text or list can have at most ${MAX_SIZE} parts here`,
		);
	}
}

function checkDepth(depth: number): void {
	if (depth > MAX_VALUE_DEPTH) {
		throw new JinjaValueError(
			`A value can have at most ${MAX_VALUE_DEPTH} levels`,
		);
	}
}

function isDict(value: unknown): value is Dict {
	return (
		typeof value === "object" &&
		value !== null &&
		!Array.isArray(value) &&
		!(value instanceof Date) &&
		!(value instanceof Map) &&
		!(value instanceof Set)
	);
}

/** True and false count as 1 and 0. */
function asNumber(value: unknown): number | undefined {
	if (typeof value === "number") return value;
	if (typeof value === "boolean" || typeof value === "bigint") {
		return Number(value);
	}
	return undefined;
}

// --- Text -------------------------------------------------------------------

/** The text that a value prints. */
export function textOf(value: unknown, depth = 0): string {
	if (value == null) return "";
	if (typeof value === "string") return value;
	if (typeof value === "function") {
		throw new JinjaValueError(
			"A macro or function has no text. Call it with ()",
		);
	}
	checkDepth(depth);
	if (Array.isArray(value)) {
		return value.map((item) => textOf(item, depth + 1)).join(",");
	}
	if (isDict(value) && !(Symbol.toPrimitive in value)) {
		const prototype: unknown = Object.getPrototypeOf(value);
		// A key of the data can have the name `toString`.
		if (prototype === null || prototype === Object.prototype) {
			return "[object Object]";
		}
	}
	return String(value);
}

const argText = (value: unknown): string => {
	if (typeof value === "string") return value;
	throw new JinjaValueError(`A text is needed here, not ${typeName(value)}`);
};

const argCount = (value: unknown, fallback = 0): number => {
	if (value === undefined) return fallback;
	const count = asNumber(value);
	if (count !== undefined && Number.isInteger(count)) return count;
	throw new JinjaValueError(
		`A whole number is needed here, not ${typeName(value)}`,
	);
};

const optionalCount = (value: unknown): number | undefined =>
	value == null ? undefined : argCount(value);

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
	let rest = text.trimStart();
	for (let i = 0; i < max; i++) rest = rest.replace(/^\S+\s+/, "");
	return [...parts.slice(0, max), rest];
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

const TEXT_METHODS: Methods<string> = {
	upper: (s) => s.toUpperCase(),
	lower: (s) => s.toLowerCase(),
	strip: (s, chars) => strip(s, chars),
	lstrip: (s, chars) => strip(s, chars, "start"),
	rstrip: (s, chars) => strip(s, chars, "end"),
	startswith: (s, start) => s.startsWith(argText(start)),
	endswith: (s, end) => s.endsWith(argText(end)),
	replace: (s, from, to, count) =>
		replaceText(s, argText(from), argText(to), optionalCount(count)),
	split: (s, separator, limit) => splitText(s, separator, limit),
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

const NUMBER_METHODS: Methods<number> = {
	toFixed: (n, digits) => n.toFixed(argCount(digits)),
	toPrecision: (n, digits) => n.toPrecision(optionalCount(digits)),
	toLocaleString: (n: number, locale?: unknown) =>
		n.toLocaleString(locale === undefined ? undefined : argText(locale)),
	toString: (n: number, base?: unknown) => n.toString(optionalCount(base)),
};

const LIST_METHODS: Methods<unknown[]> = {
	append: (list, item) => {
		list.push(item);
		return null;
	},
	push: (list, ...items) => list.push(...items),
	pop: (list, at) => list.splice(argCount(at, -1), 1)[0],
	includes: (list, item) => contains(item, list),
	indexOf: (list, item) => list.findIndex((other) => isEqual(other, item)),
	join: (list, separator) =>
		list
			.map((item) => textOf(item))
			.join(separator === undefined ? "," : argText(separator)),
	slice: (list, from, to) => list.slice(argCount(from), optionalCount(to)),
	concat: (list, ...others) => list.concat(...others),
	at: (list, at) => list.at(argCount(at)),
};

const DICT_METHODS: Methods<Dict> = {
	items: (dict) => Object.entries(dict),
	keys: (dict) => Object.keys(dict),
	values: (dict) => Object.values(dict),
	get: (dict, key, fallback = null) => {
		const value = ownKey(dict, key);
		return value === undefined ? fallback : value;
	},
};

const MAP_METHODS: Methods<Map<unknown, unknown>> = {
	items: (map) => [...map],
	entries: (map) => [...map],
	keys: (map) => [...map.keys()],
	values: (map) => [...map.values()],
	get: (map, key, fallback) => (map.has(key) ? map.get(key) : fallback),
	has: (map, key) => map.has(key),
};

const SET_METHODS: Methods<Set<unknown>> = {
	has: (set, item) => set.has(item),
	values: (set) => [...set],
};

const DATE_METHODS: Methods<Date> = {
	toISOString: (date) => date.toISOString(),
	toJSON: (date) => date.toJSON(),
	toString: (date: Date) => date.toString(),
	toDateString: (date) => date.toDateString(),
	toLocaleString: (date: Date) => date.toLocaleString(),
	toLocaleDateString: (date) => date.toLocaleDateString(),
	toLocaleTimeString: (date) => date.toLocaleTimeString(),
	getTime: (date) => date.getTime(),
	getFullYear: (date) => date.getFullYear(),
	getMonth: (date) => date.getMonth(),
	getDate: (date) => date.getDate(),
	getDay: (date) => date.getDay(),
	getHours: (date) => date.getHours(),
	getMinutes: (date) => date.getMinutes(),
	getSeconds: (date) => date.getSeconds(),
};

/** These methods take a value as it is, also a missing one. */
const TAKES_MISSING = new Set([
	"append",
	"push",
	"includes",
	"indexOf",
	"concat",
	"get",
	"has",
]);

/** The errors of JavaScript for a number or date can show an argument. */
function run<T>(
	method: (value: T, ...args: unknown[]) => unknown,
	value: T,
	key: string,
	args: unknown[],
): unknown {
	if (args.includes(undefined) && !TAKES_MISSING.has(key)) {
		throw new JinjaValueError(`"${key}" does not work with a missing value`);
	}
	if (typeof value !== "number" && !(value instanceof Date)) {
		return method(value, ...args);
	}
	try {
		return method(value, ...args);
	} catch (error) {
		if (error instanceof JinjaValueError) throw error;
		throw new JinjaValueError(
			`"${key}" does not work with this value or these arguments`,
		);
	}
}

function bind<T>(
	methods: Methods<T>,
	value: T,
	key: string,
): Method | undefined {
	const method = Object.hasOwn(methods, key) ? methods[key] : undefined;
	return method && ((...args) => run(method, value, key, args));
}

function methodOf(target: unknown, key: string): Method | undefined {
	if (typeof target === "string") return bind(TEXT_METHODS, target, key);
	if (typeof target === "number") return bind(NUMBER_METHODS, target, key);
	if (Array.isArray(target)) return bind(LIST_METHODS, target, key);
	if (target instanceof Map) return bind(MAP_METHODS, target, key);
	if (target instanceof Set) return bind(SET_METHODS, target, key);
	if (target instanceof Date) return bind(DATE_METHODS, target, key);
	return isDict(target) ? bind(DICT_METHODS, target, key) : undefined;
}

// --- Keys -------------------------------------------------------------------

function ownKey(target: object, key: unknown): unknown {
	if (typeof key !== "string") {
		const isKey = typeof key === "number" || typeof key === "boolean";
		return isKey ? ownKey(target, String(key)) : undefined;
	}
	if (isBlockedKey(key) || !Object.hasOwn(target, key)) return undefined;
	return (target as Dict)[key];
}

function placeIn(target: string | unknown[], key: number): unknown {
	const items =
		typeof target === "string" && /[\ud800-\udfff]/.test(target)
			? [...target]
			: target;
	return Number.isInteger(key) ? items.at(key) : undefined;
}

function sizeOf(target: unknown, key: string): number | undefined {
	if (key === "length" && typeof target === "string") return target.length;
	const hasSize = target instanceof Map || target instanceof Set;
	return key === "size" && hasSize ? target.size : undefined;
}

/**
 * `target.key` and `target[key]`. An object shows only its own keys, a function
 * shows none, and the methods are those of the lists above. A key that is not
 * there gives undefined.
 */
export function readKey(target: unknown, key: unknown): unknown {
	if (target == null || typeof target === "function") return undefined;
	const isRow = typeof target === "string" || Array.isArray(target);
	if (isRow && typeof key === "number") return placeIn(target, key);
	const own = typeof target === "object" ? ownKey(target, key) : undefined;
	if (own !== undefined || typeof key !== "string") return own;
	return sizeOf(target, key) ?? methodOf(target, key);
}

/** `path` as in `map(attribute="a.b")`; a number in it is a place. */
export function readPath(target: unknown, path: unknown): unknown {
	if (typeof path !== "string") return readKey(target, path);
	let value = target;
	for (const part of path.split(".")) {
		value = readKey(value, /^\d+$/.test(part) ? Number(part) : part);
	}
	return value;
}

/** `ns.key = value`. A blocked key is refused before the run. */
export function writeKey(target: unknown, key: string, value: unknown): void {
	if (!isDict(target)) {
		throw new JinjaValueError(`"${key}" cannot be set on ${typeName(target)}`);
	}
	target[key] = value;
}

export function slice(
	target: unknown,
	from: unknown,
	to: unknown,
	step: unknown,
): unknown {
	if (target === undefined) return undefined;
	if (typeof target !== "string" && !Array.isArray(target)) {
		throw new JinjaValueError(`${typeName(target)} has no part from : to`);
	}
	const items: unknown[] = typeof target === "string" ? [...target] : target;
	const by = argCount(step ?? undefined, 1);
	if (by === 0) throw new JinjaValueError("A step cannot be 0");
	const low = by > 0 ? 0 : -1;
	const high = by > 0 ? items.length : items.length - 1;
	const place = (value: unknown, fallback: number): number => {
		if (value == null) return fallback;
		const at = argCount(value);
		return Math.min(Math.max(at < 0 ? at + items.length : at, low), high);
	};
	const end = place(to, by > 0 ? high : low);
	const out: unknown[] = [];
	for (
		let i = place(from, by > 0 ? low : high);
		by > 0 ? i < end : i > end;
		i += by
	) {
		out.push(items[i]);
	}
	return typeof target === "string" ? out.join("") : out;
}

// --- Truth and order --------------------------------------------------------

export function isTruthy(value: unknown): boolean {
	if (typeof value !== "object" || value === null) return Boolean(value);
	if (Array.isArray(value)) return value.length > 0;
	if (value instanceof Map || value instanceof Set) return value.size > 0;
	if (isDict(value)) {
		const prototype: unknown = Object.getPrototypeOf(value);
		const isPlain = prototype === null || prototype === Object.prototype;
		return !isPlain || Object.keys(value).length > 0;
	}
	return Boolean(value);
}

export function isEqual(left: unknown, right: unknown, depth = 0): boolean {
	if (left === right) return true;
	const a = asNumber(left);
	if (a !== undefined) return a === asNumber(right);
	checkDepth(depth);
	if (Array.isArray(left)) {
		return (
			Array.isArray(right) &&
			left.length === right.length &&
			left.every((item, i) => isEqual(item, right[i], depth + 1))
		);
	}
	if (left instanceof Date) {
		return right instanceof Date && left.getTime() === right.getTime();
	}
	if (!isDict(left) || !isDict(right)) return false;
	const keys = Object.keys(left);
	return (
		keys.length === Object.keys(right).length &&
		keys.every(
			(key) =>
				Object.hasOwn(right, key) && isEqual(left[key], right[key], depth + 1),
		)
	);
}

/** Below 0 when `left` comes first. NaN when no order holds. */
/** A number that is none (NaN) is neither before nor after another one. */
function orderNumbers(a: number, b: number): number {
	if (a === b) return 0;
	if (a < b) return -1;
	return a > b ? 1 : Number.NaN;
}

export function order(left: unknown, right: unknown, depth = 0): number {
	if (typeof left === "number" && typeof right === "number") {
		return orderNumbers(left, right);
	}
	const a = left instanceof Date ? left.getTime() : asNumber(left);
	const b = right instanceof Date ? right.getTime() : asNumber(right);
	const sameKind = left instanceof Date === right instanceof Date;
	if (a !== undefined && b !== undefined && sameKind) return orderNumbers(a, b);
	if (typeof left === "string" && typeof right === "string") {
		return left < right ? -1 : +(left > right);
	}
	if (Array.isArray(left) && Array.isArray(right)) {
		checkDepth(depth);
		for (const [i, item] of left.entries()) {
			if (i >= right.length) return 1;
			if (!isEqual(item, right[i])) return order(item, right[i], depth + 1);
		}
		return left.length - right.length;
	}
	throw new JinjaValueError(
		`${typeName(left)} and ${typeName(right)} have no order`,
	);
}

export function contains(item: unknown, container: unknown): boolean {
	if (container === undefined) return false;
	if (typeof container === "string") return container.includes(argText(item));
	if (Array.isArray(container)) {
		return container.some((other) => isEqual(other, item));
	}
	if (container instanceof Map || container instanceof Set) {
		return container.has(item);
	}
	if (isDict(container)) return ownKey(container, item) !== undefined;
	throw new JinjaValueError(`Nothing can be in ${typeName(container)}`);
}

export function compare(op: CompareOp, left: unknown, right: unknown): boolean {
	switch (op) {
		case "==":
			return isEqual(left, right);
		case "!=":
			return !isEqual(left, right);
		case "<":
			return order(left, right) < 0;
		case "<=":
			return order(left, right) <= 0;
		case ">":
			return order(left, right) > 0;
		case ">=":
			return order(left, right) >= 0;
		case "in":
			return contains(left, right);
		case "not in":
			return !contains(left, right);
	}
}

/** `a < b < c`. A value behind a comparison that fails is not read. */
export function compareRow(
	first: unknown,
	rest: Array<[op: CompareOp, value: () => unknown]>,
): boolean {
	let left = first;
	for (const [op, read] of rest) {
		const right = read();
		if (!compare(op, left, right)) return false;
		left = right;
	}
	return true;
}

// --- Numbers ----------------------------------------------------------------

function repeat(value: unknown, times: number): unknown {
	if (typeof value === "string") return repeatText(value, times);
	if (!Array.isArray(value)) return undefined;
	if (value.length === 0) return [];
	checkSize(value.length * times);
	const out: unknown[] = [];
	for (let i = 0; i < times; i++) {
		for (const item of value) out.push(item);
	}
	return out;
}

/** What the operators do with a text or a list; undefined for no such case */
function joinOrRepeat(op: MathOp, left: unknown, right: unknown): unknown {
	if (op === "+") {
		if (typeof left === "string" && typeof right === "string") {
			return left + right;
		}
		return Array.isArray(left) && Array.isArray(right)
			? [...left, ...right]
			: undefined;
	}
	if (op !== "*") return undefined;
	const times = asNumber(right);
	if (times !== undefined) return repeat(left, argCount(times));
	const before = asNumber(left);
	return before === undefined ? undefined : repeat(right, argCount(before));
}

/** Rounds down, and the rest has the sign of the right side, as in Python. */
function calculate(op: MathOp, a: number, b: number): number {
	if (b === 0 && (op === "/" || op === "//" || op === "%")) {
		throw new JinjaValueError("A number cannot be divided by zero");
	}
	switch (op) {
		case "+":
			return a + b;
		case "-":
			return a - b;
		case "*":
			return a * b;
		case "/":
			return a / b;
		case "//":
			return Math.floor(a / b);
		case "%": {
			const rest = a % b;
			return rest !== 0 && rest < 0 !== b < 0 ? rest + b : rest;
		}
		case "**":
			return a ** b;
	}
}

const named = (value: unknown, name: string | undefined): string =>
	name === undefined ? typeName(value) : `${typeName(value)} (${name})`;

/** The names are those in the template, for the message. */
export function math(
	op: MathOp,
	left: unknown,
	right: unknown,
	leftName?: string,
	rightName?: string,
): unknown {
	const a = asNumber(left);
	const b = asNumber(right);
	if (a !== undefined && b !== undefined) return calculate(op, a, b);
	const joined = joinOrRepeat(op, left, right);
	if (joined !== undefined) return joined;
	const hint = op === "+" ? ". Use ~ to join values as text" : "";
	throw new JinjaValueError(
		`"${op}" does not work with ${named(left, leftName)} and ${named(right, rightName)}${hint}`,
	);
}

export function signed(op: "+" | "-", value: unknown, name?: string): number {
	const number = asNumber(value);
	if (number === undefined) {
		throw new JinjaValueError(
			`"${op}" does not work with ${named(value, name)}`,
		);
	}
	return op === "-" ? 0 - number : number;
}

export function concat(parts: unknown[]): string {
	return parts.map((part) => textOf(part)).join("");
}

// --- Lists, dicts and calls -------------------------------------------------

/** The items for a loop or a filter. Nothing has no items. */
export function itemsOf(value: unknown): unknown[] {
	if (Array.isArray(value)) return value;
	if (value == null) return [];
	if (typeof value === "string") return [...value];
	if (value instanceof Map) return [...value.keys()];
	if (typeof value === "object" && Symbol.iterator in value) {
		const out: unknown[] = [];
		for (const item of value as Iterable<unknown>) {
			checkSize(out.length + 1);
			out.push(item);
		}
		return out;
	}
	if (isDict(value)) return Object.keys(value);
	throw new JinjaValueError(`${typeName(value)} has no items`);
}

export function makeDict(entries: Array<[unknown, unknown]>): Dict {
	const dict: Dict = {};
	for (const [key, value] of entries) {
		if (typeof key === "object" || typeof key === "function") {
			throw new JinjaValueError(`${typeName(key)} cannot be a key`);
		}
		const name = String(key);
		if (!isBlockedKey(name)) dict[name] = value;
	}
	return dict;
}

/** The parameters of a macro, in order */
const macroParams = new WeakMap<Method, string[]>();
/** Functions whose last argument takes the values with names */
const takesNames = new WeakSet<Method>();

export function makeMacro(params: string[], run: Method): Method {
	macroParams.set(run, params);
	return run;
}

function placeNamed(params: string[], args: unknown[], names: Dict): unknown[] {
	const out = [...args];
	for (const [name, value] of Object.entries(names)) {
		const at = params.indexOf(name);
		if (at === -1) {
			throw new JinjaValueError(`This macro has no argument "${name}"`);
		}
		if (at < args.length) {
			throw new JinjaValueError(`The argument "${name}" stands twice`);
		}
		out[at] = value;
	}
	return out;
}

/** `name` is the text of the callee in the template, for the message. */
export function call(
	callee: unknown,
	self: unknown,
	args: unknown[],
	names: Dict | undefined,
	name?: string,
): unknown {
	if (typeof callee !== "function") {
		throw new JinjaValueError(`${named(callee, name)} cannot be called`);
	}
	const fn = callee as Method;
	const params = macroParams.get(fn);
	if (params !== undefined && args.length > params.length) {
		throw new JinjaValueError(
			`This macro takes at most ${params.length} arguments`,
		);
	}
	if (takesNames.has(fn)) return fn(...args, names ?? {});
	if (names === undefined) return Reflect.apply(fn, self, args);
	if (params === undefined) {
		throw new JinjaValueError("This function takes no arguments with a name");
	}
	return fn(...placeNamed(params, args, names));
}

/** `target.key(...)`. A key that is no function does not hide a method. */
export function callKey(
	target: unknown,
	key: unknown,
	args: unknown[],
	names: Dict | undefined,
	name?: string,
): unknown {
	const own = readKey(target, key);
	const isHidden = typeof own !== "function" && typeof key === "string";
	const callee = isHidden ? (methodOf(target, key) ?? own) : own;
	return call(callee, target, args, names, name);
}

function range(...args: unknown[]): number[] {
	if (args.includes(undefined)) {
		throw new JinjaValueError('"range" does not work with a missing value');
	}
	const [first, second, step] = args.map((arg) => argCount(arg));
	if (first === undefined) {
		throw new JinjaValueError('"range" needs a number');
	}
	const [from, to] = second === undefined ? [0, first] : [first, second];
	const by = step ?? 1;
	if (by === 0) throw new JinjaValueError("A step cannot be 0");
	const size = Math.max(0, Math.ceil((to - from) / by));
	if (size > MAX_RANGE) {
		throw new JinjaValueError(`"range" gives at most ${MAX_RANGE} numbers`);
	}
	return Array.from({ length: size }, (_, i) => from + i * by);
}

/** The last argument holds the values with names. */
function dict(...args: unknown[]): Dict {
	const names = args.pop();
	const [first] = args;
	const pairs = Array.isArray(first)
		? first.map((pair): [unknown, unknown] => [
				readKey(pair, 0),
				readKey(pair, 1),
			])
		: isDict(first)
			? Object.entries(first)
			: [];
	return makeDict([...pairs, ...Object.entries(names ?? {})]);
}

function cycler(...items: unknown[]): Dict {
	if (items.length === 0) throw new JinjaValueError('"cycler" needs a value');
	const state: Dict = { current: items[0] };
	let at = 0;
	const move = (to: number): void => {
		at = to % items.length;
		state["current"] = items[at];
	};
	state["next"] = () => {
		const { current } = state;
		move(at + 1);
		return current;
	};
	state["reset"] = () => move(0);
	return state;
}

function joiner(separator: unknown = ", "): Method {
	let used = false;
	return () => {
		const text = used ? separator : "";
		used = true;
		return text;
	};
}

const GLOBALS = new Map<string, Method>([
	["range", range],
	["dict", dict],
	["namespace", dict],
	["cycler", cycler],
	["joiner", joiner],
]);
takesNames.add(dict);

/** A name of the template. A name of the context hides a function of Jinja2. */
export function readName(scope: Dict, name: string): unknown {
	const value = ownKey(scope, name);
	return value === undefined && !Object.hasOwn(scope, name)
		? GLOBALS.get(name)
		: value;
}
