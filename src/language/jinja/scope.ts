export interface JinjaLoopContext {
	index0: number;
	index: number;
	revindex: number;
	revindex0: number;
	first: boolean;
	last: boolean;
	length: number;
	depth: number;
	depth0: number;
	previtem: unknown;
	nextitem: unknown;
	cycle: (...values: unknown[]) => unknown;
}

export function makeLoopContext(
	iter: unknown[],
	idx: number,
	depth: number,
): JinjaLoopContext {
	const length = iter.length;
	return {
		index0: idx,
		index: idx + 1,
		revindex: length - idx,
		revindex0: length - idx - 1,
		first: idx === 0,
		last: idx === length - 1,
		length,
		depth,
		depth0: depth - 1,
		previtem: idx > 0 ? iter[idx - 1] : undefined,
		nextitem: idx + 1 < length ? iter[idx + 1] : undefined,
		cycle(...values: unknown[]): unknown {
			if (values.length === 0) return undefined;
			return values[idx % values.length];
		},
	};
}
