import { getLogger } from "./logger";
import { type ValueVault, getVault } from "./runtime/valueVault";
import { SecurityError } from "./security";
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

type ShellFrame =
	| { kind: "root"; quote: QuoteState }
	| { kind: "cmdsub"; quote: QuoteState; parenDepth: number }
	| { kind: "backtick"; quote: QuoteState };

interface HeredocSpec {
	delimiter: string;
	quoted: boolean;
	stripTabs: boolean;
}

const COMMENT_PRECEDING = new Set([
	" ",
	"\t",
	"\r",
	"\n",
	";",
	"|",
	"&",
	"(",
	"`",
]);
const HEREDOC_STOP = new Set([" ", "\t", "\r", "\n", ";", "|", "&", "(", ")"]);

function formatVaultEnvRef(varName: string, quote: QuoteState): string {
	if (quote === "bare") return `"\${${varName}}"`;
	if (quote === "double") return `\${${varName}}`;
	return `'"\${${varName}}"'`;
}

function readVaultToken(
	rawScript: string,
	i: number,
	vault: ValueVault,
): { plain: string; nextIdx: number } | undefined {
	if (!rawScript.startsWith(vault.prefix, i)) return undefined;
	const endIdx = rawScript.indexOf("\u001e", i + vault.prefix.length);
	if (endIdx === -1) return undefined;
	const plain = vault.entries.get(rawScript.slice(i, endIdx + 1));
	if (plain === undefined) return undefined;
	return { plain, nextIdx: endIdx + 1 };
}

function parseHeredocSpec(
	rawScript: string,
	startIdx: number,
	vault: ValueVault,
): { spec: HeredocSpec; nextIdx: number } | undefined {
	let i = startIdx + 2;
	let stripTabs = false;
	if (rawScript[i] === "-") {
		stripTabs = true;
		i++;
	}
	while (
		i < rawScript.length &&
		(rawScript[i] === " " || rawScript[i] === "\t")
	) {
		i++;
	}
	let delimiter = "";
	let quoted = false;
	const wordStart = i;
	while (i < rawScript.length && !HEREDOC_STOP.has(rawScript[i] ?? "")) {
		if (rawScript.startsWith(vault.prefix, i)) {
			throw new SecurityError(
				"Dynamic values cannot be used as a here-document delimiter",
			);
		}
		const ch = rawScript[i] ?? "";
		if (ch === "'" || ch === '"') {
			quoted = true;
			const closeIdx = rawScript.indexOf(ch, i + 1);
			if (closeIdx === -1) break;
			delimiter += rawScript.slice(i + 1, closeIdx);
			i = closeIdx + 1;
		} else if (ch === "\\" && i + 1 < rawScript.length) {
			quoted = true;
			delimiter += rawScript[i + 1] ?? "";
			i += 2;
		} else {
			delimiter += ch;
			i++;
		}
	}
	if (i === wordStart || delimiter.length === 0) return undefined;
	return { spec: { delimiter, quoted, stripTabs }, nextIdx: i };
}

function consumeHeredocs(
	rawScript: string,
	startIdx: number,
	heredocs: HeredocSpec[],
	vault: ValueVault,
	bindValue: (plain: string) => string,
): { text: string; nextIdx: number } {
	let i = startIdx;
	let out = "";
	for (const hd of heredocs) {
		while (i < rawScript.length) {
			const nlIdx = rawScript.indexOf("\n", i);
			const lineEnd = nlIdx === -1 ? rawScript.length : nlIdx;
			const line = rawScript.slice(i, lineEnd);
			const hasNl = nlIdx !== -1;
			const trimmed = hd.stripTabs ? line.replace(/^\t+/, "") : line;
			if (trimmed === hd.delimiter) {
				out += line + (hasNl ? "\n" : "");
				i = hasNl ? nlIdx + 1 : rawScript.length;
				break;
			}
			if (hd.quoted) {
				if (vault.hasToken(line)) {
					throw new SecurityError(
						"Dynamic values cannot be interpolated inside a quoted here-document",
					);
				}
				out += line + (hasNl ? "\n" : "");
			} else {
				let j = 0;
				while (j < line.length) {
					const tok = readVaultToken(line, j, vault);
					if (tok) {
						out += `\${${bindValue(tok.plain)}}`;
						j = tok.nextIdx;
					} else {
						out += line[j] ?? "";
						j++;
					}
				}
				if (hasNl) out += "\n";
			}
			i = hasNl ? nlIdx + 1 : rawScript.length;
		}
	}
	return { text: out, nextIdx: i };
}

interface ShellBindState {
	rawScript: string;
	vault: ValueVault;
	stack: ShellFrame[];
	pendingHeredocs: HeredocSpec[];
	out: string;
	i: number;
	bindValue: (plain: string) => string;
}

function flushPendingHeredocs(s: ShellBindState): void {
	if (s.pendingHeredocs.length === 0) return;
	const queue = s.pendingHeredocs.splice(0, s.pendingHeredocs.length);
	const consumed = consumeHeredocs(
		s.rawScript,
		s.i,
		queue,
		s.vault,
		s.bindValue,
	);
	s.out += consumed.text;
	s.i = consumed.nextIdx;
}

function stepComment(s: ShellBindState): void {
	const nlIdx = s.rawScript.indexOf("\n", s.i);
	const end = nlIdx === -1 ? s.rawScript.length : nlIdx;
	const commentText = s.rawScript.slice(s.i, end);
	if (s.vault.hasToken(commentText)) {
		throw new SecurityError(
			"Dynamic values cannot be interpolated inside a shell comment",
		);
	}
	s.out += commentText;
	if (nlIdx !== -1) {
		s.out += "\n";
		s.i = nlIdx + 1;
		flushPendingHeredocs(s);
	} else {
		s.i = s.rawScript.length;
	}
}

function stepBareChar(s: ShellBindState, top: ShellFrame, ch: string): void {
	if (ch === "'" || ch === '"') {
		top.quote = ch === "'" ? "single" : "double";
		s.out += ch;
		s.i++;
		return;
	}
	if (
		ch === "#" &&
		(s.i === 0 || COMMENT_PRECEDING.has(s.rawScript[s.i - 1] ?? ""))
	) {
		stepComment(s);
		return;
	}
	if (
		ch === "<" &&
		s.rawScript[s.i + 1] === "<" &&
		s.rawScript[s.i + 2] !== "<"
	) {
		const parsed = parseHeredocSpec(s.rawScript, s.i, s.vault);
		if (parsed) {
			s.pendingHeredocs.push(parsed.spec);
			s.out += s.rawScript.slice(s.i, parsed.nextIdx);
			s.i = parsed.nextIdx;
		} else {
			s.out += "<<";
			s.i += 2;
		}
		return;
	}
	if (top.kind === "cmdsub" && (ch === "(" || ch === ")")) {
		if (ch === "(") top.parenDepth++;
		else if (top.parenDepth > 0) top.parenDepth--;
		else s.stack.pop();
		s.out += ch;
		s.i++;
		return;
	}
	s.out += ch;
	s.i++;
	if (ch === "\n") flushPendingHeredocs(s);
}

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
	let varIdx = 0;
	const s: ShellBindState = {
		rawScript,
		vault,
		stack: [{ kind: "root", quote: "bare" }],
		pendingHeredocs: [],
		out: "",
		i: 0,
		bindValue: (plain: string): string => {
			const varName = `__SHOTPUT_SH_${varIdx++}`;
			env[varName] = plain;
			return varName;
		},
	};

	while (s.i < rawScript.length) {
		const top = s.stack[s.stack.length - 1] as ShellFrame;
		const tok = readVaultToken(rawScript, s.i, vault);
		if (tok) {
			s.out += formatVaultEnvRef(s.bindValue(tok.plain), top.quote);
			s.i = tok.nextIdx;
			continue;
		}
		const ch = rawScript[s.i] ?? "";
		if (top.quote === "single") {
			if (ch === "'") top.quote = "bare";
			s.out += ch;
			s.i++;
			continue;
		}
		if (ch === "\\" && s.i + 1 < rawScript.length) {
			s.out += ch + (rawScript[s.i + 1] ?? "");
			s.i += 2;
			continue;
		}
		if (ch === "$" && rawScript[s.i + 1] === "(") {
			s.stack.push({ kind: "cmdsub", quote: "bare", parenDepth: 0 });
			s.out += "$(";
			s.i += 2;
			continue;
		}
		if (ch === "`") {
			if (top.kind === "backtick" && top.quote === "bare") s.stack.pop();
			else s.stack.push({ kind: "backtick", quote: "bare" });
			s.out += ch;
			s.i++;
			continue;
		}
		if (top.quote === "double") {
			if (ch === '"') top.quote = "bare";
			s.out += ch;
			s.i++;
			continue;
		}
		stepBareChar(s, top, ch);
	}

	return { script: s.out, env };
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
