import { isBlockedProp } from "./scope";
import { applyJinjaTest } from "./tests";

/**
 * Standard Jinja2 filter registry (O(1) map lookup).
 */

type Kwargs = Record<string, unknown>;
type JinjaFilterFn = (
	value: unknown,
	args: unknown[],
	kwargs: Kwargs,
) => unknown;

function toItemsArray(value: unknown): unknown[] {
	if (Array.isArray(value)) return value;
	if (typeof value === "string") return Array.from(value);
	if (value !== null && typeof value === "object") {
		return Object.keys(value as Record<string, unknown>);
	}
	return [];
}

function getAttr(obj: unknown, attr: string): unknown {
	let current: unknown = obj;
	for (const part of attr.split(".")) {
		if (isBlockedProp(part) || current == null || typeof current !== "object") {
			return undefined;
		}
		current = (current as Record<string, unknown>)[part];
	}
	return current;
}

function htmlEscape(input: string): string {
	return input
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&#34;")
		.replace(/'/g, "&#39;");
}

function compareGeneric(
	a: unknown,
	b: unknown,
	caseSensitive: boolean,
): number {
	if (typeof a === "number" && typeof b === "number") return a - b;
	const sa = caseSensitive ? String(a ?? "") : String(a ?? "").toLowerCase();
	const sb = caseSensitive ? String(b ?? "") : String(b ?? "").toLowerCase();
	return sa < sb ? -1 : sa > sb ? 1 : 0;
}

function filterSort(value: unknown, args: unknown[], kwargs: Kwargs): unknown {
	const arr = [...toItemsArray(value)];
	const reverse = Boolean(kwargs["reverse"] ?? args[0] ?? false);
	const caseSensitive = Boolean(kwargs["case_sensitive"] ?? args[1] ?? false);
	const attr = (kwargs["attribute"] ?? args[2]) as string | undefined;
	arr.sort((a, b) => {
		const va = attr !== undefined ? getAttr(a, attr) : a;
		const vb = attr !== undefined ? getAttr(b, attr) : b;
		const cmp = compareGeneric(va, vb, caseSensitive);
		return reverse ? -cmp : cmp;
	});
	return arr;
}

function filterSelectOrReject(
	value: unknown,
	args: unknown[],
	invert: boolean,
	byAttr: boolean,
): unknown[] {
	const arr = toItemsArray(value);
	const attr = byAttr ? String(args[0] ?? "") : undefined;
	const testName = (byAttr ? args[1] : args[0]) as string | undefined;
	const testArgs = byAttr ? args.slice(2) : args.slice(1);
	return arr.filter((item) => {
		const target = attr !== undefined ? getAttr(item, attr) : item;
		const passed =
			testName !== undefined
				? applyJinjaTest(testName, target, testArgs)
				: Boolean(target);
		return invert ? !passed : passed;
	});
}

function filterBatch(value: unknown, args: unknown[]): unknown[][] {
	const arr = toItemsArray(value);
	const size = Math.max(1, Number(args[0] ?? 1));
	const hasFill = args.length > 1;
	const fillWith = args[1];
	const out: unknown[][] = [];
	for (let i = 0; i < arr.length; i += size) {
		const chunk = arr.slice(i, i + size);
		if (hasFill) {
			while (chunk.length < size) chunk.push(fillWith);
		}
		out.push(chunk);
	}
	return out;
}

function filterSlice(value: unknown, args: unknown[]): unknown[][] {
	const arr = toItemsArray(value);
	const slices = Math.max(1, Number(args[0] ?? 1));
	const hasFill = args.length > 1;
	const fillWith = args[1];
	const itemsPerSlice = Math.floor(arr.length / slices);
	const withExtra = arr.length % slices;
	const out: unknown[][] = [];
	let offset = 0;
	for (let i = 0; i < slices; i++) {
		const count = itemsPerSlice + (i < withExtra ? 1 : 0);
		const chunk = arr.slice(offset, offset + count);
		offset += count;
		if (hasFill && i >= withExtra) chunk.push(fillWith);
		out.push(chunk);
	}
	return out;
}

function filterTruncate(
	value: unknown,
	args: unknown[],
	kwargs: Kwargs,
): string {
	const s = String(value ?? "");
	const length = Number(kwargs["length"] ?? args[0] ?? 255);
	const killwords = Boolean(kwargs["killwords"] ?? args[1] ?? false);
	const end = String(kwargs["end"] ?? args[2] ?? "...");
	const leeway = Number(kwargs["leeway"] ?? args[3] ?? 5);
	if (s.length <= length + leeway) return s;
	const cutLen = Math.max(0, length - end.length);
	if (killwords) return s.slice(0, cutLen) + end;
	const sliced = s.slice(0, cutLen);
	const lastSpace = sliced.lastIndexOf(" ");
	return (lastSpace > 0 ? sliced.slice(0, lastSpace) : sliced) + end;
}

function filterIndent(value: unknown, args: unknown[], kwargs: Kwargs): string {
	const s = String(value ?? "");
	const rawWidth = kwargs["width"] ?? args[0] ?? 4;
	const prefix =
		typeof rawWidth === "string" ? rawWidth : " ".repeat(Number(rawWidth));
	const first = Boolean(kwargs["first"] ?? args[1] ?? false);
	const blank = Boolean(kwargs["blank"] ?? args[2] ?? false);
	const lines = s.split("\n");
	return lines
		.map((line, idx) => {
			if (idx === 0 && !first) return line;
			if (line.length === 0 && !blank) return line;
			return prefix + line;
		})
		.join("\n");
}

type GroupbyEntry = [unknown, unknown[]] & {
	grouper: unknown;
	list: unknown[];
};

function filterGroupby(
	value: unknown,
	args: unknown[],
	kwargs: Kwargs,
): GroupbyEntry[] {
	const attr = String(kwargs["attribute"] ?? args[0] ?? "");
	const groups = new Map<unknown, unknown[]>();
	for (const item of toItemsArray(value)) {
		const key = getAttr(item, attr);
		const bucket = groups.get(key);
		if (bucket !== undefined) bucket.push(item);
		else groups.set(key, [item]);
	}
	return Array.from(groups.entries()).map(([grouper, list]) => {
		const entry = [grouper, list] as GroupbyEntry;
		entry.grouper = grouper;
		entry.list = list;
		return entry;
	});
}

function filterDefault(
	value: unknown,
	args: unknown[],
	kwargs: Kwargs,
): unknown {
	const fallback = kwargs["default_value"] ?? args[0] ?? "";
	const boolMode = Boolean(kwargs["boolean"] ?? args[1] ?? false);
	if (boolMode) {
		return value ? value : fallback;
	}
	return value === undefined || value === null || value === ""
		? fallback
		: value;
}

const JINJA_FILTERS: Record<string, JinjaFilterFn> = {
	trim: (v, args) => {
		const s = String(v ?? "");
		const chars = args[0] as string | undefined;
		if (chars === undefined) return s.trim();
		const escaped = chars.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
		return s.replace(new RegExp(`^[${escaped}]+|[${escaped}]+$`, "g"), "");
	},
	upper: (v) => String(v ?? "").toUpperCase(),
	lower: (v) => String(v ?? "").toLowerCase(),
	capitalize: (v) => {
		const s = String(v ?? "");
		return s.length === 0
			? ""
			: s.charAt(0).toUpperCase() + s.slice(1).toLowerCase();
	},
	title: (v) =>
		String(v ?? "").replace(
			/[A-Za-z0-9]+(?:'[A-Za-z0-9]+)*/g,
			(w) => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase(),
		),
	default: filterDefault,
	d: filterDefault,
	length: (v) => {
		if (Array.isArray(v) || typeof v === "string") return v.length;
		if (v != null && typeof v === "object") {
			return Object.keys(v as Record<string, unknown>).length;
		}
		return 0;
	},
	count: (v, args, kwargs) => JINJA_FILTERS["length"]?.(v, args, kwargs),
	join: (v, args, kwargs) => {
		const sep = String(kwargs["d"] ?? args[0] ?? "");
		const attr = (kwargs["attribute"] ?? args[1]) as string | undefined;
		return toItemsArray(v)
			.map((item) =>
				String((attr !== undefined ? getAttr(item, attr) : item) ?? ""),
			)
			.join(sep);
	},
	replace: (v, args) => {
		const s = String(v ?? "");
		const from = String(args[0] ?? "");
		const to = String(args[1] ?? "");
		const count = args[2] as number | undefined;
		if (count === undefined) return s.split(from).join(to);
		let remaining = count;
		let out = s;
		let idx = out.indexOf(from);
		let pos = 0;
		while (remaining > 0 && idx !== -1 && from.length > 0) {
			out = out.slice(0, idx) + to + out.slice(idx + from.length);
			pos = idx + to.length;
			remaining--;
			idx = out.indexOf(from, pos);
		}
		return out;
	},
	split: (v, args) => String(v ?? "").split(String(args[0] ?? " ")),
	first: (v) => toItemsArray(v)[0],
	last: (v) => {
		const arr = toItemsArray(v);
		return arr[arr.length - 1];
	},
	reverse: (v) => {
		if (typeof v === "string") return Array.from(v).reverse().join("");
		return [...toItemsArray(v)].reverse();
	},
	sort: filterSort,
	unique: (v, _args, kwargs) => {
		const attr = kwargs["attribute"] as string | undefined;
		const seen = new Set<unknown>();
		const out: unknown[] = [];
		for (const item of toItemsArray(v)) {
			const key = attr !== undefined ? getAttr(item, attr) : item;
			if (!seen.has(key)) {
				seen.add(key);
				out.push(item);
			}
		}
		return out;
	},
	batch: (v, args) => filterBatch(v, args),
	slice: (v, args) => filterSlice(v, args),
	map: (v, args, kwargs) => {
		const attr = kwargs["attribute"] as string | undefined;
		const arr = toItemsArray(v);
		if (attr !== undefined) {
			const fallback = kwargs["default"];
			return arr.map((item) => {
				const val = getAttr(item, attr);
				return val === undefined ? fallback : val;
			});
		}
		const filterName = String(args[0] ?? "");
		const filterArgs = args.slice(1);
		return arr.map((item) =>
			applyJinjaFilter(filterName, item, filterArgs, {}),
		);
	},
	select: (v, args) => filterSelectOrReject(v, args, false, false),
	reject: (v, args) => filterSelectOrReject(v, args, true, false),
	selectattr: (v, args) => filterSelectOrReject(v, args, false, true),
	rejectattr: (v, args) => filterSelectOrReject(v, args, true, true),
	groupby: filterGroupby,
	dictsort: (v, args, kwargs) => {
		if (v == null || typeof v !== "object" || Array.isArray(v)) return [];
		const caseSensitive = Boolean(kwargs["case_sensitive"] ?? args[0] ?? false);
		const by = String(kwargs["by"] ?? args[1] ?? "key");
		const reverse = Boolean(kwargs["reverse"] ?? args[2] ?? false);
		const entries = Object.entries(v as Record<string, unknown>);
		entries.sort((a, b) => {
			const idx = by === "value" ? 1 : 0;
			const cmp = compareGeneric(a[idx], b[idx], caseSensitive);
			return reverse ? -cmp : cmp;
		});
		return entries;
	},
	items: (v) =>
		v != null && typeof v === "object" && !Array.isArray(v)
			? Object.entries(v as Record<string, unknown>)
			: [],
	tojson: (v, args, kwargs) => {
		const indent = (kwargs["indent"] ?? args[0]) as number | undefined;
		return JSON.stringify(v, null, indent)
			.replace(/</g, "\\u003c")
			.replace(/>/g, "\\u003e")
			.replace(/&/g, "\\u0026")
			.replace(/'/g, "\\u0027");
	},
	escape: (v) => htmlEscape(String(v ?? "")),
	e: (v) => htmlEscape(String(v ?? "")),
	safe: (v) => String(v ?? ""),
	indent: filterIndent,
	truncate: filterTruncate,
	wordcount: (v) => {
		const trimmed = String(v ?? "").trim();
		return trimmed.length === 0 ? 0 : trimmed.split(/\s+/).length;
	},
	int: (v, args) => {
		const fallback = Number(args[0] ?? 0);
		const base = Number(args[1] ?? 10);
		const parsed =
			typeof v === "number"
				? Math.trunc(v)
				: Number.parseInt(String(v ?? ""), base);
		return Number.isNaN(parsed) ? fallback : parsed;
	},
	float: (v, args) => {
		const fallback = Number(args[0] ?? 0);
		const parsed = Number(v);
		return Number.isNaN(parsed) ? fallback : parsed;
	},
	string: (v) => String(v ?? ""),
	list: (v) => toItemsArray(v),
	abs: (v) => Math.abs(Number(v ?? 0)),
	round: (v, args, kwargs) => {
		const precision = Number(kwargs["precision"] ?? args[0] ?? 0);
		const method = String(kwargs["method"] ?? args[1] ?? "common");
		const factor = 10 ** precision;
		const scaled = Number(v ?? 0) * factor;
		if (method === "ceil") return Math.ceil(scaled) / factor;
		if (method === "floor") return Math.floor(scaled) / factor;
		// Banker's rounding (round half to even), matching Python's round().
		const floored = Math.floor(scaled);
		const frac = scaled - floored;
		if (Math.abs(frac - 0.5) < 1e-12) {
			return (floored % 2 === 0 ? floored : floored + 1) / factor;
		}
		return Math.round(scaled) / factor;
	},
	min: (v, _args, kwargs) => {
		const attr = kwargs["attribute"] as string | undefined;
		const arr = toItemsArray(v);
		if (arr.length === 0) return undefined;
		return arr.reduce((best, cur) =>
			compareGeneric(
				attr !== undefined ? getAttr(cur, attr) : cur,
				attr !== undefined ? getAttr(best, attr) : best,
				false,
			) < 0
				? cur
				: best,
		);
	},
	max: (v, _args, kwargs) => {
		const attr = kwargs["attribute"] as string | undefined;
		const arr = toItemsArray(v);
		if (arr.length === 0) return undefined;
		return arr.reduce((best, cur) =>
			compareGeneric(
				attr !== undefined ? getAttr(cur, attr) : cur,
				attr !== undefined ? getAttr(best, attr) : best,
				false,
			) > 0
				? cur
				: best,
		);
	},
	sum: (v, args, kwargs) => {
		const attr = (kwargs["attribute"] ?? args[0]) as string | undefined;
		const start = Number(kwargs["start"] ?? args[1] ?? 0);
		let total = start;
		for (const item of toItemsArray(v)) {
			const val = attr !== undefined ? getAttr(item, attr) : item;
			total += Number(val ?? 0);
		}
		return total;
	},
	center: (v, args) => {
		const s = String(v ?? "");
		const width = Number(args[0] ?? 80);
		if (s.length >= width) return s;
		const totalPad = width - s.length;
		const left = Math.floor(totalPad / 2);
		return " ".repeat(left) + s + " ".repeat(totalPad - left);
	},
};

export function applyJinjaFilter(
	name: string,
	value: unknown,
	args: unknown[],
	kwargs: Kwargs = {},
): unknown {
	const fn = JINJA_FILTERS[name];
	return fn !== undefined ? fn(value, args, kwargs) : value;
}
