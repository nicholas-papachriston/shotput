import type { ShotputConfig } from "./config";
import { cutShellText, restoreShell } from "./shellReferences";
import { getCountFn } from "./tokens";
import type { FileResult } from "./types";

/** Chars-per-token heuristic to cap binary search when using tokenizer (fewer countFn calls on smaller prefixes). */
const CHARS_PER_TOKEN_HEURISTIC = 4;

/**
 * Process content with optional truncation by remaining budget.
 * When config.tokenizer is set, remainingLength and length are in tokens; otherwise characters.
 */
export const processContent = async (
	source: string,
	remainingLength: number,
	config?: ShotputConfig,
): Promise<FileResult> => {
	const countFn = config ? getCountFn(config) : (t: string) => t.length;
	const content = config ? restoreShell(config, source) : source;
	const contentLength = countFn(content);

	if (contentLength <= remainingLength) {
		return {
			content: source,
			length: contentLength,
			truncated: false,
			remainingLength: remainingLength - contentLength,
		};
	}

	// Truncate by budget: find largest prefix whose count <= remainingLength.
	// When tokenizer is set and content is large, cap search range by chars-per-token heuristic
	// so countFn is invoked on smaller slices (fewer O(mid) cost per step).
	let low = 0;
	let high = content.length;
	if (
		config?.tokenizer !== undefined &&
		content.length > remainingLength * CHARS_PER_TOKEN_HEURISTIC
	) {
		high = Math.min(
			content.length,
			Math.ceil(remainingLength * CHARS_PER_TOKEN_HEURISTIC),
		);
	}
	while (low < high) {
		const mid = (low + high + 1) >> 1;
		if (countFn(content.slice(0, mid)) <= remainingLength) {
			low = mid;
		} else {
			high = mid - 1;
		}
	}
	const usedLength = countFn(content.slice(0, low));

	return {
		content: config ? cutShellText(config, source, low) : content.slice(0, low),
		length: usedLength,
		truncated: true,
		remainingLength: 0,
	};
};
