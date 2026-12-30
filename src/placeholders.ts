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
