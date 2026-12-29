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
});
