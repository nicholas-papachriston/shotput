import { isBlockedProp } from "./scope";

/**
 * Runtime helpers for Python-like Jinja2 expressions:
 * - slicing (`xs[1:4]`, `xs[::-1]`, `xs[-2:]`)
 * - dict/string method compatibility (`.items()`, `.keys()`, `.values()`, `.get()`,
 *   `.startswith()`, `.endswith()`, `.strip()`, `.lstrip()`, `.rstrip()`, `.lower()`, `.upper()`)
 */

function clampIndex(idx: number, len: number, step: number): number {
	let n = idx < 0 ? idx + len : idx;
	if (step > 0) {
		if (n < 0) n = 0;
		if (n > len) n = len;
	} else {
		if (n < -1) n = -1;
		if (n >= len) n = len - 1;
	}
	return n;
}

export function jinjaSlice(
	target: unknown,
	start: number | null | undefined,
	end: number | null | undefined,
	step?: number | null | undefined,
): unknown {
	const isStr = typeof target === "string";
	const arr = isStr
		? Array.from(target)
		: Array.isArray(target)
			? target
			: null;
	if (arr === null) return target;

	const s = step == null ? 1 : step;
	if (s === 0) return isStr ? "" : [];
	const len = arr.length;
	const from =
		start == null ? (s > 0 ? 0 : len - 1) : clampIndex(start, len, s);
	const to = end == null ? (s > 0 ? len : -1) : clampIndex(end, len, s);

	const out: unknown[] = [];
	if (s > 0) {
		for (let i = from; i < to; i += s) out.push(arr[i]);
	} else {
		for (let i = from; i > to; i += s) out.push(arr[i]);
	}
	return isStr ? out.join("") : out;
}

function callStringMethod(
	str: string,
	method: string,
	args: unknown[],
): { handled: true; value: unknown } | { handled: false } {
	switch (method) {
		case "startswith":
			return { handled: true, value: str.startsWith(String(args[0] ?? "")) };
		case "endswith":
			return { handled: true, value: str.endsWith(String(args[0] ?? "")) };
		case "strip":
			return { handled: true, value: str.trim() };
		case "lstrip":
			return { handled: true, value: str.trimStart() };
		case "rstrip":
			return { handled: true, value: str.trimEnd() };
		case "lower":
			return { handled: true, value: str.toLowerCase() };
		case "upper":
			return { handled: true, value: str.toUpperCase() };
		case "replace":
			return {
				handled: true,
				value: str.split(String(args[0] ?? "")).join(String(args[1] ?? "")),
			};
		case "split":
			return {
				handled: true,
				value:
					args[0] === undefined
						? str.trim().split(/\s+/).filter(Boolean)
						: str.split(String(args[0])),
			};
		default:
			return { handled: false };
	}
}

function callDictMethod(
	rec: Record<string, unknown>,
	method: string,
	args: unknown[],
): { handled: true; value: unknown } | { handled: false } {
	if (typeof rec[method] === "function") {
		return {
			handled: true,
			value: (rec[method] as (...a: unknown[]) => unknown).apply(rec, args),
		};
	}
	switch (method) {
		case "items":
			return { handled: true, value: Object.entries(rec) };
		case "keys":
			return { handled: true, value: Object.keys(rec) };
		case "values":
			return { handled: true, value: Object.values(rec) };
		case "get": {
			const k = String(args[0] ?? "");
			return {
				handled: true,
				value: Object.prototype.hasOwnProperty.call(rec, k) ? rec[k] : args[1],
			};
		}
		default:
			return { handled: false };
	}
}

export function jinjaCallMethod(
	obj: unknown,
	method: string,
	args: unknown[],
): unknown {
	if (obj == null || isBlockedProp(method)) return undefined;
	if (typeof obj === "string") {
		const res = callStringMethod(obj, method, args);
		if (res.handled) return res.value;
	}
	if (typeof obj === "object" && !Array.isArray(obj)) {
		const res = callDictMethod(obj as Record<string, unknown>, method, args);
		if (res.handled) return res.value;
	}
	const fn = (obj as Record<string, unknown>)[method];
	if (typeof fn === "function") {
		return (fn as (...a: unknown[]) => unknown).apply(obj, args);
	}
	return undefined;
}
