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

describe("jinja2 phase 3 stdlib filters, tests, and expressions", () => {
	it("supports filter kwargs (sort attribute/reverse, default boolean, tojson)", async () => {
		expect(
			await renderJinja(
				"{{ items | sort(attribute='n', reverse=true) | map(attribute='n') | join(',') }}",
				{ items: [{ n: "b" }, { n: "a" }, { n: "c" }] },
			),
		).toBe("c,b,a");
		expect(
			await renderJinja("{{ flag | default('off', true) }}", { flag: false }),
		).toBe("off");
		expect(await renderJinja("{{ data | tojson }}", { data: { a: 1 } })).toBe(
			'{"a":1}',
		);
	});

	it("supports select, reject, slice, and center filters", async () => {
		expect(
			await renderJinja("{{ nums | select('even') | join(',') }}", {
				nums: [1, 2, 3, 4],
			}),
		).toBe("2,4");
		expect(
			await renderJinja("{{ nums | reject('odd') | join(',') }}", {
				nums: [1, 2, 3, 4],
			}),
		).toBe("2,4");
		expect(
			await renderJinja(
				"{% for col in nums | slice(2) %}[{{ col | join(',') }}]{% endfor %}",
				{ nums: [1, 2, 3, 4, 5] },
			),
		).toBe("[1,2,3][4,5]");
		expect(await renderJinja("[{{ 'hi' | center(6) }}]")).toBe("[  hi  ]");
	});

	it("supports ~, inline ternary, in/not in, slicing, and dict/string methods", async () => {
		expect(await renderJinja("{{ a ~ '-' ~ b }}", { a: "foo", b: "bar" })).toBe(
			"foo-bar",
		);
		expect(
			await renderJinja("{{ 'big' if n > 5 else 'small' }}", { n: 3 }),
		).toBe("small");
		expect(
			await renderJinja("{% if 'k' in obj and 'z' not in obj %}ok{% endif %}", {
				obj: { k: 1 },
			}),
		).toBe("ok");
		expect(
			await renderJinja("{{ xs[-2:] | join(',') }}:{{ xs[::-1] | join('') }}", {
				xs: ["a", "b", "c", "d"],
			}),
		).toBe("c,d:dcba");
		expect(
			await renderJinja(
				"{{ obj.keys() | join(',') }}|{{ obj.values() | join(',') }}",
				{
					obj: { p: 1, q: 2 },
				},
			),
		).toBe("p,q|1,2");
	});
});
