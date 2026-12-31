import { describe, expect, it } from "bun:test";
import { shotput } from "../../src";

async function renderJinja(
	template: string,
	context: Record<string, unknown> = {},
): Promise<string> {
	const res = await shotput()
		.templateSyntax("jinja2")
		.template(template)
		.context(context)
		.run();
	if (res.error) throw res.error;
	return res.content ?? "";
}

describe("jinja2 phase 1 extensions", () => {
	it("supports whitespace control on statements, outputs, comments, and raw blocks", async () => {
		expect(await renderJinja("A  {%- if true -%}  B  {%- endif -%}  C")).toBe(
			"ABC",
		);
		expect(await renderJinja("X  {{- v -}}  {#- c -#}  Y", { v: "ok" })).toBe(
			"XokY",
		);
		expect(
			await renderJinja("1  {%- raw -%}  {{ x }}  {%- endraw -%}  2"),
		).toBe("1{{ x }}2");
	});

	it("supports block set with optional filter chain", async () => {
		expect(
			await renderJinja(
				"{% set s | trim | upper %}  hi {{ name }}  {% endset %}[{{ s }}]",
				{ name: "alice" },
			),
		).toBe("[HI ALICE]");
	});

	it("supports namespace() mutation across loop iterations", async () => {
		expect(
			await renderJinja(
				"{% set ns = namespace(sum=0, last='') %}{% for x in items %}{% set ns.sum = ns.sum + x %}{% set ns.last = x %}{% endfor %}{{ ns.sum }}/{{ ns.last }}",
				{ items: [3, 5, 7] },
			),
		).toBe("15/7");
	});

	it("supports for-if filtering and full loop.* metadata", async () => {
		expect(
			await renderJinja(
				"{% for n in nums if n > 1 %}{{ loop.index }}/{{ loop.length }}:{{ n }}({{ loop.revindex }},{{ loop.revindex0 }},{{ loop.cycle('L', 'R') }},{{ loop.previtem | default('none') }},{{ loop.nextitem | default('none') }});{% endfor %}",
				{ nums: [1, 2, 3, 4] },
			),
		).toBe("1/3:2(3,2,L,none,3);2/3:3(2,1,R,2,4);3/3:4(1,0,L,3,none);");
	});

	it("supports break and continue inside for loops", async () => {
		expect(
			await renderJinja(
				"{% for n in nums %}{% if n == 2 %}{% continue %}{% endif %}{% if n == 4 %}{% break %}{% endif %}{{ n }}{% endfor %}",
				{ nums: [1, 2, 3, 4, 5] },
			),
		).toBe("13");
	});

	it("supports filter blocks and macro default args with call blocks", async () => {
		expect(
			await renderJinja("{% filter trim | lower %}  HELLO  {% endfilter %}"),
		).toBe("hello");
		expect(
			await renderJinja(
				"{% macro card(title, tag='section') %}<{{ tag }}>{{ title }}:{{ caller() }}</{{ tag }}>{% endmacro %}{% call card('Note') %}text{% endcall %}",
			),
		).toBe("<section>Note:text</section>");
		expect(
			await renderJinja(
				"{% macro each(xs) %}{% for v in xs %}{{ caller(v) }}{% endfor %}{% endmacro %}{% call(item) each(xs) %}({{ item }}){% endcall %}",
				{ xs: ["a", "b"] },
			),
		).toBe("(a)(b)");
	});

	it("preserves Jinja2 scoping across if/elif/else, for, and with without TDZ", async () => {
		// set inside if updates outer binding
		expect(
			await renderJinja(
				"{% set g = 'Hello' %}{% if vip %}{% set g = 'Dear' %}{% endif %}{{ g }}",
				{ vip: true },
			),
		).toBe("Dear");
		expect(
			await renderJinja(
				"{% set g = 'Hello' %}{% if vip %}{% set g = 'Dear' %}{% endif %}{{ g }}",
				{ vip: false },
			),
		).toBe("Hello");
		// set created only inside if is visible after endif
		expect(
			await renderJinja("{% if ok %}{% set y = 1 %}{% endif %}[{{ y }}]", {
				ok: true,
			}),
		).toBe("[1]");
		expect(
			await renderJinja("{% if ok %}{% set y = 1 %}{% endif %}[{{ y }}]", {
				ok: false,
			}),
		).toBe("[]");
		// macro defined inside if is callable after endif
		expect(
			await renderJinja(
				"{% if vip %}{% macro g(a) %}[{{ a }}]{% endmacro %}{% endif %}{{ g(2) }}",
				{ vip: true },
			),
		).toBe("[2]");
		// self-referential set in if/for/with does not trigger JS TDZ
		expect(
			await renderJinja(
				"{% set y = 1 %}{% if ok %}{% set y = y + 1 %}{% endif %}{{ y }}",
				{ ok: true },
			),
		).toBe("2");
		expect(
			await renderJinja(
				"{% set y = 1 %}{% for x in xs %}{% set y = y + x %}{{ y }},{% endfor %}{{ y }}",
				{ xs: [2, 3] },
			),
		).toBe("3,4,1");
		expect(
			await renderJinja(
				"{% set y = 10 %}{% with y = y + 5 %}{{ y }}{% endwith %}:{{ y }}",
			),
		).toBe("15:10");
		expect(
			await renderJinja(
				"{% set y = 10 %}{% with a = 1 %}{% set y = y + a %}{{ y }}{% endwith %}:{{ y }}",
			),
		).toBe("11:10");
	});

	it("tracks loop references inside with assignments, call expressions, and filter args", async () => {
		expect(
			await renderJinja(
				"{% for i in xs %}{% with k = loop.index %}{{ k }}:{{ i }};{% endwith %}{% endfor %}",
				{ xs: ["a", "b"] },
			),
		).toBe("1:a;2:b;");
		expect(
			await renderJinja(
				"{% macro wrap(n) %}[{{ n }}:{{ caller() }}]{% endmacro %}{% for i in xs %}{% call wrap(loop.index) %}{{ i }}{% endcall %}{% endfor %}",
				{ xs: ["x", "y"] },
			),
		).toBe("[1:x][2:y]");
		expect(
			await renderJinja(
				"{% for i in xs %}{% filter default(loop.index) %}{{ i }}{% endfilter %},{% endfor %}",
				{ xs: ["", "ok"] },
			),
		).toBe("1,ok,");
	});

	it("prefers context values over JS globals and namespace helper", async () => {
		expect(
			await renderJinja("{{ Date }}|{{ Error }}|{{ namespace }}|{{ Object }}", {
				Date: "29 December",
				Error: "none",
				namespace: "prod",
				Object: "item",
			}),
		).toBe("29 December|none|prod|item");
	});

	it("compiles leading not and preserves keywords inside string literals", async () => {
		expect(
			await renderJinja(
				"{% if not no %}{% set s %}yes{% endset %}{{ s }}{% endif %}",
				{ no: false },
			),
		).toBe("yes");
		expect(
			await renderJinja(
				"{% for x in xs %}{{ x }}{% if not loop.last %}, {% endif %}{% endfor %}",
				{ xs: ["a", "b", "c"] },
			),
		).toBe("a, b, c");
		expect(
			await renderJinja("{{ a + ' and ' + b + ' or not none' }}", {
				a: "one",
				b: "two",
			}),
		).toBe("one and two or not none");
	});

	it("blocks access to constructor, __proto__, prototype, and JS globals", async () => {
		expect(await renderJinja("{{ constructor }}")).toBe("");
		expect(await renderJinja("{{ __proto__ }}")).toBe("");
		expect(await renderJinja("{{ prototype }}")).toBe("");
		expect(await renderJinja("{{ process }}")).toBe("");
		expect(await renderJinja("{{ globalThis }}")).toBe("");
		expect(await renderJinja("{{ Function }}")).toBe("");
		expect(await renderJinja("{{ Date }}")).toBe("");
		expect(await renderJinja("{{ ''.constructor }}")).toBe("");
		expect(await renderJinja("{{ ''['constructor'] }}")).toBe("");
		expect(await renderJinja("{{ user.__proto__ }}", { user: { a: 1 } })).toBe(
			"",
		);
		expect(
			await renderJinja("{{ user[k] }}", {
				user: { a: 1 },
				k: "constructor",
			}),
		).toBe("");
		expect(await renderJinja("{{ 'abc'.constructor }}", {})).toBe("");
		expect(
			await renderJinja(
				"{% set ns = namespace() %}{% set ns.__proto__ = 'bad' %}{{ ns.__proto__ }}",
			),
		).toBe("");
	});
});
