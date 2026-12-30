export interface TextMatch {
	start: number;
	text: string;
}

const CODES = 0x10000;

/** One state for each ending of the texts, see `createTextMatcher`. */
class Suffixes {
	/** The longest text that starts at this state */
	readonly longest: Array<string | undefined> = [undefined];
	private readonly fallback: number[] = [0];
	private readonly fromRoot = new Int32Array(CODES);
	private readonly edges = new Map<number, number>();
	/** Position of a code in the edges, 0 for a code that no text has */
	private readonly codeIds = new Uint32Array(CODES);
	private codeCount = 1;

	constructor(texts: Iterable<string>) {
		const all = [...texts].filter((text) => text !== "");
		for (const text of all) {
			for (let i = 0; i < text.length; i++) {
				const code = text.charCodeAt(i);
				if (this.codeIds[code] === 0) this.codeIds[code] = this.codeCount++;
			}
		}
		this.build(all);
	}

	/** Level by level, so the fallback of a state is ready before the state. */
	private build(texts: string[]): void {
		let level = texts.map((text) => ({ text, node: 0 }));
		for (let depth = 1; level.length > 0; depth++) {
			const firstNew = this.longest.length;
			for (const entry of level) {
				const code = entry.text.charCodeAt(entry.text.length - depth);
				const parent = entry.node;
				entry.node = this.child(parent, code);
				if (entry.node === 0) {
					entry.node = this.longest.length;
					this.fallback.push(
						parent === 0 ? 0 : this.next(this.fallback[parent] ?? 0, code),
					);
					this.longest.push(undefined);
					if (parent === 0) this.fromRoot[code] = entry.node;
					else this.edges.set(this.edge(parent, code), entry.node);
				}
				if (entry.text.length === depth) this.longest[entry.node] = entry.text;
			}
			for (let node = firstNew; node < this.longest.length; node++) {
				this.longest[node] ??= this.longest[this.fallback[node] ?? 0];
			}
			level = level.filter(({ text }) => text.length > depth);
		}
	}

	private edge(node: number, code: number): number {
		return node * this.codeCount + (this.codeIds[code] ?? 0);
	}

	private child(node: number, code: number): number {
		if (node === 0) return this.fromRoot[code] ?? 0;
		return this.edges.get(this.edge(node, code)) ?? 0;
	}

	next(from: number, code: number): number {
		if (this.codeIds[code] === 0) return 0;
		let node = from;
		while (node !== 0) {
			const child = this.child(node, code);
			if (child !== 0) return child;
			node = this.fallback[node] ?? 0;
		}
		return this.fromRoot[code] ?? 0;
	}
}

/**
 * Find given texts in a content, in one pass and with time linear in the sizes.
 * From the left, the longest text wins, and matches do not overlap. The texts
 * are read backwards, so the state at a position knows the longest text that
 * starts there (Aho-Corasick).
 */
export function createTextMatcher(
	texts: Iterable<string>,
): (content: string) => TextMatch[] {
	const suffixes = new Suffixes(texts);
	return (content) => {
		const starts: TextMatch[] = [];
		let node = 0;
		for (let i = content.length - 1; i >= 0; i--) {
			node = suffixes.next(node, content.charCodeAt(i));
			const text = suffixes.longest[node];
			if (text !== undefined) starts.push({ start: i, text });
		}
		const matches: TextMatch[] = [];
		let end = 0;
		for (let i = starts.length - 1; i >= 0; i--) {
			const match = starts[i];
			if (match === undefined || match.start < end) continue;
			matches.push(match);
			end = match.start + match.text.length;
		}
		return matches;
	};
}
