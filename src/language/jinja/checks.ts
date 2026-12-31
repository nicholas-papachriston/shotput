/** Checks of values and of the arguments of functions, and the text of a value */

/** A mistake in the template. The caller adds the file and the line. */
export class JinjaValueError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "JinjaValueError";
	}
}

export type Dict = Record<string, unknown>;
export type Method = (...args: unknown[]) => unknown;

/** Of a text or list that one operation makes */
const MAX_SIZE = 1_000_000;
/** Lists in lists. A list that holds itself has no end. */
const MAX_VALUE_DEPTH = 100;

/** For messages. They never show the value, which can be a secret. */
export function typeName(value: unknown): string {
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

export function checkSize(size: number): void {
	if (size > MAX_SIZE) {
		throw new JinjaValueError(
			`A text or list can have at most ${MAX_SIZE} parts here`,
		);
	}
}

export function checkDepth(depth: number): void {
	if (depth > MAX_VALUE_DEPTH) {
		throw new JinjaValueError(
			`A value can have at most ${MAX_VALUE_DEPTH} levels`,
		);
	}
}

export function isDict(value: unknown): value is Dict {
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
export function asNumber(value: unknown): number | undefined {
	if (typeof value === "number") return value;
	if (typeof value === "boolean" || typeof value === "bigint") {
		return Number(value);
	}
	return undefined;
}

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

export const argText = (value: unknown): string => {
	if (typeof value === "string") return value;
	throw new JinjaValueError(`A text is needed here, not ${typeName(value)}`);
};

export const argCount = (value: unknown, fallback = 0): number => {
	if (value === undefined) return fallback;
	const count = asNumber(value);
	if (count !== undefined && Number.isInteger(count)) return count;
	throw new JinjaValueError(
		`A whole number is needed here, not ${typeName(value)}`,
	);
};

export const optionalCount = (value: unknown): number | undefined =>
	value == null ? undefined : argCount(value);
