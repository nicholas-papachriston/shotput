import { describe, expect, it } from "bun:test";
import { shotput } from "../../src";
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
		"{{ range(2000)|join('x' * 1000) }}",
		"{{ ('x' * 1000).join('y' * 2000) }}",
	])("%s", async (template) => {
		expect(await message(template)).toBe(tooLarge);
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
		["{{ [1]|map('nope') }}", 'There is no filter "nope"'],
		["{{ [1]|select('nope') }}", 'There is no test "nope"'],
		["{{ '%s%s' % 'a' }}", "There are not enough values for this text"],
		["{{ q|int(3) }}", '"int" does not work with a missing value'],
	])("%s", async (template, expected) => {
		expect(await message(template)).toBe(`template:1: ${expected}`);
	});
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
