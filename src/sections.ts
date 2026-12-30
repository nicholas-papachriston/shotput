import type { MessageOutput, Section } from "./types";

const SECTION_OPEN = "{{#section:";
const SECTION_CLOSE = "{{/section}}";
const SECTION_MARKER =
	/\{\{#section:[^\s{}]+(?:\s+[^}]*)?\}\}|\{\{\/section\}\}/g;

export interface SectionMarker {
	text: string;
	start: number;
}

/** The tags that open and close the sections, in their order. */
export function findSectionMarkers(content: string): SectionMarker[] {
	return [...content.matchAll(SECTION_MARKER)].map(({ 0: text, index }) => ({
		text,
		start: index,
	}));
}

/** How often a section tag starts or closes, also when it is not complete. */
export function countSectionTags(content: string): number {
	return (
		content.split(SECTION_OPEN).length + content.split(SECTION_CLOSE).length - 2
	);
}

/** The content can hold marks in place of inserted text. */
export interface HeldContent {
	/** The text as it is written */
	restore(text: string): string;
	/** Cut at a length of the restored text */
	cut(text: string, length: number): string;
}

const nothingHeld: HeldContent = {
	restore: (text) => text,
	cut: (text, length) => text.slice(0, length),
};

function parseStable(attrs: string | undefined, held: HeldContent): boolean {
	const value = attrs?.match(/stable\s*=\s*["']?([^\s"']+)/i)?.[1];
	return value !== undefined && /^true/i.test(held.restore(value));
}

function sha256Hex(content: string): string {
	const hasher = new Bun.CryptoHasher("sha256");
	hasher.update(content, "utf8");
	return hasher.digest("hex");
}

/**
 * Find the matching {{/section}} for the {{#section:name}} at startIndex.
 */
function findSectionClose(content: string, startIndex: number): number {
	let depth = 1;
	let pos = startIndex;
	while (depth > 0) {
		const nextOpen = content.indexOf(SECTION_OPEN, pos);
		const nextClose = content.indexOf(SECTION_CLOSE, pos);
		if (nextClose === -1) return -1;
		if (nextOpen !== -1 && nextOpen < nextClose) {
			depth++;
			pos = nextOpen + 1;
		} else {
			depth--;
			if (depth === 0) return nextClose;
			pos = nextClose + SECTION_CLOSE.length;
		}
	}
	return -1;
}

export interface ParseSectionsResult {
	sections: Section[];
	remainingContent: string;
}

/**
 * Parse {{#section:name stable=true}}...{{/section}} blocks from post-interpolation content.
 * Returns sections with contentHash and any content not inside a section as remainingContent.
 * `held` gives the real text where the content holds marks.
 * If sectionBudgets is provided, section content is trimmed to the given character limit per section name.
 */
export function parseOutputSections(
	content: string,
	sectionBudgets?: Record<string, number>,
	held: HeldContent = nothingHeld,
): ParseSectionsResult {
	const sections: Section[] = [];
	const sectionOpenRegex = /\{\{#section:([^\s{}]+)(\s+[^}]*)?\}\}/g;
	let lastEnd = 0;
	let match: RegExpExecArray | null;
	const remainingChunks: string[] = [];

	match = sectionOpenRegex.exec(content);
	while (match !== null) {
		const name = held.restore(match[1] ?? "");
		const attrs = match[2];
		const openStart = match.index;
		const openEnd = match.index + match[0].length;
		if (!/^\w+$/.test(name)) {
			match = sectionOpenRegex.exec(content);
			continue;
		}
		const closeIndex = findSectionClose(content, openEnd);
		if (closeIndex === -1) break;
		const inner = content.slice(openEnd, closeIndex);
		const budget = sectionBudgets?.[name];
		const sectionContent = held.restore(
			typeof budget === "number" ? held.cut(inner, budget) : inner,
		);
		const stable = parseStable(attrs, held);
		sections.push({
			name,
			content: sectionContent,
			stable,
			contentHash: sha256Hex(sectionContent),
			metadata: [],
		});
		if (openStart > lastEnd) {
			remainingChunks.push(content.slice(lastEnd, openStart));
		}
		lastEnd = closeIndex + SECTION_CLOSE.length;
		sectionOpenRegex.lastIndex = lastEnd;
		match = sectionOpenRegex.exec(content);
	}
	if (lastEnd < content.length) {
		remainingChunks.push(content.slice(lastEnd));
	}
	const remainingContent = held.restore(remainingChunks.join("")).trim();
	return { sections, remainingContent };
}

export function formatMessages(
	sections: Section[],
	sectionRoles: Record<string, "system" | "user" | "assistant">,
): MessageOutput[] {
	return sections
		.filter((s) => sectionRoles[s.name])
		.map((s) => ({
			role: sectionRoles[s.name],
			content: s.content,
		}));
}
