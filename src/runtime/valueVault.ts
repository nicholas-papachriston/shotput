import { randomUUID } from "node:crypto";
import type { ShotputConfig } from "../config";

/**
 * Per-run vault that seals dynamic values and external web responses behind
 * unforgeable tokens containing no template delimiters (`{`, `}`, `#`, `%`),
 * preventing any subsequent rule, variable, or source pass from re-parsing
 * them as template syntax. Tokens are unsealed once at the final output boundary.
 */
export interface ValueVault {
	readonly entries: Map<string, string>;
	seal(value: string): string;
	unseal(text: string): string;
}

const configVaults = new WeakMap<ShotputConfig, ValueVault>();

export function createValueVault(): ValueVault {
	const nonce = randomUUID().replace(/-/g, "");
	const entries = new Map<string, string>();
	const prefix = `\u0000SPV_${nonce}_`;
	const tokenRegex = new RegExp(`\u0000SPV_${nonce}_\\d+\u0000`, "g");

	const unseal = (text: string): string => {
		if (entries.size === 0 || !text.includes(prefix)) return text;
		return text.replace(tokenRegex, (match) => entries.get(match) ?? match);
	};

	const seal = (value: string): string => {
		if (value.length === 0) return "";
		// Flatten any already-sealed tokens from this same vault (e.g. macro return values)
		// so a single-pass unseal at the output boundary restores the exact plain text.
		const plain = value.includes(prefix) ? unseal(value) : value;
		const token = `${prefix}${entries.size}\u0000`;
		entries.set(token, plain);
		return token;
	};

	return { entries, seal, unseal };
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

export function unsealWithConfig(config: ShotputConfig, text: string): string {
	const vault = configVaults.get(config);
	return vault !== undefined ? vault.unseal(text) : text;
}
