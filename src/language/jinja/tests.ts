/** The tests of Jinja2, what stands after `is` */
import { JinjaValueError, isDict, textOf } from "./checks";
import { hasOnlyCase } from "./textMethods";
import { compare, contains, isEqual, math } from "./values";

type Test = (value: unknown, ...args: unknown[]) => boolean;

/** The rest of a division. A missing value is no number and is refused. */
const restOf = (value: unknown, by: unknown): unknown => math("%", value, by);

const isMapping = (value: unknown): boolean =>
	value instanceof Map || isDict(value);

const isSequence = (value: unknown): boolean =>
	value === undefined ||
	Array.isArray(value) ||
	typeof value === "string" ||
	isMapping(value);

const isIterable = (value: unknown): boolean =>
	isSequence(value) || value instanceof Set;

const isWhole = (value: unknown): boolean =>
	typeof value === "bigint" || Number.isInteger(value);

const equal: Test = (value, other) => isEqual(value, other);
const notEqual: Test = (value, other) => !isEqual(value, other);
const less: Test = (value, other) => compare("<", value, other);
const lessOrEqual: Test = (value, other) => compare("<=", value, other);
const greater: Test = (value, other) => compare(">", value, other);
const greaterOrEqual: Test = (value, other) => compare(">=", value, other);

/** With no argument after the value */
const PLAIN_TESTS: Record<string, Test> = {
	defined: (value) => value !== undefined,
	undefined: (value) => value === undefined,
	none: (value) => value === null,
	true: (value) => value === true,
	false: (value) => value === false,
	boolean: (value) => typeof value === "boolean",
	string: (value) => typeof value === "string",
	number: (value) => ["number", "bigint", "boolean"].includes(typeof value),
	integer: isWhole,
	float: (value) => typeof value === "number" && !isWhole(value),
	mapping: isMapping,
	sequence: isSequence,
	iterable: isIterable,
	callable: (value) => typeof value === "function",
	odd: (value) => restOf(value, 2) === 1,
	even: (value) => restOf(value, 2) === 0,
	lower: (value) => hasOnlyCase(textOf(value), "lower"),
	upper: (value) => hasOnlyCase(textOf(value), "upper"),
};

/** With one argument */
const VALUE_TESTS: Record<string, Test> = {
	divisibleby: (value, by) => restOf(value, by) === 0,
	in: (value, container) => contains(value, container),
	sameas: (value, other) => value === other,
	startingwith: (value, start) => textOf(value).startsWith(textOf(start)),
	endingwith: (value, end) => textOf(value).endsWith(textOf(end)),
	eq: equal,
	equalto: equal,
	"==": equal,
	ne: notEqual,
	"!=": notEqual,
	lt: less,
	lessthan: less,
	"<": less,
	le: lessOrEqual,
	"<=": lessOrEqual,
	gt: greater,
	greaterthan: greater,
	">": greater,
	ge: greaterOrEqual,
	">=": greaterOrEqual,
};

const TESTS = new Map<string, { run: Test; args: number }>([
	...Object.entries(PLAIN_TESTS).map(
		([name, run]) => [name, { run, args: 0 }] as const,
	),
	...Object.entries(VALUE_TESTS).map(
		([name, run]) => [name, { run, args: 1 }] as const,
	),
]);

export const hasTest = (name: string): boolean => TESTS.has(name);

export function applyTest(
	name: string,
	value: unknown,
	args: unknown[],
): boolean {
	const test = TESTS.get(name);
	if (test === undefined) {
		throw new JinjaValueError("There is no test with this name");
	}
	if (args.length !== test.args) {
		throw new JinjaValueError(
			test.args === 0
				? `The test "${name}" takes no argument`
				: `The test "${name}" takes one argument`,
		);
	}
	return test.run(value, ...args);
}
