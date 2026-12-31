import { randomUUID } from "node:crypto";
import type { ShotputConfig } from "./config";
import { isSqliteEnabled } from "./db";
import { SQLITE_PREFIX } from "./db/sqlite";
import { getLogger } from "./logger";
import {
	VARIABLE_START,
	hasNestedPlaceholder,
	outerPlaceholders,
	placeholderPath,
	scanPlaceholders,
} from "./placeholders";
import { SecurityError } from "./security";
import { countSectionTags, findSectionMarkers } from "./sections";
import { SHELL_PREFIX, isShellEnabled } from "./shell";
import { createTextMatcher } from "./textMatches";

const log = getLogger("heldText");

/**
 * Only text that is written in the template is read as template text. Two kinds
 * of text are held apart from it while a run goes on:
 *
 * - A reference stands for a shell or sqlite placeholder of the template. It is
 *   made before anything is inserted into the text around it, and only a
 *   reference becomes a task. It holds a single `}` and a line break. No
 *   placeholder, variable or block pattern can match across the two, so text
 *   beside a reference can never take it in.
 * - A mark stands for a value or for data. It holds no brace, so it can be a
 *   part of a path or a parameter that the template writes around it.
 *
 * Both start and end with a control character, so `trim()` keeps them whole.
 */
const HOLD = "\u001e";
const REFERENCE_BODY = "\n}\n";

/** Quick check without a run: text without this character has nothing held. */
export function mayHoldText(text: string): boolean {
	return text.includes(HOLD);
}

/** Thrown when something is inserted where only template text may stand. */
export class PlaceholderError extends SecurityError {
	constructor(message: string) {
		super(message);
		this.name = "PlaceholderError";
	}
}

/** Placeholders that run only when they are written in the template. */
type LiveKind = "shell" | "sqlite";

const ADVICE: Record<LiveKind, string> = {
	shell:
		"Run the command in your own code and pass its output as a context value.",
	sqlite: "Read the rows in your own code and pass them as a context value.",
};

const SHOWN_LENGTH = 200;

function shown(text: string): string {
	return `Placeholder: ${text.slice(0, SHOWN_LENGTH)}`;
}

function liveKind(path: string): LiveKind | undefined {
	if (path.startsWith(SHELL_PREFIX)) return "shell";
	if (path.startsWith(SQLITE_PREFIX)) return "sqlite";
	return undefined;
}

export interface Refusal {
	/** A refusal of a live placeholder counts only while its kind is enabled. */
	kind: LiveKind | "block" | "target";
	message: string;
}

/** `block` names the block that catches the text around the placeholder. */
export function inCaughtTextRefusal(
	placeholder: string,
	block: string,
): Refusal {
	const kind = liveKind(placeholderPath(placeholder)) ?? "shell";
	return {
		kind,
		message: `A ${kind} placeholder inside ${block} is not supported. Move it out of the block. ${ADVICE[kind]}`,
	};
}

function insertedRefusal(kind: LiveKind, placeholder: string): Refusal {
	return {
		kind,
		message: `Nothing can be inserted into a ${kind} placeholder, it must be written out in full in the template. ${ADVICE[kind]} ${shown(placeholder)}`,
	};
}

function blockRefusal(tag: string): Refusal {
	return {
		kind: "block",
		message: `Nothing can be inserted into a block tag. Name the value in the expression, for example context.name or params.name. ${shown(tag)}`,
	};
}

/** A placeholder that a block or a file begins and does not end. */
export function crossingRefusal(open: string): Refusal {
	return {
		kind: "block",
		message: `A placeholder has to begin and end in the same block of one file. ${shown(open)}`,
	};
}

export type TemplatePiece =
	| { kind: "text"; value: string }
	| { kind: "live"; value: string };

export interface TemplateScan {
	pieces: TemplatePiece[];
	refusals: Refusal[];
}

/** What is inserted after a text: a value, a file of the template or nothing. */
export type Follower = "value" | "file" | undefined;

const BLOCK_START = "{{#";
const SECTION_START = "{{#section:";

function findBlockRefusal(text: string, follower: Follower): Refusal[] {
	let start = text.indexOf(BLOCK_START);
	while (start !== -1) {
		const end = text.indexOf("}}", start);
		if (end === -1) break;
		const tag = text.slice(text.lastIndexOf(BLOCK_START, end), end + 2);
		if (
			!tag.startsWith(SECTION_START) &&
			!tag.includes("\n") &&
			VARIABLE_START.test(tag)
		) {
			return [blockRefusal(tag)];
		}
		start = text.indexOf(BLOCK_START, end);
	}
	if (start === -1 || follower !== "value") return [];
	const open = text.slice(text.lastIndexOf(BLOCK_START));
	if (open.startsWith(SECTION_START) || open.includes("\n")) return [];
	return [blockRefusal(open)];
}

function hasInserted(kind: LiveKind, placeholder: string): boolean {
	return kind === "shell"
		? placeholder.includes("{{", 2)
		: VARIABLE_START.test(placeholder.slice(2));
}

/**
 * Split template text at its shell and sqlite placeholders, and find the places
 * where something would be inserted that must not be.
 */
export function scanTemplate(text: string, follower?: Follower): TemplateScan {
	const refusals = findBlockRefusal(text, follower);
	if (!text.includes(SHELL_PREFIX) && !text.includes(SQLITE_PREFIX)) {
		return { pieces: [{ kind: "text", value: text }], refusals };
	}
	const { spans, openStart } = scanPlaceholders(text);
	const pieces: TemplatePiece[] = [];
	let last = 0;
	for (const { start, end } of spans) {
		const placeholder = text.slice(start, end);
		const kind = liveKind(placeholderPath(placeholder));
		if (kind === undefined) continue;
		if (hasInserted(kind, placeholder)) {
			refusals.push(insertedRefusal(kind, placeholder));
			continue;
		}
		if (start > last) {
			pieces.push({ kind: "text", value: text.slice(last, start) });
		}
		pieces.push({ kind: "live", value: placeholder });
		last = end;
	}
	if (last < text.length) {
		pieces.push({ kind: "text", value: text.slice(last) });
	}
	if (follower !== undefined && openStart !== -1) {
		const open = text.slice(openStart);
		const kind = liveKind(open.slice(2).trimStart());
		if (kind !== undefined) refusals.push(insertedRefusal(kind, open));
	}
	return { pieces, refusals };
}

/** Without a brace a text cannot open, close or fill a placeholder. */
const BRACE = /[{}]/;

function isSameList(a: string[], b: string[]): boolean {
	return a.length === b.length && a.every((text, i) => text === b[i]);
}

/** Refuse the placeholders that run and that go over one of the positions. */
export function refuseCut(text: string, positions: number[]): Refusal[] {
	const refusals: Refusal[] = [];
	for (const { start, end } of scanPlaceholders(text).spans) {
		const placeholder = text.slice(start, end);
		const kind = liveKind(placeholderPath(placeholder));
		if (kind === undefined) continue;
		if (positions.some((position) => start < position && position < end)) {
			refusals.push(insertedRefusal(kind, placeholder));
		}
	}
	return refusals;
}

export type HeldPiece = {
	kind: "text" | "live" | "value";
	/** The text as it is written */
	value: string;
	start: number;
	end: number;
};

/** The texts that one run holds apart from its template text. */
export class HeldText {
	private readonly nonce = `${randomUUID()}:`;
	private readonly referencePrefix = `${HOLD}${REFERENCE_BODY}${this.nonce}`;
	private readonly markPrefix = `${HOLD}${this.nonce}`;
	private readonly texts: string[] = [];
	private readonly references = new Map<string, string>();

	/** The reference for a placeholder that is written in the template. */
	add(placeholder: string): string {
		let reference = this.references.get(placeholder);
		if (reference === undefined) {
			reference = `${this.referencePrefix}${this.texts.length}${HOLD}`;
			this.texts.push(placeholder);
			this.references.set(placeholder, reference);
		}
		return reference;
	}

	/** The mark for a text that is never read as template text. */
	mark(text: string): string {
		this.texts.push(text);
		return `${this.markPrefix}${this.texts.length - 1}${HOLD}`;
	}

	hold(text: string): string {
		return BRACE.test(text) ? this.mark(text) : text;
	}

	isIn(text: string): boolean {
		return this.texts.length > 0 && text.includes(this.nonce);
	}

	hasReference(text: string): boolean {
		return this.references.size > 0 && text.includes(this.referencePrefix);
	}

	/** Go through the text; what is not held comes in one or more parts. */
	private walk(
		text: string,
		visit: (kind: HeldPiece["kind"], value: string, length: number) => void,
	): void {
		if (!this.isIn(text)) {
			visit("text", text, text.length);
			return;
		}
		const parts = text.split(HOLD);
		visit("text", parts[0] ?? "", (parts[0] ?? "").length);
		for (let i = 1; i < parts.length; i++) {
			const part = parts[i] ?? "";
			const isLive = part.startsWith(REFERENCE_BODY);
			const from = (isLive ? REFERENCE_BODY.length : 0) + this.nonce.length;
			const value =
				i + 1 < parts.length &&
				part.startsWith(this.nonce, from - this.nonce.length)
					? this.texts[Number(part.slice(from))]
					: undefined;
			if (value === undefined) {
				visit("text", HOLD + part, part.length + 1);
				continue;
			}
			visit(isLive ? "live" : "value", value, part.length + 2);
			const after = parts[++i] ?? "";
			visit("text", after, after.length);
		}
	}

	split(text: string): HeldPiece[] {
		const out: HeldPiece[] = [];
		let start = 0;
		this.walk(text, (kind, value, length) => {
			const end = start + length;
			if (length > 0) out.push({ kind, value, start, end });
			start = end;
		});
		return out;
	}

	/** Put every text back as it is written. */
	restore(text: string): string {
		if (!this.isIn(text)) return text;
		const out: string[] = [];
		this.walk(text, (_kind, value) => out.push(value));
		return out.join("");
	}

	/** Put only the placeholders of the template back. */
	restoreReferences(text: string): string {
		if (!this.hasReference(text)) return text;
		return this.split(text)
			.map(({ kind, value, start, end }) =>
				kind === "live" ? value : text.slice(start, end),
			)
			.join("");
	}

	/** Cut at a length of the restored text. What is cut in two is only text. */
	cut(text: string, length: number): string {
		let left = length;
		let out = "";
		for (const { kind, value, start, end } of this.split(text)) {
			if (left <= 0) break;
			if (value.length <= left) {
				out += text.slice(start, end);
			} else {
				const part = value.slice(0, left);
				out += kind === "text" ? part : this.hold(part);
			}
			left -= value.length;
		}
		return out;
	}

	/**
	 * Find the held texts again in what other code made of a text. `before` is
	 * the text as the run holds it, `after` what became of its restored form.
	 * The held texts must stand in `after` as often and in the same order.
	 * Between them, only placeholders that stood in the same place before stay
	 * template text. Undefined when it is not clear what is what.
	 */
	reattach(before: string, after: string): string | undefined {
		const pieces = this.split(before);
		const written = pieces.map(({ value }) => value).join("");
		if (after === written) return before;
		const held = pieces.filter(({ kind }) => kind !== "text");
		if (held.length === 0) return after;
		const find = createTextMatcher(new Set(held.map(({ value }) => value)));
		const foundBefore = find(written);
		const foundAfter = find(after);
		if (
			foundBefore.length !== foundAfter.length ||
			foundBefore.some(({ text }, i) => text !== foundAfter[i]?.text)
		) {
			return undefined;
		}

		// Only matches with a held text in them divide the text. The template can
		// have the same text as a value, and that is a part of the text between.
		const out: string[] = [];
		let last = { before: 0, after: 0 };
		let index = 0;
		let position = 0;
		const addGap = (end: { before: number; after: number }): void => {
			const gap = written.slice(last.before, end.before);
			out.push(this.changedGap(gap, after.slice(last.after, end.after)));
		};
		for (const [i, { start, text }] of foundBefore.entries()) {
			const end = start + text.length;
			let piece = pieces[index];
			while (piece !== undefined && position + piece.value.length <= start) {
				position += piece.value.length;
				piece = pieces[++index];
			}
			const kept: string[] = [];
			let hasHeld = false;
			while (piece !== undefined && position < end) {
				const from = Math.max(0, start - position);
				const to = Math.min(piece.value.length, end - position);
				const isWhole = from === 0 && to === piece.value.length;
				if (piece.kind === "text") {
					kept.push(piece.value.slice(from, to));
				} else {
					if (!isWhole) return undefined;
					hasHeld = true;
					kept.push(before.slice(piece.start, piece.end));
				}
				if (to < piece.value.length) break;
				position += piece.value.length;
				piece = pieces[++index];
			}
			if (!hasHeld) continue;
			const startAfter = foundAfter[i]?.start ?? 0;
			addGap({ before: start, after: startAfter });
			out.push(...kept);
			last = { before: end, after: startAfter + text.length };
		}
		addGap({ before: written.length, after: after.length });
		return out.join("");
	}

	private insertedTags(before: string): number {
		return this.split(before).reduce(
			(sum, { kind, value }) =>
				kind === "text" ? sum : sum + countSectionTags(value),
			0,
		);
	}

	private writtenMarkers(text: string): string[] {
		return findSectionMarkers(text).map((marker) => this.restore(marker.text));
	}

	/** True when `result` still has all sections that `after` shows. */
	keepsSections(before: string, after: string, result: string): boolean {
		if (result === before || !this.isIn(before)) return true;
		const live = this.writtenMarkers(result);
		if (this.insertedTags(before) === 0) {
			return isSameList(live, this.writtenMarkers(after));
		}
		return (
			isSameList(live, this.writtenMarkers(before)) &&
			countSectionTags(after) === countSectionTags(this.restore(before))
		);
	}

	/**
	 * Keep only the section markers of the template; the text between them stays
	 * text. Undefined when a marker in `after` can come from somewhere else.
	 */
	holdBetweenSections(before: string, after: string): string | undefined {
		const own = findSectionMarkers(before);
		if (this.insertedTags(before) > 0) {
			return own.length === 0 ? this.hold(after) : undefined;
		}
		const found = findSectionMarkers(after);
		const isSame = isSameList(
			own.map(({ text }) => this.restore(text)),
			found.map(({ text }) => text),
		);
		if (!isSame) return undefined;
		const out: string[] = [];
		let last = 0;
		for (const [i, { start, text }] of found.entries()) {
			out.push(this.hold(after.slice(last, start)), own[i]?.text ?? "");
			last = start + text.length;
		}
		out.push(this.hold(after.slice(last)));
		return out.join("");
	}

	private changedGap(before: string, after: string): string {
		if (after === before) return after;
		const known = new Map<string, number>();
		for (const { start, end } of outerPlaceholders(before)) {
			const text = before.slice(start, end);
			known.set(text, (known.get(text) ?? 0) + 1);
		}
		const out: string[] = [];
		let last = 0;
		for (const { start, end } of outerPlaceholders(after)) {
			const text = after.slice(start, end);
			const left = known.get(text) ?? 0;
			if (left === 0) continue;
			known.set(text, left - 1);
			out.push(this.hold(after.slice(last, start)), text);
			last = end;
		}
		out.push(this.hold(after.slice(last)));
		return out.join("");
	}
}

interface Run {
	held: HeldText;
	kinds: Set<LiveKind>;
	/** The caller restores the output itself, after it has read its sections. */
	holdOutput: boolean;
	refusal?: PlaceholderError;
	logged: Set<string>;
}

/** Kept apart from the config, because plugins and functions receive that. */
const runs = new WeakMap<ShotputConfig, Run>();

export function startRun(config: ShotputConfig, holdOutput = false): void {
	const kinds = new Set<LiveKind>();
	if (isShellEnabled(config)) kinds.add("shell");
	if (isSqliteEnabled(config)) kinds.add("sqlite");
	runs.set(config, {
		held: new HeldText(),
		kinds,
		holdOutput,
		logged: new Set(),
	});
}

export function hasRun(config: ShotputConfig): boolean {
	return runs.has(config);
}

export function continueRun(from: ShotputConfig, to: ShotputConfig): void {
	const run = runs.get(from);
	if (run !== undefined) runs.set(to, run);
}

function logOnce(run: Run, message: string): void {
	if (run.logged.has(message)) return;
	run.logged.add(message);
	log.warn(message);
}

/**
 * Fail the run on the first refusal that counts for it. It stays failed, also
 * if a handler turns the error into text.
 */
export function refuseFirst(
	config: ShotputConfig,
	refusals: Refusal[] | undefined,
): void {
	const run = runs.get(config);
	if (run === undefined || refusals === undefined) return;
	const refusal = refusals.find(({ kind }) =>
		kind === "shell" || kind === "sqlite" ? run.kinds.has(kind) : true,
	);
	if (refusal === undefined) return;
	const error = new PlaceholderError(refusal.message);
	run.refusal ??= error;
	throw error;
}

/** A path as the template writes it, divided at each inserted value. */
export interface WrittenPath {
	parts: string[];
	/** Stands for a value when the parts are joined */
	inserted: string;
}

/** Undefined when nothing was inserted into the path. */
export function writtenPath(
	config: ShotputConfig,
	path: string,
): WrittenPath | undefined {
	const held = runs.get(config)?.held;
	if (held === undefined || !held.isIn(path)) return undefined;
	const parts = [""];
	for (const { kind, value } of held.split(path)) {
		if (kind === "value") parts.push("");
		else parts.push(`${parts.pop() ?? ""}${value}`);
	}
	return parts.length > 1 ? { parts, inserted: HOLD } : undefined;
}

/** Fail the run because of a value in this placeholder. */
export function refusePlaceholder(
	config: ShotputConfig,
	message: string,
	{ parts }: WrittenPath,
): void {
	const path = parts.join("{{...}}");
	refuseFirst(config, [
		{ kind: "target", message: `${message} ${shown(path)}` },
	]);
}

export function throwIfRefused(config: ShotputConfig): void {
	const refusal = runs.get(config)?.refusal;
	if (refusal !== undefined) throw refusal;
}

/**
 * Take template text into the run: its shell and sqlite placeholders become
 * references. Call it before anything is inserted into the text, and only for
 * text from the template, a local file or a source that returns templates.
 * `from` skips a header that is not part of the file: it stays text. Shell placeholders of a
 * source of the application stay text.
 */
export function recordTemplate(
	config: ShotputConfig,
	text: string,
	from = 0,
	origin: "template" | "source" = "template",
): string {
	const run = runs.get(config);
	if (run === undefined) return text;
	const { pieces, refusals } = scanTemplate(text.slice(from));
	const isLive = (kind: LiveKind | undefined): boolean =>
		kind !== undefined &&
		run.kinds.has(kind) &&
		(origin === "template" || kind !== "shell");
	refuseFirst(
		config,
		refusals.filter(({ kind }) => kind !== "shell" || isLive(kind)),
	);
	const recorded = pieces.map(({ kind, value }) =>
		kind === "live" && isLive(liveKind(placeholderPath(value)))
			? run.held.add(value)
			: value,
	);
	return run.held.hold(text.slice(0, from)) + recorded.join("");
}

const matches = new WeakMap<object, string>();

/** Keep the held form of a placeholder for the source that gets the context. */
export function keepMatch(context: object, match: string): void {
	matches.set(context, match);
}

export function heldMatch(context: object): string | undefined {
	return matches.get(context);
}

/** The reference for one placeholder of a compiled template. */
export function liveReference(
	config: ShotputConfig,
	placeholder: string,
): string {
	const run = runs.get(config);
	const kind = liveKind(placeholderPath(placeholder));
	if (run === undefined || kind === undefined || !run.kinds.has(kind)) {
		return placeholder;
	}
	return run.held.add(placeholder);
}

/**
 * Insert a value. `whole` is for text with nested placeholders: there a value
 * can be a part of a path or a parameter, also when it has no brace.
 */
export function holdValue(
	config: ShotputConfig,
	value: string,
	whole = false,
): string {
	const held = runs.get(config)?.held;
	if (held === undefined) return value;
	return whole ? held.mark(value) : held.hold(value);
}

/** Insert the values of all matches of a pattern into template text. */
export function insertValues(
	config: ShotputConfig,
	content: string,
	pattern: RegExp,
	valueOf: (...groups: string[]) => string,
): string {
	const whole = hasNestedPlaceholder(content);
	return content.replace(pattern, (_match, ...groups: string[]) =>
		holdValue(config, valueOf(...groups), whole),
	);
}

/** Insert data: a web page, rows, output. None of it is template text. */
export function holdData(
	config: ShotputConfig,
	text: string,
	whole = false,
): string {
	return holdValue(config, restoreText(config, text), whole);
}

/** The text as it is written, for everything outside the run. */
export function restoreText(config: ShotputConfig, text: string): string {
	return runs.get(config)?.held.restore(text) ?? text;
}

/** The text for the output of the run. */
export function outputText(config: ShotputConfig, text: string): string {
	return runs.get(config)?.holdOutput === true
		? text
		: restoreText(config, text);
}

/** Template text with its own placeholders put back and values left out. */
export function templateText(config: ShotputConfig, text: string): string {
	return runs.get(config)?.held.restoreReferences(text) ?? text;
}

export function cutText(
	config: ShotputConfig,
	text: string,
	length: number,
): string {
	return runs.get(config)?.held.cut(text, length) ?? text.slice(0, length);
}

/** Take back template text that a hook or a compressor has seen. */
export function reattachText(
	config: ShotputConfig,
	before: string,
	after: string,
	changedBy: "postAssembly hook" | "postResolveSource hook" | "compressor",
): string {
	const run = runs.get(config);
	if (run === undefined) return after;
	const text = run.held.reattach(before, after);
	const readsSections =
		run.holdOutput &&
		(config.outputMode === "sectioned" || config.outputMode === "messages");
	if (text !== undefined) {
		if (!readsSections || run.held.keepsSections(before, after, text)) {
			return text;
		}
	}
	logOnce(
		run,
		`A ${changedBy} changed inserted text. Placeholders in the result stay text.`,
	);
	if (!readsSections) return run.held.hold(after);
	const parts = run.held.holdBetweenSections(before, after);
	if (parts !== undefined) return parts;
	const error = new PlaceholderError(
		`A ${changedBy} changed inserted text, and it is not clear which section markers belong to the template. Change the values before the run, or the sections in a preOutput hook.`,
	);
	run.refusal ??= error;
	throw error;
}

export function hasReference(config: ShotputConfig, text: string): boolean {
	return runs.get(config)?.held.hasReference(text) ?? false;
}

export interface ReferenceSpan {
	start: number;
	end: number;
	placeholder: string;
}

export function findReferences(
	config: ShotputConfig,
	text: string,
): ReferenceSpan[] {
	const held = runs.get(config)?.held;
	if (held === undefined || !held.hasReference(text)) return [];
	return held
		.split(text)
		.filter(({ kind }) => kind === "live")
		.map(({ start, end, value }) => ({ start, end, placeholder: value }));
}

/** True for a shell or sqlite path that is not written in the template. */
export function isOutsideLiveText(
	config: ShotputConfig,
	path: string,
): boolean {
	const run = runs.get(config);
	const kind = liveKind(path);
	if (run === undefined || kind === undefined || !run.kinds.has(kind)) {
		return false;
	}
	logOnce(
		run,
		`A ${kind} placeholder that is not written in the template stays text. ${ADVICE[kind]}`,
	);
	return true;
}
