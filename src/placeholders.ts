export interface PlaceholderSpan {
	/** Index of the opening `{{` */
	start: number;
	/** Index after the closing `}}` */
	end: number;
}

export interface PlaceholderScan {
	spans: PlaceholderSpan[];
	/** Index of the first `{{` that has no `}` after it, or -1 */
	openStart: number;
}

/**
 * Find every `{{...}}` in document order, in one linear pass. The text between
 * the braces never holds a `}`, so an opening whose first `}` is a single one
 * is not a placeholder.
 */
export function scanPlaceholders(content: string): PlaceholderScan {
	const spans: PlaceholderSpan[] = [];
	let pos = 0;
	let brace = -1;
	for (;;) {
		const start = content.indexOf("{{", pos);
		if (start === -1) return { spans, openStart: -1 };
		if (brace < start + 2) brace = content.indexOf("}", start + 2);
		if (brace === -1) return { spans, openStart: start };
		if (content[brace + 1] === "}") {
			spans.push({ start, end: brace + 2 });
			pos = brace + 2;
		} else {
			pos = start + 1;
		}
	}
}

/** The text between the braces, without surrounding whitespace. */
export function placeholderPath(placeholder: string): string {
	return placeholder.slice(2, -2).trim();
}

/**
 * True when a `{{` stands inside another placeholder that is still open, as in
 * `{{./{{context.name}}.md}}`. One linear pass.
 */
export function hasNestedPlaceholder(content: string): boolean {
	let start = content.indexOf("{{");
	let brace = -1;
	while (start !== -1) {
		const next = content.indexOf("{{", start + 2);
		if (next === -1) return false;
		if (brace < start + 2) brace = content.indexOf("}", start + 2);
		if (brace === -1 || next < brace) return true;
		start = next;
	}
	return false;
}

/** A variable, loop item or command parameter inside a longer text. */
export const VARIABLE_START = /\{\{\s*(?:\$|context\.|params\.|env\.)/;

/**
 * The outermost `{{...}}` of a text, with the ones inside them. An opening
 * without an end is left out.
 */
export function outerPlaceholders(text: string): PlaceholderSpan[] {
	const open: number[] = [];
	const closed: PlaceholderSpan[] = [];
	for (let i = 0; i < text.length - 1; i++) {
		const pair = text.slice(i, i + 2);
		if (pair === "{{") {
			open.push(i);
			i++;
		} else if (pair === "}}") {
			const start = open.pop();
			i++;
			if (start === undefined) continue;
			while ((closed.at(-1)?.start ?? -1) > start) closed.pop();
			closed.push({ start, end: i + 1 });
		}
	}
	return closed;
}
