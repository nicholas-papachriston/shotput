const BLOCK_CALL =
	/^(?:super(?:\s*\.\s*super)*|self\s*\.\s*[a-zA-Z_][a-zA-Z0-9_]*)\s*\(\s*\)$/;

/**
 * True when an output is `super()` or `self.name()` and nothing else, also no
 * brackets around it. Then the text of the block goes straight to the output.
 */
export function isBlockCall(expr: string): boolean {
	return BLOCK_CALL.test(expr);
}
