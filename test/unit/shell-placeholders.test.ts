import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ShotputOverrides } from "../../src/builder/base";
import type { ShotputConfig } from "../../src/config";
import { compileShotputTemplate, shotput } from "../../src/index";
import type { SourcePlugin } from "../../src/sources/plugins";
import { resolveSubagent } from "../../src/sources/subagent";

const REFUSED = "Nothing can be inserted into a shell placeholder";

let root = "";
let marker = "";

const write = (name: string, text: string): void => {
	const file = join(root, name);
	mkdirSync(join(file, ".."), { recursive: true });
	writeFileSync(file, text);
};

const base = (): Partial<ShotputConfig> => ({
	templateDir: root,
	responseDir: join(root, "responses"),
	allowedBasePaths: [root],
	allowShell: true,
	allowHttp: false,
	commandsDir: "commands",
	subagentsDir: "agents",
	skillsDir: join(root, "skills"),
	maxRetries: 0,
});

const run = (
	template: string,
	context: Record<string, unknown> = {},
	more: ShotputOverrides = {},
) =>
	shotput()
		.with({ ...base(), template, context, ...more })
		.run();

const jinja = { templateSyntax: "jinja2" } as const;
const raw = (text: string): string => `{% raw %}${text}{% endraw %}`;

const expectRefused = (error: unknown): void => {
	expect(error).toBeInstanceOf(Error);
	expect((error as Error).name).toBe("PlaceholderError");
	expect((error as Error).message).toStartWith(REFUSED);
	expect(existsSync(marker)).toBe(false);
};

beforeAll(() => {
	root = realpathSync(mkdtempSync(join(tmpdir(), "test-temp-shell-")));
	marker = join(root, "marker");
	const bad = "{{shell:printf %s {{context.x}}}}";
	write("plain.md", "PLAIN");
	write("ok.md", "ok {{shell:printf 'a$$b'}}");
	write("sub/slash.md", "{{shell:printf /x}} {{./near.md}}");
	write("sub/word.md", "{{shell:printf x}} {{./near.md}}");
	write("sub/near.md", "NEAR");
	write("near.md", "TOP");
	write("bad/one.md", bad);
	write("big.md", `${"x".repeat(1024 * 1024)}{{shell:printf BIG}}`);
	write("bad-big.md", `${"x".repeat(1024 * 1024)}${bad}`);
	write("ok.j2", `[{{ x }}] ${raw("{{shell:printf J}}")}`);
	write("bad.j2", `${raw("{{shell:printf %s ")}{{ x }}${raw("}}")}`);
	write("inc.txt", "INC");
	write("open.txt", raw("{{shell:echo "));
	write("inc.sh", raw("{{shell:printf I}}"));
	write("data.json", '{"a":"{{shell:printf D}}"}');
	const command = (name: string, body: string) =>
		write(
			`commands/${name}.md`,
			`---\nname: ${name}\nparameters:\n  n:\n    default: d\n---\n${body}`,
		);
	command("ok", "[{{$n}}] {{shell:printf C}}");
	command("bad", "{{shell:printf %s {{$n}}}}");
	const skill = (name: string, body: string) =>
		write(
			`skills/${name}/SKILL.md`,
			`---\nname: ${name}\ndescription: d\n---\n${body}`,
		);
	skill("ok", "{{shell:printf K}}");
	write("skills/ok/reference/r.md", "{{shell:printf R}}");
	skill("bad", bad);
	skill("bad-reference", "text");
	write("skills/bad-reference/reference/r.md", bad);
	write("agents/ok.md", "---\nmodel: m\n---\n{{shell:printf A}}");
	write("agents/bad.md", bad);
});

afterEach(() => rmSync(marker, { force: true }));

afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("shell placeholders written in the template run", () => {
	const cases: [string, string, string, ShotputOverrides?][] = [
		["in the root", "a {{shell:printf 1}} b", "a 1 b"],
		["with space before the name", "{{ \n shell:printf 1}}", "1"],
		[
			"once per loop item",
			"{{#each context.l}}{{context.__loop.item}}{{shell:printf .}}{{/each}}",
			"p.q.",
		],
		[
			"only in the chosen branch",
			"{{#if context.x}}{{shell:printf 1}}{{else}}{{shell:printf 2}}{{/if}}",
			"1",
		],
		["beside a value", "{{context.x}}{{shell:printf 1}}{{context.x}}", "v1v"],
		["in raw Jinja text", `{{ x }}${raw("{{shell:printf 1}}")}`, "v1", jinja],
		[
			"in a Jinja loop",
			`{% for i in l %}{{ i }}${raw("{{shell:printf .}}")}{% endfor %}`,
			"p.q.",
			jinja,
		],
		[
			"in a Jinja template that is interpreted",
			`{% if not y %}${raw("{{shell:printf 1}}")}{% endif %}`,
			"1",
			jinja,
		],
		["in a Jinja include", '{% include "inc.sh" %}', "I", jinja],
		[
			"with an include tag that raw text shows",
			raw("{{shell:echo {% include x %}}}"),
			"{% include x %}",
			jinja,
		],
		[
			"across neighbouring raw text",
			`${raw("{{shell:printf ")}{# note #}${raw("1}}")}`,
			"1",
			jinja,
		],
		["in a Jinja file", "{{jinja:./ok.j2}}", "[v] J"],
		["in a Markdown file", "{{md:./ok.md}}", "ok a$$b"],
		["in a JSON file", "{{json:./data.json}}", '{\n  "a": "D"\n}'],
		["in a command", "{{command:ok n=v}}", "[v] C"],
		["in a subagent", "{{subagent:ok}}", "A"],
		[
			"in a skill and its references",
			"{{skill:ok:full}}",
			"## Skill: ok\n\n**Description:** d\n\nK\n\n## Skill References\n\n\n### Reference: r.md\n\nR",
		],
	];
	for (const [name, template, expected, more] of cases) {
		it(name, async () => {
			const context = { x: "v", y: "", l: ["p", "q"] };
			const out = await run(template, context, more);
			expect(out.error).toBeUndefined();
			expect(out.content).toBe(expected);
		});
	}

	it("in a file, a folder and a glob", async () => {
		const file = await run("{{./ok.md}}");
		expect(file.content).toEndWith("ok.md:\nok a$$b");
		for (const path of ["./agents", `${root}/agents/o*.md`]) {
			rmSync(join(root, "agents/bad.md"), { force: true });
			const out = await run(`{{${path}}}`);
			expect(out.content).toEndWith("ok.md:\n---\nmodel: m\n---\nA");
		}
		write("agents/bad.md", "{{shell:printf %s {{context.x}}}}");
	});

	it("in a file that is streamed because of its size", async () => {
		const out = await run("{{./big.md}}", {}, { maxPromptLength: 9_000_000 });
		expect(out.content).toEndWith("xxxBIG");
	});

	it("in one compiled template that runs twice at the same time", async () => {
		const template = "{{context.x}}{{shell:sleep 0.05; printf 1}}";
		const program = compileShotputTemplate(template, base());
		const outs = await Promise.all(
			["a", "b"].map((x) => program.with({ context: { x } }).run()),
		);
		expect(outs.map(({ content }) => content)).toEqual(["a1", "b1"]);
		const off = await program.with({ allowShell: false }).run();
		expect(off.content).toBe("{{shell:sleep 0.05; printf 1}}");
	});

	it("in one compiled Jinja template with shell on and off", async () => {
		const template = `{{ x }}${raw("{{shell:printf 1}}")}`;
		const program = compileShotputTemplate(template, { ...base(), ...jinja });
		const on = await program.with({ context: { x: "a" } }).run();
		expect(on.content).toBe("a1");
		const off = await program
			.with({ context: { x: "a" }, allowShell: false })
			.run();
		expect(off.content).toBe("a{{shell:printf 1}}");
	});
});

describe("a shell placeholder with something inserted fails the run", () => {
	const roots: [string, string, ShotputOverrides?][] = [
		["variable", "{{shell:printf %s {{context.x}}}}"],
		[
			"loop item",
			"{{#each context.l}}{{shell:echo {{context.__loop.item}}}}{{/each}}",
		],
		["file", "{{shell:printf %s {{./plain.md}}}}"],
		[
			"in a branch that is not taken",
			"{{#if context.no}}{{shell:echo {{context.x}}}}{{/if}}",
		],
		["Jinja expression", `${raw("{{shell:echo ")}{{ x }}${raw("}}")}`, jinja],
		[
			"Jinja tag",
			`${raw("{{shell:echo ")}{% if x %}1{% endif %}${raw("}}")}`,
			jinja,
		],
		[
			"Jinja include between two raw blocks",
			`${raw("{{shell:echo ")}{% include "inc.txt" %}${raw("}}")}`,
			jinja,
		],
		[
			"text after a Jinja include that leaves it open",
			`{% include "open.txt" %}${raw("INC}}")}`,
			jinja,
		],
	];
	for (const [name, placeholder, more] of roots) {
		const first =
			more === jinja ? raw("{{shell:touch @}}") : "{{shell:touch @}}";
		for (const x of ["v", ""]) {
			it(`${name}, value ${JSON.stringify(x)}, before any command`, async () => {
				const template = first.replace("@", marker) + placeholder;
				const out = await run(template, { x, l: [x] }, more);
				expectRefused(out.error);
				expect(out.content).toBeUndefined();
			});
		}
	}

	it("in a compiled template, and only while shell is on", async () => {
		const template = "{{shell:printf %s {{context.x}}}}";
		const program = compileShotputTemplate(template, base()).with({
			context: { x: "v" },
		});
		expectRefused((await program.run()).error);
		const off = await program.with({ allowShell: false }).run();
		expect(off.content).toBe("{{shell:printf %s v}}");
	});

	const included: [string, string][] = [
		["file", "{{./bad/one.md}}"],
		["large file", "{{./bad-big.md}}"],
		["folder", "{{./bad}}"],
		["glob", "{{@/bad/*.md}}"],
		["Markdown source", "{{md:./bad/one.md}}"],
		["Jinja file", "{{jinja:./bad.j2}}"],
		["skill", "{{skill:bad}}"],
		["skill reference", "{{skill:bad-reference:full}}"],
		["command", "{{command:bad n=v}}"],
		["subagent", "{{subagent:bad}}"],
	];
	for (const [name, template] of included) {
		it(`in an included ${name}, with run() and stream()`, async () => {
			const hooked: string[] = [];
			const program = shotput().with({
				...base(),
				template: template.replace("@", root),
				context: { x: "v" },
				maxPromptLength: 9_000_000,
				maxRetries: 3,
				retryDelay: 10_000,
				hooks: {
					postResolveSource: (result) => {
						hooked.push(result.content);
						return result;
					},
				},
			});
			expectRefused((await program.run()).error);
			const { stream, metadata } = await program.stream();
			const failed = metadata.catch((error: unknown) => error);
			const read = new Response(
				stream.pipeThrough(new TextEncoderStream()),
			).text();
			expectRefused(await read.catch((error: unknown) => error));
			expectRefused(await failed);
			expect(hooked).toEqual([]);
		});
	}

	it("a caller that reads only the stream gets the error once", async () => {
		const unhandled: unknown[] = [];
		const listen = (error: unknown) => unhandled.push(error);
		process.on("unhandledRejection", listen);
		const { stream } = await shotput()
			.with({ ...base(), template: "{{./bad/one.md}}", context: { x: "v" } })
			.stream();
		const read = new Response(stream.pipeThrough(new TextEncoderStream()));
		expectRefused(await read.text().catch((error: unknown) => error));
		await Bun.sleep(5);
		process.off("unhandledRejection", listen);
		expect(unhandled).toEqual([]);
	});

	it("starts no further command after an included file is refused", async () => {
		const template = `{{./bad/one.md}}{{shell:touch ${marker}}}`;
		const out = await run(template, { x: "v" }, { maxConcurrency: 1 });
		expectRefused(out.error);
	});

	it("in a macro", async () => {
		const macro = `{% macro m() %}${raw("{{shell:printf 1}}")}{% endmacro %}`;
		const out = await run(`${macro}{{ m() }}`, {}, jinja);
		expect(out.error?.name).toBe("PlaceholderError");
		expect(out.error?.message).toStartWith(
			'A shell placeholder inside the macro "m" is not supported.',
		);
		const off = { ...jinja, allowShell: false };
		expect((await run(`${macro}{{ m() }}`, {}, off)).content).toBe(
			"{{shell:printf 1}}",
		);
	});
});

describe("other shell text stays text and the run goes on", () => {
	const text = "{{shell:printf 1}}";
	const cases: [string, string, unknown, ShotputOverrides?][] = [
		["a value", "{{context.x}}", text],
		["a value with a path", "{{context.x}}", "{{shell:cat /a/*.md}}"],
		[
			"a value that names a function",
			"{{context.x}}",
			"{{shell:TemplateType.Function:a.js}}",
		],
		["a Jinja value", "{{ x }}", text, jinja],
		[
			"a string of a Jinja expression",
			"{% set s = '{{shell:printf 1}}' %}{{ s }}",
			text,
			jinja,
		],
	];
	for (const [name, template, x, more] of cases) {
		it(name, async () => {
			const out = await run(`${template} end`, { x }, more);
			expect(out.error).toBeUndefined();
			expect(out.content).toBe(`${x} end`);
		});
	}

	it("a value with the same text as a placeholder of the template", async () => {
		const out = await run("{{context.x}} {{shell:printf 1}}", { x: text });
		expect(out.content).toBe("{{shell:printf 1}} 1");
	});

	it("the output of a source, a function and a shell command", async () => {
		write(
			"fn.js",
			`export default (r, p, m, n) => ({ operationResults: "${text}", combinedRemainingCount: n });`,
		);
		const plugin: SourcePlugin = {
			name: "own",
			canContainTemplates: true,
			matches: (path) => path === "own",
			resolve: async ({ remainingLength }) => ({
				content: text,
				remainingLength,
			}),
		};
		const template = `{{own}} {{TemplateType.Function:${root}/fn.js}} {{shell:cat out.txt}}`;
		write("out.txt", text);
		const out = await run(
			template.replace("out.txt", join(root, "out.txt")),
			{},
			{
				allowFunctions: true,
				allowedFunctionPaths: [root],
				customSources: [plugin],
			},
		);
		expect(out.content).toBe(`${text} ${text} ${text}`);
	});

	it("output that names the match of a replacement does not run it again", async () => {
		const out = await run("{{shell:printf '[$&]'}}");
		expect(out.content).toBe("[$&]");
	});
});

describe("text beside a shell placeholder", () => {
	for (const x of [
		"{{",
		"{{own ",
		"{{context.q",
		"{{#if a",
		"{{#each context.l",
		"{{./near",
		"{{./near}",
	]) {
		it(`${JSON.stringify(x)} cannot take it in`, async () => {
			const asked: string[] = [];
			const plugin: SourcePlugin = {
				name: "own",
				canContainTemplates: true,
				matches: (path) => {
					if (path.startsWith("own")) asked.push(path);
					return path.startsWith("own");
				},
				resolve: async () => ({ content: "OWN", remainingLength: 0 }),
			};
			const more = { customSources: [plugin] };
			const out = await run("{{context.x}}{{shell:printf 1}} b", { x }, more);
			expect(out.content).toBe(`${x}1 b`);
			expect(asked).toEqual([]);
		});
	}

	it("text on both sides cannot take it in", async () => {
		const asked: string[] = [];
		const plugin: SourcePlugin = {
			name: "own",
			canContainTemplates: false,
			matches: (path) => {
				if (path.startsWith("own")) asked.push(path);
				return path.startsWith("own");
			},
			resolve: async () => ({ content: "OWN", remainingLength: 0 }),
		};
		const out = await run(
			"{{context.x}}{{shell:printf 1}}{{context.y}}",
			{ x: "{{own ", y: "}}" },
			{ customSources: [plugin], maxNestingDepth: 0 },
		);
		expect(out.content).toBe("{{own 1}}");
		expect(asked).toEqual([]);
	});

	it("other includes are looked for in the same folder as before", async () => {
		expect((await run("{{./sub/slash.md}}")).content).toEndWith(
			"near.md:\nTOP",
		);
		expect((await run("{{./sub/word.md}}")).content).toEndWith("NEAR");
	});
});

describe("everything outside the run sees the text of the template", () => {
	const placeholder = "{{shell:printf 1}}";

	it("hooks, the tokenizer and the metadata", async () => {
		const seen: string[] = [];
		const counted: string[] = [];
		const out = await run(
			"{{command:ok n=v}}",
			{},
			{
				tokenizer: (text) => {
					counted.push(text);
					return text.length;
				},
				hooks: {
					postResolveSource: (result) => {
						seen.push(
							result.path,
							result.content,
							String(result.metadata.length),
						);
						return result;
					},
				},
			},
		);
		expect(out.content).toBe("[v] C");
		expect(seen).toEqual([
			"command:ok n=v",
			"[v] {{shell:printf C}}",
			"22",
			"shell:printf C",
			"C",
			"1",
		]);
		expect(counted).toContain("[v] {{shell:printf C}}");
		expect(counted.join("")).not.toContain("\u001e");
		expect(out.metadata.resultMetadata?.map(({ path }) => path)).toEqual([
			"command:ok n=v",
			"shell:printf C",
		]);
	});

	it("a hook that changes the text beside it", async () => {
		const change = (edit: (text: string) => string) =>
			run(
				"{{command:ok n=v}}",
				{},
				{
					hooks: {
						postResolveSource: (result) =>
							result.path.startsWith("command:")
								? { ...result, content: edit(result.content) }
								: result,
					},
				},
			);
		expect((await change((text) => `${text}!`)).content).toBe("[v] C!");
		expect((await change((text) => text + text)).content).toBe(
			"[v] {{shell:printf C}}[v] {{shell:printf C}}",
		);
		expect((await change((text) => `${text}${placeholder}`)).content).toBe(
			`[v] C${placeholder}`,
		);
	});

	it("the compressor", async () => {
		const seen: string[] = [];
		const out = await run(
			"{{jinja:./ok.j2}}",
			{ x: "v" },
			{
				maxPromptLength: 30,
				compressor: (text) => {
					seen.push(text);
					return `<${text}>`;
				},
			},
		);
		expect(seen).toEqual(["[v] {{shell:printf J}}"]);
		expect(out.content).toBe("<[v] J>");
	});

	it("a size limit that cuts it in two", async () => {
		const out = await run("{{command:ok n=v}}", {}, { maxPromptLength: 10 });
		expect(out.content).toBe("[v] {{shel");
		const whole = await run("{{command:ok n=v}}", {}, { maxPromptLength: 23 });
		expect(whole.content).toBe("[v] C");
	});

	it("the output when it is not reached, also streamed and in the debug file", async () => {
		const debugFile = join(root, "debug.txt");
		const program = shotput().with({
			...base(),
			template: "a {{command:ok n=v}}",
			maxNestingDepth: 0,
			debug: true,
			debugFile,
		});
		expect((await program.run()).content).toBe("a [v] {{shell:printf C}}");
		expect(readFileSync(debugFile, "utf8")).toBe("a [v] {{shell:printf C}}");
		const pieces: string[] = [];
		const { stream } = await program.stream();
		for await (const piece of stream) pieces.push(piece);
		expect(pieces.join("")).toBe("a [v] {{shell:printf C}}");
	});
});

describe("resolveSubagent", () => {
	it("does not run shell placeholders", async () => {
		const { systemPrompt } = await resolveSubagent({
			...base(),
			subagentFile: join(root, "agents/ok.md"),
		});
		expect(systemPrompt).toBe("{{shell:printf A}}");
	});
});
