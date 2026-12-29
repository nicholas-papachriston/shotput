import { getLogger } from "./logger";
import { type ValueVault, getVault } from "./runtime/valueVault";
import type { SourcePlugin } from "./sources/plugins";

const log = getLogger("shell");

export const SHELL_PREFIX = "shell:";
const DEFAULT_SHELL_TIMEOUT_MS = 10_000;

export function parseShellInvocation(rawPath: string): string {
	if (!rawPath.startsWith(SHELL_PREFIX)) {
		throw new Error(`Invalid shell path: ${rawPath}`);
	}
	const script = rawPath.slice(SHELL_PREFIX.length).trim();
	if (!script) {
		throw new Error("Shell invocation is missing a script");
	}
	return script;
}

type QuoteState = "bare" | "single" | "double";

/**
 * Replace vaulted value tokens inside a shell command with environment variable
 * references appropriate for the surrounding POSIX quote state, passing the raw
 * values strictly via the child process environment (never embedded in script text).
 */
function bindShellEnvValues(
	rawScript: string,
	vault: ValueVault,
): { script: string; env: Record<string, string> } {
	const env: Record<string, string> = {};
	const prefix = vault.prefix;
	let out = "";
	let state: QuoteState = "bare";
	let i = 0;
	let varIdx = 0;

	while (i < rawScript.length) {
		if (rawScript.startsWith(prefix, i)) {
			const endIdx = rawScript.indexOf("\u001e", i + prefix.length);
			if (endIdx !== -1) {
				const token = rawScript.slice(i, endIdx + 1);
				const plain = vault.entries.get(token);
				if (plain !== undefined) {
					const varName = `__SHOTPUT_SH_${varIdx++}`;
					env[varName] = plain;
					if (state === "bare") {
						out += `"\${${varName}}"`;
					} else if (state === "double") {
						out += `\${${varName}}`;
					} else {
						// Inside single quotes: temporarily close ', expand quoted env var, reopen '.
						out += `'"\${${varName}}"'`;
					}
					i = endIdx + 1;
					continue;
				}
			}
		}

		const ch = rawScript[i] ?? "";
		if (state === "bare") {
			if (ch === "\\" && i + 1 < rawScript.length) {
				out += ch + (rawScript[i + 1] ?? "");
				i += 2;
				continue;
			}
			if (ch === "'") state = "single";
			else if (ch === '"') state = "double";
			out += ch;
			i++;
		} else if (state === "single") {
			if (ch === "'") state = "bare";
			out += ch;
			i++;
		} else {
			if (ch === "\\" && i + 1 < rawScript.length) {
				out += ch + (rawScript[i + 1] ?? "");
				i += 2;
				continue;
			}
			if (ch === '"') state = "bare";
			out += ch;
			i++;
		}
	}

	return { script: out, env };
}

async function readProcessOutput(
	process: Bun.Subprocess<"ignore", "pipe", "pipe">,
): Promise<{ stdout: string; stderr: string }> {
	const [stdout, stderr] = await Promise.all([
		new Response(process.stdout).text(),
		new Response(process.stderr).text(),
	]);
	return { stdout, stderr };
}

async function runShell(
	script: string,
	timeoutMs: number,
	extraEnv?: Record<string, string>,
): Promise<{ stdout: string; exitCode: number | null; stderr: string }> {
	const childEnv =
		extraEnv && Object.keys(extraEnv).length > 0
			? { ...process.env, ...extraEnv }
			: undefined;
	const proc = Bun.spawn(["sh", "-lc", script], {
		stdout: "pipe",
		stderr: "pipe",
		env: childEnv,
	});

	let timedOut = false;
	const timeoutId = setTimeout(() => {
		timedOut = true;
		proc.kill();
	}, timeoutMs);

	try {
		const [exitCode, { stdout, stderr }] = await Promise.all([
			proc.exited,
			readProcessOutput(proc),
		]);
		return { stdout, exitCode, stderr };
	} finally {
		clearTimeout(timeoutId);
		if (timedOut) {
			log.warn(`Shell command timed out after ${timeoutMs}ms`);
		}
	}
}

export const createShellPlugin = (): SourcePlugin => ({
	name: "shell",
	canContainTemplates: false,
	matches: (rawPath: string) => rawPath.startsWith(SHELL_PREFIX),

	async resolve(ctx) {
		const { rawPath, config, remainingLength } = ctx;
		if (!config.allowShell) {
			throw new Error(
				"Shell execution is disabled. Enable it with allowShell(true).",
			);
		}

		const rawScript = parseShellInvocation(rawPath);
		const vault = getVault(config);
		let script = rawScript;
		let extraEnv: Record<string, string> | undefined;
		if (vault !== undefined && vault.hasToken(rawScript)) {
			const bound = bindShellEnvValues(rawScript, vault);
			script = bound.script;
			extraEnv = bound.env;
		}
		const timeoutMs = config.shellTimeoutMs ?? DEFAULT_SHELL_TIMEOUT_MS;
		const { stdout, exitCode, stderr } = await runShell(
			script,
			timeoutMs,
			extraEnv,
		);

		if (exitCode !== 0) {
			const reason = stderr.trim() || `exit code ${exitCode ?? "unknown"}`;
			throw new Error(`Shell command failed: ${reason}`);
		}

		const content = stdout.trimEnd();
		const usedLength = Math.min(content.length, remainingLength);
		log.info(`Resolved shell template (${content.length} chars)`);

		return {
			content,
			remainingLength: remainingLength - usedLength,
		};
	},
});
