import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import {
	existsSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ShotputOverrides } from "../../src/builder/base";
import { compileShotputTemplate, shotput } from "../../src/index";

const CONFORMANCE = join(import.meta.dir, "../conformance");

let root = "";
let marker = "";

const raw = (text: string): string => `{% raw %}${text}{% endraw %}`;

/** Not an expression, so the template cannot be compiled. It prints nothing. */
const NOT_COMPILED = "{{ 1 +* 2 }}";

const renderers: [string, string][] = [
	["compiled", ""],
	["interpreted", NOT_COMPILED],
];

const settings = (): ShotputOverrides => ({
	templateDir: root,
	responseDir: join(root, "responses"),
	allowedBasePaths: [root],
	templateSyntax: "jinja2",
	allowShell: true,
	allowHttp: false,
	maxRetries: 0,
});

const run = (
	template: string,
	context: Record<string, unknown> = {},
	more: ShotputOverrides = {},
) =>
	shotput()
		.with({ ...settings(), template, context, ...more })
		.run();

beforeAll(() => {
	root = realpathSync(mkdtempSync(join(tmpdir(), "test-temp-caught-")));
	marker = join(root, "marker");
	writeFileSync(join(root, "a.txt"), "FILE A");
});

afterAll(() => {
	rmSync(root, { recursive: true, force: true });
});

const WRAP = "{% macro w() %}<{{ caller() }}>{% endmacro %}";
const PLAIN = "{% macro p() %}<>{% endmacro %}";

for (const [renderer, extra] of renderers) {
	describe(`a shell placeholder in caught text, ${renderer}`, () => {
		const touch = (): string => raw(`{{shell:touch ${marker}}}`);
		const cases: [string, () => string, string][] = [
			[
				"macro",
				() => `{% macro m() %}${touch()}{% endmacro %}{{ m() }}`,
				'the macro "m"',
			],
			[
				"block set",
				() => `{% set s %}${touch()}{% endset %}{{ s }}`,
				'the block set "s"',
			],
			[
				"block set with a filter",
				() => `{% set s | trim %}${touch()}{% endset %}{{ s }}`,
				'the block set "s"',
			],
			[
				"filter",
				() => `{% filter trim %}${touch()}{% endfilter %}`,
				"a filter block",
			],
			[
				"call",
				() => `${WRAP}{% call w() %}${touch()}{% endcall %}`,
				"a call block",
			],
			[
				"call without caller()",
				() => `${PLAIN}{% call p() %}${touch()}{% endcall %}`,
				"a call block",
			],
			[
				"unused block set",
				() => `{% set s %}${touch()}{% endset %}`,
				'the block set "s"',
			],
			[
				"loop in a filter",
				() =>
					`{% filter trim %}{% for i in [1] %}${touch()}{% endfor %}{% endfilter %}`,
				"a filter block",
			],
			[
				"condition in a block set",
				() => `{% set s %}{% if no %}${touch()}{% endif %}{% endset %}`,
				'the block set "s"',
			],
			[
				"filter in a macro",
				() =>
					`{% macro m() %}{% filter trim %}x{% endfilter %}${touch()}{% endmacro %}`,
				'the macro "m"',
			],
			[
				"block without an end",
				() => `{% filter trim %}${touch()}`,
				"a filter block",
			],
		];
		for (const [name, template, block] of cases) {
			it(`fails the run: ${name}`, async () => {
				const out = await run(template() + extra);
				expect(out.error?.name).toBe("PlaceholderError");
				expect(out.error?.message).toStartWith(
					`A shell placeholder inside ${block} is not supported. Move it out of the block.`,
				);
				expect(existsSync(marker)).toBe(false);
			});
		}

		it("fails the run when a value stands in it", async () => {
			const text = raw("{{shell:printf ") + "{{ x }}" + raw("}}");
			for (const template of [
				`{% set s %}${text}{% endset %}{{ s }}`,
				`{% filter trim %}${text}{% endfilter %}`,
				`${WRAP}{% call w() %}${text}{% endcall %}`,
			]) {
				const out = await run(template + extra, { x: "1" });
				expect(out.error?.name).toBe("PlaceholderError");
			}
		});

		it("fails the run when a block stands in it", async () => {
			const start = raw("{{shell:printf ");
			for (const block of [
				"{% filter trim %}1{% endfilter %}",
				"{% set s %}1{% endset %}",
				`{% call w() %}1{% endcall %}`,
			]) {
				const out = await run(WRAP + start + block + raw("}}") + extra);
				expect(out.error?.name).toBe("PlaceholderError");
			}
		});

		it("a sqlite placeholder fails the run too", async () => {
			const query = raw("{{sqlite://a.db/query:SELECT 1}}");
			const template = `{% filter trim %}${query}{% endfilter %}${extra}`;
			const out = await run(template, {}, { sqlite: true });
			expect(out.error?.message).toStartWith(
				"A sqlite placeholder inside a filter block is not supported.",
			);
		});

		it("runs before, between and after the blocks", async () => {
			const shell = (text: string) => raw(`{{shell:printf ${text}}}`);
			const out = await run(
				`${shell("1")}{% set s %}a{% endset %}${shell("2")}{% filter upper %}b{% endfilter %}${shell("3")}${WRAP}{% call w() %}c{% endcall %}${shell("4")}{{ s }}${extra}`,
			);
			expect(out.error).toBeUndefined();
			expect(out.content).toBe("12B3<c>4a");
		});

		it("is only text while shell is off", async () => {
			const template = `{% filter trim %}${raw("{{shell:printf 1}}")}{% endfilter %}`;
			const out = await run(template + extra, {}, { allowShell: false });
			expect(out.content).toBe("{{shell:printf 1}}");
		});
	});

	describe(`values in caught text stay text, ${renderer}`, () => {
		const values = ["{{./a.txt}}", "{{shell:printf 1}}", "{{context.y}}"];
		const templates: [string, string, (x: string) => string][] = [
			["filter", "{% filter trim %} {{ x }} {% endfilter %}", (x) => x],
			["block set", "{% set s %}{{ x }}{% endset %}{{ s }}", (x) => x],
			["call", `${WRAP}{% call w() %}{{ x }}{% endcall %}`, (x) => `<${x}>`],
			[
				"caller with a parameter",
				"{% macro e(v) %}{{ caller(v) }}{% endmacro %}{% call(i) e(x) %}{{ i }}{% endcall %}",
				(x) => x,
			],
			[
				"filter in a call in a filter",
				`${WRAP}{% filter trim %}{% call w() %}{% filter trim %}{{ x }}{% endfilter %}{% endcall %}{% endfilter %}`,
				(x) => `<${x}>`,
			],
			["a filter argument", "{% filter default(x) %}{% endfilter %}", (x) => x],
			[
				"a macro called by a call block",
				"{% macro m(v) %}{{ v }}{% endmacro %}{% call m(x) %}{% endcall %}",
				(x) => x,
			],
		];
		for (const [name, template, expected] of templates) {
			it(name, async () => {
				for (const x of values) {
					const out = await run(template + extra, { x, y: "Y" });
					expect(out.error).toBeUndefined();
					expect(out.content).toBe(expected(x));
				}
			});
		}

		it("a value that a filter completes", async () => {
			const template = `{% filter lower %}{{ x }}{% endfilter %}${extra}`;
			const out = await run(template, { x: "{{./A.TXT}}" });
			expect(out.content).toBe("{{./a.txt}}");
		});

		it("filters see the real text of a value", async () => {
			const x = "{{./a.txt}}";
			const out = await run(
				`{% set s %}{{ x }}{% endset %}{{ s | length }} {{ s | upper }} {% filter length %}{{ x }}{% endfilter %} ${WRAP}{% set c %}{% call w() %}{{ x }}{% endcall %}{% endset %}{{ c | length }}${extra}`,
				{ x },
			);
			expect(out.content).toBe("11 {{./A.TXT}} 11 13");
		});

		it("text of the template in a caught block stays text too", async () => {
			const file = raw("{{./a.txt}}");
			const out = await run(
				`${file} {% set s %}${file}{% endset %}{{ s }} {% filter trim %}${file}{% endfilter %} ${WRAP}{% call w() %}${file}{% endcall %}${extra}`,
			);
			expect(out.content).toContain("FILE A");
			expect(out.content).toEndWith(" {{./a.txt}} {{./a.txt}} <{{./a.txt}}>");
		});
	});

	describe(`blocks, ${renderer}`, () => {
		const cases: [string, string, Record<string, unknown>, string][] = [
			[
				"continue in a filter block keeps the text before it",
				"{% for n in xs %}{{ n }}{% filter upper %}{% if n == 2 %}{% continue %}{% endif %}x{% endfilter %}{% endfor %}",
				{ xs: [1, 2, 3] },
				"1X23X",
			],
			[
				"break in a block set keeps the text before it",
				"{% for n in xs %}{{ n }}{% set s %}{% if n == 2 %}{% break %}{% endif %}x{% endset %}{{ s }}{% endfor %}",
				{ xs: [1, 2, 3] },
				"1x2",
			],
		];
		for (const [name, template, context, expected] of cases) {
			it(name, async () => {
				const out = await run(template + extra, context);
				expect(out.content).toBe(expected);
			});
		}
	});

	describe(`an error of the author fails the run, ${renderer}`, () => {
		const outside = "stands outside of a loop.";
		const cases: [string, string][] = [
			["{% break %}after", outside],
			["a{% continue %}tail", outside],
			["{% for i in [1] %}x{% endfor %}{% break %}", outside],
			["{% for i in [] %}{% else %}{% break %}{% endfor %}", outside],
			[
				"{% for i in [1] %}{% macro m() %}{% break %}{% endmacro %}{% endfor %}",
				outside,
			],
			[
				`${WRAP}{% for i in [1] %}{% call w() %}{% continue %}{% endcall %}{% endfor %}`,
				outside,
			],
			["{{ `x${n}` }}", "A template string is not supported"],
			[
				"{% if no %}{{ [`x`] }}{% endif %}",
				"A template string is not supported",
			],
		];
		for (const [template, message] of cases) {
			it(template, async () => {
				const out = await run(template + extra, { n: 1 });
				expect(out.content).toBeUndefined();
				expect(out.error?.name).toBe("JinjaTemplateError");
				expect(out.error?.message).toContain(message);
			});
		}

		it("not for a break after a macro or a backtick in a text", async () => {
			const out = await run(
				`{% for i in [1, 2] %}{% macro m() %}x{% endmacro %}{{ m() }}{{ "\`" }}{% break %}{% endfor %}${extra}`,
			);
			expect(out.content).toBe("x`");
		});
	});

	describe(`a name comes from the context, ${renderer}`, () => {
		const cases: [string, string][] = [
			["{{ process }}", ""],
			["{{ Date }}", "today"],
			["{{ constructor }}", ""],
			["{{ u.constructor }}", ""],
			["{{ u.a }}", "1"],
		];
		for (const [template, expected] of cases) {
			it(template, async () => {
				const context = { u: { a: 1 }, Date: "today" };
				const out = await run(template + extra, context);
				expect(out.content).toBe(expected);
			});
		}
	});

	describe(`operators and names, ${renderer}`, () => {
		const cases: [string, string][] = [
			["{{ no | default('||') }}", "||"],
			["{{ '||' | upper }}", "||"],
			["{{ (no || 'a') | upper }}", "A"],
			["{{ no | default(no || 'd') | upper }}", "D"],
			["{{ no || 'd' }}", "d"],
			["{{ u.or + 1 }}", "3"],
			["{{ {or: 1}.or }}", "1"],
			["{{ {and: 1, not: 2}.not }}", "2"],
			["{{ u?.or }}", "2"],
			["{{ no ?? 'd' }}", "d"],
			["{% if not u?.or %}y{% else %}n{% endif %}", "n"],
			["{% if not no ?? 'd' %}y{% else %}n{% endif %}", "n"],
			[
				"{% macro b() %}B{% endmacro %}{% macro v(x) %}{{ x }}{{ caller() }}{% endmacro %}{% call v(b()) %}C{% endcall %}",
				"BC",
			],
		];
		for (const [template, expected] of cases) {
			it(template, async () => {
				const out = await run(template + extra, { u: { or: 2 } });
				expect(out.error).toBeUndefined();
				expect(out.content).toBe(expected);
			});
		}
	});

	describe(`the output of CPython Jinja2, ${renderer}`, () => {
		const read = (file: string) =>
			JSON.parse(readFileSync(join(CONFORMANCE, file), "utf8"));
		const expected: Record<string, string> = read("expected.json");
		for (const suite of ["core", "phase1_core"]) {
			for (const { name, template, context } of read(`fixtures/${suite}.json`)
				.cases) {
				it(`${suite}: ${name}`, async () => {
					const out = await run(template + extra, context);
					expect(out.error).toBeUndefined();
					expect(out.content).toBe(expected[`${suite}:${name}`] ?? "missing");
				});
			}
		}
	});
}

it("a compiled template refuses and holds in the same way", async () => {
	const compile = (template: string) =>
		compileShotputTemplate(template, settings());
	const refused = await compile(
		`{% filter trim %}${raw("{{shell:printf 1}}")}{% endfilter %}`,
	).run();
	expect(refused.error?.name).toBe("PlaceholderError");
	const held = await compile("{% filter trim %}{{ x }}{% endfilter %}")
		.with({ context: { x: "{{./a.txt}}" } })
		.run();
	expect(held.content).toBe("{{./a.txt}}");
});
