import { describe, expect, it } from "bun:test";
import { compileShotputTemplate, shotput } from "../../src";
import { filterNames } from "../../src/language/jinja/filters";

const run = (template: string, context: Record<string, unknown> = {}) =>
	shotput().templateSyntax("jinja2").template(template).context(context).run();

const text = async (template: string, context?: Record<string, unknown>) => {
	const { content, error } = await run(template, context);
	if (error) throw error;
	return content;
};

const message = async (template: string, context?: Record<string, unknown>) =>
	(await run(template, context)).error?.message;

describe("a tag that is not right fails the run", () => {
	it.each([
		["a{% do x.push(1) %}b", 'template:1: The tag "do" does not exist'],
		["\n{% nonsense %}", 'template:2: The tag "nonsense" does not exist'],
		["{% if a %}\nb", 'template:1: "if" does not end'],
		["{% if a %}b{% else %}c", 'template:1: "if" does not end'],
		["{% for a in b %}{% if a %}{% endif %}", 'template:1: "for" does not end'],
		["{% for a in b %}{% else %}", 'template:1: "for" does not end'],
		["{% set a %}b", 'template:1: "set" does not end'],
		["{% with a = 1 %}b", 'template:1: "with" does not end'],
		["{% macro m() %}b", 'template:1: "macro" does not end'],
		["{% call m() %}b", 'template:1: "call" does not end'],
		["{% filter upper %}b", 'template:1: "filter" does not end'],
		["a{% endif %}", 'template:1: "endif" has no tag here that it belongs to'],
		[
			"{% for a in b %}{% elif c %}{% endfor %}",
			'template:1: "elif" has no tag here that it belongs to',
		],
		[
			"{% if a %}{% else b %}{% endif %}",
			'template:1: "else" takes no text behind it',
		],
		["{% if a %}{% endif a %}", 'template:1: "endif" takes no text behind it'],
		[
			"{% include name %}",
			'template:1: "include" needs the name of a file in quotes',
		],
	])("%s", async (template, expected) => {
		expect(await message(template)).toBe(expected);
	});
});

describe("the text of a call tag", () => {
	const macro = "{% macro m(x='') %}[{{ x }}{{ caller() }}]{% endmacro %}";
	const silent = "{% macro n(x='') %}<{{ x }}>{% endmacro %}";
	const noCaller =
		'template:1: This macro has no "caller()" for the text of a call tag';

	it("goes to the macro of the tag, not to one in its arguments", async () => {
		expect(
			await text(`${macro}${silent}{% call m(n('a')) %}b{% endcall %}`),
		).toBe("[<a>b]");
	});

	it("goes to a macro that names it as an argument", async () => {
		const named =
			"{% macro m(caller=none) %}{{ caller() if caller else 'none' }}{% endmacro %}";
		expect(await text(`${named}{{ m() }}{% call m() %}b{% endcall %}`)).toBe(
			"noneb",
		);
	});

	it("is an error for a macro that does not print it", async () => {
		expect(await message(`${silent}{% call n(2) %}c{% endcall %}`)).toBe(
			noCaller,
		);
	});

	it("is an error for what is not a macro", async () => {
		expect(await message("{% call dict() %}c{% endcall %}")).toBe(
			"template:1: a function (dict) is not a macro",
		);
		expect(await message(`${macro}{% call m %}c{% endcall %}`)).toBe(
			'template:1: "call" needs a macro with ( )',
		);
	});
});

describe("a filter, method or format has a largest size", () => {
	const tooLarge =
		"template:1: A text or list can have at most 1000000 parts here";
	it.each([
		"{{ 'x'|center(1000001) }}",
		"{{ 'x'.center(1000001) }}",
		"{{ 'x'.ljust(1000001) }}",
		"{{ 'x'.rjust(1000001) }}",
		"{{ 'x'.zfill(1000001) }}",
		"{{ '%1000001d' % 1 }}",
		"{{ '%99999999999d' % 1 }}",
		"{{ '%600000d%600000d' % (1, 2) }}",
		"{{ '{:1000001}'.format(1) }}",
		"{{ '{0:600000}{0:600000}'.format(1) }}",
		"{{ 'x'|indent(1000001) }}",
		"{{ ('\n' * 2000)|indent(1000, blank=true) }}",
		"{{ [1]|batch(1000001, 0) }}",
		"{{ [1]|slice(1000001) }}",
		"{{ [1]|tojson(1000001) }}",
		"{{ [[1], [2]]|tojson(200000) }}",
		"{{ rows|tojson }}",
		"{{ range(2000)|join('x' * 1000) }}",
		"{{ ('x' * 1000).join('y' * 2000) }}",
	])("%s", async (template) => {
		const row = Array.from({ length: 1000 }, () => 1);
		const rows = Array.from({ length: 1000 }, () => row);
		expect(await message(template, { rows })).toBe(tooLarge);
	});

	it("reads a long text with many open names in one pass", async () => {
		const open = "%(".repeat(300_000);
		const start = performance.now();
		expect(await message("{{ open % {'a': 1} }}", { open })).toStartWith(
			'template:1: "%(" is not supported',
		);
		expect(performance.now() - start).toBeLessThan(5000);
	}, 60_000);
});

describe("arguments", () => {
	it.each([
		["{{ [1]|select('odd', x=1) }}", 'A test cannot take the argument "x"'],
		[
			"{{ 'a'|center(5, width=5) }}",
			'"center" cannot take the argument "width" here',
		],
		[
			"{{ 'a'|center(size=5) }}",
			'"center" cannot take the argument "size" here',
		],
		["{{ 'a'|replace('a') }}", '"replace" needs the argument "new"'],
		[
			"{{ 'a'|center(q) }}",
			'"center" does not work with a missing value for "width"',
		],
		["{{ 'a'.upper(1) }}", '"upper" takes at most 0 arguments'],
		[
			"{{ '%s%s'|format(1, a=2) }}",
			'"format" takes arguments with names or without, not both',
		],
		["{{ [1]|map(pw) }}", "There is no filter with this name"],
		["{{ [1]|select(pw) }}", "There is no test with this name"],
		["{{ '{0[secret]}'.format({}) }}", "A value for this text is missing"],
		["{{ '{secret}'.format() }}", "A value for this text is missing"],
		["{{ '%(secret)s' % {} }}", "A value for this text is missing"],
		["{{ '{x}'.format_map([1]) }}", '"format_map" needs a dict'],
		[
			"{{ [1]|map(attribute='a', x=1) }}",
			'"map" needs the name of a filter or attribute',
		],
		["{{ 1|int(0, 37) }}", '"int" needs a base from 2 to 36'],
		["{{ '%x' % 1.5 }}", '"x" needs a whole number'],
		["{{ '{:d}'.format(1.5) }}", '"d" needs a whole number'],
		["{{ '%.101f' % 1 }}", "A number can have at most 100 digits"],
		["{{ '%.101d' % 1 }}", "A number can have at most 100 digits"],
		["{{ '%.101e' % 1 }}", "A number can have at most 100 digits"],
		["{{ 1|round(101) }}", "A number can have at most 100 digits"],
		["{{ 1|round(-101, 'ceil') }}", "A number can have at most 100 digits"],
		["{{ huge|round(100, 'floor') }}", "This number is too large to round"],
		["{{ deep|tojson }}", "A value can have at most 100 levels"],
		["{{ '%s%s' % 'a' }}", "There are not enough values for this text"],
		["{{ q|int(3) }}", '"int" does not work with a missing value'],
	])("%s", async (template, expected) => {
		const deep: unknown[] = [];
		deep.push(deep);
		const context = { pw: "hunter2", huge: 1e300, deep };
		expect(await message(template, context)).toBe(`template:1: ${expected}`);
	});
});

it("tojson leaves out a missing value, and a bad date is null", async () => {
	const context = { v: { a: undefined, b: new Date(Number.NaN) } };
	expect(await text("{{ v|tojson }}", context)).toBe('{"b": null}');
});

it("writes all digits of a large number", async () => {
	expect(await text("{{ '%.1f' % 1e22 }}")).toBe("10000000000000000000000.0");
});

it("refuses a width before it puts that many zeros in groups", async () => {
	const times: number[] = [];
	for (let i = 0; i < 3; i++) {
		const start = performance.now();
		expect(await message("{{ '{:099999999,}'.format(1) }}")).toBe(
			"template:1: A text or list can have at most 1000000 parts here",
		);
		times.push(performance.now() - start);
	}
	// Without the check first, each run makes 25 million groups.
	expect(Math.min(...times)).toBeLessThan(100);
});

describe("set writes a key only on a namespace", () => {
	it.each([
		"{% set u.a = 7 %}",
		"{% set d = {} %}{% set d.a = 7 %}",
		"{% set d = dict(a=1) %}{% set d.a = 7 %}",
		"{% for x in [1] %}{% set loop.a = 7 %}{% endfor %}",
		"{% set d = namespace(u=u).u %}{% set d.a = 7 %}",
		"{% set b, u.a = 6, 7 %}",
		"{% set u.a %}7{% endset %}",
	])("%s", async (template) => {
		const context = { u: { a: 1 } };
		expect(await message(template, context)).toBe(
			'template:1: "a" can only be set on a namespace()',
		);
		expect(context).toEqual({ u: { a: 1 } });
	});

	it("a block sets one name or key", async () => {
		const template = "{% set n = namespace() %}{% set n.a, b %}7{% endset %}";
		expect(await message(template)).toBe(
			"template:1: A block set needs one name",
		);
	});

	it("names the key in an error about a block", async () => {
		const template =
			"{% set n = namespace() %}{% set n.a %}{% raw %}{{shell:date}}{% endraw %}{% endset %}";
		const { error } = await shotput()
			.templateSyntax("jinja2")
			.template(template)
			.allowShell(true)
			.run();
		expect(error?.message).toContain('inside the block set "n.a"');
	});

	it("a block finds its namespace in loop", async () => {
		const template =
			"{% for n in [ns, 1] %}{% if n == 1 %}{% set loop.previtem.a %}9{% endset %}{% endif %}{% endfor %}{{ ns.a }}";
		expect(await text(`{% set ns = namespace() %}${template}`)).toBe("9");
	});

	it("keeps the data that a namespace is made of", async () => {
		const context = { u: { a: 1 } };
		const template = "{% set n = namespace(u) %}{% set n.a = 7 %}{{ n.a }}";
		expect(await text(template, context)).toBe("7");
		expect(context).toEqual({ u: { a: 1 } });
	});
});

it("a template that is compiled before the run cannot include a file", () => {
	expect(() =>
		compileShotputTemplate("{% include 'a.j2' %}", {
			templateSyntax: "jinja2",
		}),
	).toThrow("does not support extends/import/include");
});

describe("only one function reads the keys of a value", () => {
	/** Any way to a key with one of these names beside `readKey` calls this. */
	const trap = () => {
		const read: string[] = [];
		const value = Object.create(null) as Record<string, unknown>;
		for (const name of ["constructor", "prototype", "__proto__"]) {
			Object.defineProperty(value, name, {
				configurable: true,
				enumerable: false,
				get: () => {
					read.push(name);
					return "hidden";
				},
			});
		}
		return { read, value };
	};
	const names = ["constructor", "prototype", "__proto__"];
	const paths = names.flatMap((name) => [name, `0.${name}`]);

	it("in every filter, whatever argument has the name", async () => {
		const used = new Set<string>();
		for (const filter of filterNames()) {
			for (const args of [
				"p",
				"'x', p",
				"1, 'x', p",
				"attribute=p",
				"false, p",
			]) {
				for (const p of paths) {
					const { read, value } = trap();
					const context = { p, v: value, list: [value, [value]] };
					for (const target of ["v", "list", "[v]"]) {
						const out = await run(
							`{{ ${target}|${filter}(${args})|list|join }}`,
							context,
						);
						if (!out.error) used.add(filter);
						expect(out.content ?? "").not.toContain("hidden");
					}
					expect([filter, args, read]).toEqual([filter, args, []]);
				}
			}
		}
		for (const name of [
			"map",
			"sort",
			"groupby",
			"join",
			"sum",
			"selectattr",
		]) {
			expect(used).toContain(name);
		}
	});

	it("in both formats, in the methods and in the tests", async () => {
		for (const p of names) {
			const { read, value } = trap();
			for (const expression of [
				`'{0.${p}}'.format(v)`,
				`'{0[${p}]}'.format(v)`,
				`'{x[0].${p}}'.format(x=[v])`,
				`'{x.${p}}'.format_map({'x': v})`,
				`'%(${p})s' % v`,
				`'%(${p})s'|format(v)`,
				"v.get(p)",
				"p in v",
				"v is eq v",
				"v|items|list",
				"v|tojson",
			]) {
				const out = await run(`{{ ${expression} }}`, { v: value, p });
				expect(out.content ?? "").not.toContain("hidden");
			}
			expect(read).toEqual([]);
		}
	});
});
