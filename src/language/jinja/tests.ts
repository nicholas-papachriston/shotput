/**
 * Standard Jinja2 `is` / `is not` test registry (O(1) lookup).
 */

type JinjaTestFn = (value: unknown, args: unknown[]) => boolean;

function isMapping(value: unknown): boolean {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isIterable(value: unknown): boolean {
	if (Array.isArray(value) || typeof value === "string") return true;
	if (isMapping(value)) return true;
	return false;
}

function containsValue(item: unknown, container: unknown): boolean {
	if (Array.isArray(container)) {
		return container.includes(item);
	}
	if (typeof container === "string") {
		return container.includes(String(item ?? ""));
	}
	if (isMapping(container)) {
		return Object.prototype.hasOwnProperty.call(container, String(item ?? ""));
	}
	return false;
}

const JINJA_TESTS: Record<string, JinjaTestFn> = {
	defined: (v) => v !== undefined,
	undefined: (v) => v === undefined,
	none: (v) => v === null,
	true: (v) => v === true,
	false: (v) => v === false,
	boolean: (v) => typeof v === "boolean",
	string: (v) => typeof v === "string",
	number: (v) => typeof v === "number" && !Number.isNaN(v),
	integer: (v) => typeof v === "number" && Number.isInteger(v),
	float: (v) => typeof v === "number" && !Number.isNaN(v),
	mapping: (v) => isMapping(v),
	sequence: (v) => Array.isArray(v) || typeof v === "string",
	iterable: (v) => isIterable(v),
	callable: (v) => typeof v === "function",
	odd: (v) => Number(v ?? 0) % 2 !== 0,
	even: (v) => Number(v ?? 0) % 2 === 0,
	divisibleby: (v, args) => {
		const by = Number(args[0] ?? 1);
		return by !== 0 && Number(v ?? 0) % by === 0;
	},
	lower: (v) => {
		const s = String(v ?? "");
		return s.length > 0 && s === s.toLowerCase() && s !== s.toUpperCase();
	},
	upper: (v) => {
		const s = String(v ?? "");
		return s.length > 0 && s === s.toUpperCase() && s !== s.toLowerCase();
	},
	startingwith: (v, args) => String(v ?? "").startsWith(String(args[0] ?? "")),
	endingwith: (v, args) => String(v ?? "").endsWith(String(args[0] ?? "")),
	in: (v, args) => containsValue(v, args[0]),
	eq: (v, args) => v === args[0],
	equalto: (v, args) => v === args[0],
	"==": (v, args) => v === args[0],
	ne: (v, args) => v !== args[0],
	"!=": (v, args) => v !== args[0],
	lt: (v, args) => Number(v) < Number(args[0]),
	lessthan: (v, args) => Number(v) < Number(args[0]),
	"<": (v, args) => Number(v) < Number(args[0]),
	le: (v, args) => Number(v) <= Number(args[0]),
	"<=": (v, args) => Number(v) <= Number(args[0]),
	gt: (v, args) => Number(v) > Number(args[0]),
	greaterthan: (v, args) => Number(v) > Number(args[0]),
	">": (v, args) => Number(v) > Number(args[0]),
	ge: (v, args) => Number(v) >= Number(args[0]),
	">=": (v, args) => Number(v) >= Number(args[0]),
	sameas: (v, args) => Object.is(v, args[0]),
};

export function jinjaContains(item: unknown, container: unknown): boolean {
	return containsValue(item, container);
}

export function applyJinjaTest(
	name: string,
	value: unknown,
	args: unknown[],
): boolean {
	const fn = JINJA_TESTS[name];
	return fn !== undefined ? fn(value, args) : false;
}
