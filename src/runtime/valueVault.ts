import { randomUUID } from "node:crypto";
import type { ShotputConfig } from "../config";

/**
 * Per-run vault that seals dynamic values containing template delimiters
 * (`{` or `}`), shell-command arguments, and external data responses behind
 * unforgeable tokens containing no delimiters, preventing any subsequent rule,
 * variable, section, or source pass from re-parsing them as template syntax.
 * Tokens are unsealed once at the final output boundary.
 */
export interface ValueVault {
	readonly entries: Map<string, string>;
	readonly prefix: string;
	seal(value: string): string;
	sealForce(value: string): string;
	unseal(text: string): string;
	hasToken(text: string): boolean;
	replaceTokens(
		text: string,
		replacer: (plain: string, fullMatch: string) => string,
	): string;
	replaceQuotedOrBareTokens(
		text: string,
		replacer: (plain: string) => string,
	): string;
}

const configVaults = new WeakMap<ShotputConfig, ValueVault>();

export function createValueVault(): ValueVault {
	const nonce = randomUUID().replace(/-/g, "");
	const entries = new Map<string, string>();
	const prefix = `\u001eSPV_${nonce}_`;
	const tokenRegex = new RegExp(`\u001eSPV_${nonce}_\\d+\u001e`, "g");
	const quotedOrBareRegex = new RegExp(
		`(['"]?)\u001eSPV_${nonce}_\\d+\u001e\\1`,
		"g",
	);

	const hasToken = (text: string): boolean =>
		entries.size > 0 && text.includes(prefix);

	const unseal = (text: string): string => {
		if (!hasToken(text)) return text;
		return text.replace(tokenRegex, (match) => entries.get(match) ?? match);
	};

	const sealForce = (value: string): string => {
		const plain = value.includes(prefix) ? unseal(value) : value;
		const token = `${prefix}${entries.size}\u001e`;
		entries.set(token, plain);
		return token;
	};

	const seal = (value: string): string => {
		if (value.length === 0) return "";
		// Values without `{` or `}` cannot open/close template, rule, or section tags.
		if (!value.includes("{") && !value.includes("}")) return value;
		return sealForce(value);
	};

	const replaceTokens = (
		text: string,
		replacer: (plain: string, fullMatch: string) => string,
	): string => {
		if (!hasToken(text)) return text;
		return text.replace(tokenRegex, (match) => {
			const plain = entries.get(match);
			return plain !== undefined ? replacer(plain, match) : match;
		});
	};

	const replaceQuotedOrBareTokens = (
		text: string,
		replacer: (plain: string) => string,
	): string => {
		if (!hasToken(text)) return text;
		return text.replace(quotedOrBareRegex, (match, quote: string) => {
			const token = quote ? match.slice(1, -1) : match;
			const plain = entries.get(token);
			return plain !== undefined ? replacer(plain) : match;
		});
	};

	return {
		entries,
		prefix,
		seal,
		sealForce,
		unseal,
		hasToken,
		replaceTokens,
		replaceQuotedOrBareTokens,
	};
}

export function attachVault(config: ShotputConfig, vault: ValueVault): void {
	configVaults.set(config, vault);
}

export function ensureVault(config: ShotputConfig): ValueVault {
	let vault = configVaults.get(config);
	if (vault === undefined) {
		vault = createValueVault();
		configVaults.set(config, vault);
	}
	return vault;
}

export function copyVault(from: ShotputConfig, to: ShotputConfig): void {
	const vault = configVaults.get(from);
	if (vault !== undefined) {
		configVaults.set(to, vault);
	}
}

export function getVault(config: ShotputConfig): ValueVault | undefined {
	return configVaults.get(config);
}

export function sealWithConfig(config: ShotputConfig, value: string): string {
	const vault = configVaults.get(config);
	return vault !== undefined ? vault.seal(value) : value;
}

export function sealForceWithConfig(
	config: ShotputConfig,
	value: string,
): string {
	const vault = configVaults.get(config);
	return vault !== undefined ? vault.sealForce(value) : value;
}

export function unsealWithConfig(config: ShotputConfig, text: string): string {
	const vault = configVaults.get(config);
	return vault !== undefined ? vault.unseal(text) : text;
}

/**
 * Unseal vaulted values whose plain text contains no template braces (`{` or `}`)
 * when they appear outside a `{{shell:...}}` placeholder.
 */
export function unsealPlainOutsideShell(
	text: string,
	config: ShotputConfig,
	isInsideShell: (content: string, offset: number) => boolean,
): string {
	const vault = configVaults.get(config);
	if (vault === undefined || !vault.hasToken(text)) return text;
	const prefix = vault.prefix;
	let out = "";
	let i = 0;
	while (i < text.length) {
		const idx = text.indexOf(prefix, i);
		if (idx === -1) {
			out += text.slice(i);
			break;
		}
		out += text.slice(i, idx);
		const endIdx = text.indexOf("\u001e", idx + prefix.length);
		if (endIdx === -1) {
			out += text.slice(idx);
			break;
		}
		const token = text.slice(idx, endIdx + 1);
		const plain = vault.entries.get(token);
		if (
			plain !== undefined &&
			!plain.includes("{") &&
			!plain.includes("}") &&
			!isInsideShell(text, idx)
		) {
			out += plain;
		} else {
			out += token;
		}
		i = endIdx + 1;
	}
	return out;
}

/**
 * Measure and truncate `text` against `remainingLength` using its real (unsealed)
 * text while keeping vault tokens atomic so a token is never sliced in half.
 */
export function truncatePreservingVaultTokens(
	text: string,
	remainingLength: number,
	countFn: (realText: string) => number,
	vault: ValueVault,
): {
	content: string;
	length: number;
	truncated: boolean;
	remainingLength: number;
} {
	const realFull = vault.unseal(text);
	const fullLength = countFn(realFull);
	if (fullLength <= remainingLength) {
		return {
			content: text,
			length: fullLength,
			truncated: false,
			remainingLength: remainingLength - fullLength,
		};
	}
	if (remainingLength <= 0) {
		return {
			content: "",
			length: 0,
			truncated: true,
			remainingLength: 0,
		};
	}

	let low = 0;
	let high = realFull.length;
	while (low < high) {
		const mid = (low + high + 1) >> 1;
		if (countFn(realFull.slice(0, mid)) <= remainingLength) {
			low = mid;
		} else {
			high = mid - 1;
		}
	}

	let keepChars = low;
	const prefix = vault.prefix;
	let out = "";
	let i = 0;
	while (i < text.length && keepChars > 0) {
		const idx = text.indexOf(prefix, i);
		const litEnd = idx === -1 ? text.length : idx;
		if (litEnd > i) {
			const take = Math.min(keepChars, litEnd - i);
			out += text.slice(i, i + take);
			keepChars -= take;
			if (keepChars === 0) break;
		}
		if (idx === -1) break;
		const endIdx = text.indexOf("\u001e", idx + prefix.length);
		if (endIdx === -1) {
			const take = Math.min(keepChars, text.length - idx);
			out += text.slice(idx, idx + take);
			break;
		}
		const token = text.slice(idx, endIdx + 1);
		const plain = vault.entries.get(token);
		if (plain === undefined) {
			const take = Math.min(keepChars, token.length);
			out += token.slice(0, take);
			keepChars -= take;
		} else if (plain.length <= keepChars) {
			out += token;
			keepChars -= plain.length;
		} else {
			out += vault.sealForce(plain.slice(0, keepChars));
			keepChars = 0;
		}
		i = endIdx + 1;
	}

	const usedLength = countFn(vault.unseal(out));
	return {
		content: out,
		length: usedLength,
		truncated: true,
		remainingLength: Math.max(0, remainingLength - usedLength),
	};
}
