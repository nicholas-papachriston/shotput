import { randomUUID } from "node:crypto";
import type { ShotputConfig } from "./config";
import { getLogger } from "./logger";
import { placeholderPath, scanPlaceholders } from "./placeholders";
import { SecurityError } from "./security";
import { SHELL_PREFIX, isShellEnabled } from "./shell";

const log = getLogger("shellReferences");

/**
 * Only shell placeholders written in the template run. Each one is replaced by
 * a reference before anything is inserted into the text around it, and only a
 * reference becomes a shell task.
 *
 * A reference holds a single `}` and a line break. No placeholder, variable or
 * block pattern can match across the two, so text beside a reference can never
 * take it in. It starts and ends with a control character, so `trim()` keeps it
 * whole.
 */
const REFERENCE_START = "\u001e\n}\n";
const REFERENCE_END = "\u001e";

/** Quick check without a run: text without this start has no reference. */
export function mayHoldShellReference(text: string): boolean {
	return text.includes(REFERENCE_START);
}

/** Thrown when a shell placeholder is not written out in full in the template. */
export class ShellPlaceholderError extends SecurityError {
	constructor(message: string) {
		super(message);
		this.name = "ShellPlaceholderError";
	}
}

const ADVICE =
	"Run the command in your own code and pass its output as a context value.";

const SHOWN_LENGTH = 200;

function insertedTextMessage(placeholder: string): string {
	const shown = placeholder.slice(0, SHOWN_LENGTH);
	return `Nothing can be inserted into a shell placeholder, it must be written out in full in the template. ${ADVICE} Placeholder: ${shown}`;
}

export function shellInMacroMessage(name: string): string {
	return `Shell placeholder inside the macro "${name}" is not supported. Move it out of the macro. ${ADVICE}`;
}

export type ShellPiece =
	| { kind: "text"; value: string }
	| { kind: "shell"; value: string };

export interface ShellScan {
	pieces: ShellPiece[];
	/** Set when a shell placeholder must not run */
	refusal?: string;
}

function isShellPath(path: string): boolean {
	return path.startsWith(SHELL_PREFIX);
}

/**
 * Split template text at its shell placeholders. `continues` says that other
 * content is inserted after this text, so an open shell placeholder is refused.
 */
export function splitShellPlaceholders(
	text: string,
	continues = false,
): ShellScan {
	if (!text.includes(SHELL_PREFIX)) {
		return { pieces: [{ kind: "text", value: text }] };
	}
	const { spans, openStart } = scanPlaceholders(text);
	const pieces: ShellPiece[] = [];
	let last = 0;
	for (const { start, end } of spans) {
		const placeholder = text.slice(start, end);
		if (!isShellPath(placeholderPath(placeholder))) continue;
		if (placeholder.includes("{{", 2)) {
			return { pieces, refusal: insertedTextMessage(placeholder) };
		}
		if (start > last) {
			pieces.push({ kind: "text", value: text.slice(last, start) });
		}
		pieces.push({ kind: "shell", value: placeholder });
		last = end;
	}
	if (last < text.length) {
		pieces.push({ kind: "text", value: text.slice(last) });
	}
	if (continues && openStart !== -1) {
		const open = text.slice(openStart);
		if (isShellPath(open.slice(2).trimStart())) {
			return { pieces, refusal: insertedTextMessage(open) };
		}
	}
	return { pieces };
}

function countOccurrences(text: string, part: string): number {
	return text.split(part).length - 1;
}

/** The shell placeholders of one text, held apart from it. */
export class ShellReferences {
	private readonly prefix: string;
	private readonly pattern: RegExp;
	private readonly placeholders: string[] = [];
	private readonly references = new Map<string, string>();

	constructor() {
		const nonce = randomUUID();
		this.prefix = `${REFERENCE_START}${nonce}:`;
		this.pattern = new RegExp(`${this.prefix}(\\d+)${REFERENCE_END}`, "g");
	}

	/** The reference for a placeholder that is written in the template. */
	add(placeholder: string): string {
		let reference = this.references.get(placeholder);
		if (reference === undefined) {
			reference = `${this.prefix}${this.placeholders.length}${REFERENCE_END}`;
			this.placeholders.push(placeholder);
			this.references.set(placeholder, reference);
		}
		return reference;
	}

	record(text: string): string {
		const { pieces, refusal } = splitShellPlaceholders(text);
		if (refusal !== undefined) throw new ShellPlaceholderError(refusal);
		return pieces
			.map(({ kind, value }) => (kind === "shell" ? this.add(value) : value))
			.join("");
	}

	isIn(text: string): boolean {
		return this.placeholders.length > 0 && text.includes(this.prefix);
	}

	/** Split at the references; the placeholder text stands for each one. */
	split(text: string): Array<ShellPiece & { start: number; end: number }> {
		const out: Array<ShellPiece & { start: number; end: number }> = [];
		let last = 0;
		const addText = (end: number): void => {
			if (end <= last) return;
			const value = text.slice(last, end);
			out.push({ kind: "text", value, start: last, end });
		};
		if (this.isIn(text)) {
			for (const match of text.matchAll(this.pattern)) {
				const value = this.placeholders[Number(match[1])];
				if (value === undefined) continue;
				addText(match.index);
				last = match.index + match[0].length;
				out.push({ kind: "shell", value, start: match.index, end: last });
			}
		}
		addText(text.length);
		return out;
	}

	/** Put the placeholders back as they are written in the template. */
	restore(text: string): string {
		if (!this.isIn(text)) return text;
		return this.split(text)
			.map(({ value }) => value)
			.join("");
	}

	/** Cut at a length of the restored text. A placeholder cut in two is text. */
	cut(text: string, length: number): string {
		let left = length;
		let out = "";
		for (const piece of this.split(text)) {
			if (left <= 0) break;
			const whole = piece.kind === "shell" && piece.value.length <= left;
			out += whole
				? text.slice(piece.start, piece.end)
				: piece.value.slice(0, left);
			left -= piece.value.length;
		}
		return out;
	}

	/**
	 * Find the references again in text that other code returned. `before` is the
	 * text with references, `after` what became of its restored form. When a
	 * placeholder occurs more or less often than it was written, it is not clear
	 * which one is the template's, so all of them stay text.
	 */
	reattach(before: string, after: string): string {
		if (!this.isIn(before)) return after;
		const restored = this.restore(before);
		if (after === restored) return before;
		const written = new Map<string, number>();
		for (const { kind, value } of this.split(before)) {
			if (kind === "shell") written.set(value, (written.get(value) ?? 0) + 1);
		}
		for (const [placeholder, count] of written) {
			if (
				countOccurrences(restored, placeholder) !== count ||
				countOccurrences(after, placeholder) !== count
			) {
				return after;
			}
		}
		let out = after;
		for (const placeholder of written.keys()) {
			out = out.split(placeholder).join(this.add(placeholder));
		}
		return out;
	}
}

interface ShellRun {
	references: ShellReferences;
	refusal?: ShellPlaceholderError;
	outsideTextLogged: boolean;
}

/** Kept apart from the config, because plugins and functions receive that. */
const shellRuns = new WeakMap<ShotputConfig, ShellRun>();

/** Start a run. Does nothing while shell is off: placeholders then stay text. */
export function startShellRun(config: ShotputConfig): void {
	shellRuns.delete(config);
	if (!isShellEnabled(config)) return;
	shellRuns.set(config, {
		references: new ShellReferences(),
		outsideTextLogged: false,
	});
}

export function hasShellRun(config: ShotputConfig): boolean {
	return shellRuns.has(config);
}

export function continueShellRun(from: ShotputConfig, to: ShotputConfig): void {
	const run = shellRuns.get(from);
	if (run !== undefined) shellRuns.set(to, run);
}

/** Fail the run. It stays failed, also if a handler turns the error into text. */
export function refuseShell(config: ShotputConfig, message: string): never {
	const error = new ShellPlaceholderError(message);
	const run = shellRuns.get(config);
	if (run !== undefined) run.refusal ??= error;
	throw error;
}

export function throwIfShellRefused(config: ShotputConfig): void {
	const refusal = shellRuns.get(config)?.refusal;
	if (refusal !== undefined) throw refusal;
}

/**
 * Replace the shell placeholders of template text by references. Call it before
 * anything is inserted into the text, and only for text from the template or
 * from a local file. `from` skips a header that is not part of the file.
 */
export function recordShell(
	config: ShotputConfig,
	text: string,
	from = 0,
): string {
	const run = shellRuns.get(config);
	if (run === undefined) return text;
	try {
		return text.slice(0, from) + run.references.record(text.slice(from));
	} catch (error) {
		if (error instanceof ShellPlaceholderError) {
			return refuseShell(config, error.message);
		}
		throw error;
	}
}

/** The reference for one placeholder of a compiled template. */
export function shellReference(
	config: ShotputConfig,
	placeholder: string,
): string {
	return shellRuns.get(config)?.references.add(placeholder) ?? placeholder;
}

/** The text as it is written in the template, for everything outside the run. */
export function restoreShell(config: ShotputConfig, text: string): string {
	return shellRuns.get(config)?.references.restore(text) ?? text;
}

export function cutShellText(
	config: ShotputConfig,
	text: string,
	length: number,
): string {
	const run = shellRuns.get(config);
	return run?.references.cut(text, length) ?? text.slice(0, length);
}

export function reattachShell(
	config: ShotputConfig,
	before: string,
	after: string,
): string {
	return shellRuns.get(config)?.references.reattach(before, after) ?? after;
}

export function hasShellReference(
	config: ShotputConfig,
	text: string,
): boolean {
	return shellRuns.get(config)?.references.isIn(text) ?? false;
}

export interface ShellReferenceSpan {
	start: number;
	end: number;
	placeholder: string;
}

export function findShellReferences(
	config: ShotputConfig,
	text: string,
): ShellReferenceSpan[] {
	const run = shellRuns.get(config);
	if (run === undefined || !run.references.isIn(text)) return [];
	return run.references
		.split(text)
		.filter(({ kind }) => kind === "shell")
		.map(({ start, end, value }) => ({ start, end, placeholder: value }));
}

/** True for shell text that is not written in the template: it stays text. */
export function isOutsideShellText(
	config: ShotputConfig,
	path: string,
): boolean {
	const run = shellRuns.get(config);
	if (run === undefined || !isShellPath(path)) return false;
	if (!run.outsideTextLogged) {
		run.outsideTextLogged = true;
		log.warn(
			`Shell text that is not written in the template stays text. ${ADVICE}`,
		);
	}
	return true;
}
