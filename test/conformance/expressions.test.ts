import { describe, expect, it } from "bun:test";
import { join } from "node:path";
import { shotput } from "../../src";

/** Group, expression, the text of CPython (null: refused), and its text by our
 * rules for printing and for missing keys when that is another one */
type Case = [string, string, string | null, (string | null)?];

interface Expressions {
	context: Record<string, unknown>;
	cases: Case[];
}

interface Difference {
	reason: string;
	/** Every case that differs for this reason, or a rule for it */
	covers: (
		expression: string,
		cpython: string | null,
		ours: string | null,
		printed: string | null,
	) => boolean;
}

const SCRIPT = join(import.meta.dir, "jinja2_expressions.py");
const { context, cases } = (await Bun.file(
	join(import.meta.dir, "expressions.json"),
).json()) as Expressions;

const only =
	(...expressions: string[]): Difference["covers"] =>
	(expression) =>
		expressions.includes(expression);

/** Every difference from CPython has to be on this list, and every entry of the
 * list has to be in use. */
const DIFFERENCES: Difference[] = [
	{
		reason:
			"true, false, none, whole decimals, lists and dicts print in the way of JavaScript",
		covers: (_, cpython, ours, printed) => cpython !== null && ours === printed,
	},
	{
		reason:
			"text that a filter or a format makes has true, none and 2.0 in the same way",
		covers: only(
			"none|upper",
			"[1,none,yes]|join('-')|length",
			"2.0|tojson",
			"'%s-%s' % (xs|first,none is none)",
			"'%s' % yes",
			"'%s' % none",
			"('%s|%s' % ((xs[-1]) / (1), q)) if (true or yes) else (d.k)",
		),
	},
	{
		reason: "no text is marked as safe, so escape changes it",
		covers: only("'<a>'|tojson|e", "'<a>'|safe|e"),
	},
	{
		reason: "a missing value is an empty text for a filter that makes a text",
		covers: only("q|truncate(5) is defined"),
	},
	{
		reason: "more than 100 decimals, and a base that no number has, are errors",
		covers: only("2.5|round(400)", "'9'|int(0,1)", "'9'|int(0,37)"),
	},
	{
		reason: "none has no items, as a missing value; it is not an error",
		covers: only("none|length", "none|list"),
	},
	{
		reason: "a list in ( ) is the same as one in [ ]",
		covers: only("'%s' % (1,2)"),
	},
	{
		reason: "these filters, tests and formats do not exist, so they are errors",
		covers: (expression, _cpython, ours) =>
			ours === null &&
			[
				"us|map('attr','name')|join(',')",
				"'upper' is filter",
				"'nope' is filter",
				"'odd' is test",
				"'nope' is test",
				"s is escaped",
				"'%c' % 'x'",
				"'%r' % s",
				"'%*d' % (5,3)",
				"'{!r}'.format(s)",
				"'{:{}}'.format(s,5)",
				"'{:>{w}}'.format(s,w=5)",
				"'{:c}'.format(65)",
			].includes(expression),
	},
	{
		reason: "a point in { } reads a key too, as it does outside of it",
		covers: only("'{0.k}'.format(d)", "'{x.k}'.format_map({'x':d})"),
	},
	{
		reason: "the name of a key cannot be missing",
		covers: only("us|map(attribute=q)|join('-')"),
	},
	{
		reason: "a key of a missing value is missing too, not an error",
		covers: (_, cpython, ours, printed) => cpython === null && ours === printed,
	},
	{
		reason: "a text and a list have the length of JavaScript as a key",
		covers: only("s.length", "xs.length"),
	},
	{
		reason: "a key of a dict comes before a method with its name",
		covers: only("keys.items == 1"),
	},
	{
		reason: "brackets without a place, and `if` as a name, are an error",
		covers: only("s[]", "if"),
	},
	{
		reason: "2.0 is a place in a list, it is the same number as 2",
		covers: only("xs[2 / 1]"),
	},
	{
		reason: "`if` can follow a test without an argument",
		covers: only("a is defined if b"),
	},
	{
		reason: "the inner names of Python show nothing, or are an error in { }",
		covers: (expression, _cpython, ours) =>
			expression.includes("__class__") && (ours === "" || ours === null),
	},
	{
		reason: "a written name that no value shows is an error",
		covers: (expression, _cpython, ours) =>
			/constructor|prototype|__proto__/.test(expression) && ours === null,
	},
];

const render = async (expression: string): Promise<string | null> => {
	const out = await shotput()
		.templateSyntax("jinja2")
		.template(`{{ ${expression} }}`)
		.context(structuredClone(context))
		.run();
	return out.error ? null : (out.content ?? "");
};

describe("expressions against CPython Jinja2", () => {
	it("gives the text of CPython, but for the named differences", async () => {
		const unused = new Set(DIFFERENCES);
		const wrong: string[] = [];
		for (const [group, expression, cpython, shown = cpython] of cases) {
			const ours = await render(expression);
			if (ours === cpython) continue;
			const known = DIFFERENCES.find(({ covers }) =>
				covers(expression, cpython, ours, shown),
			);
			if (known) unused.delete(known);
			else {
				wrong.push(
					`${group}: ${expression}: expected ${JSON.stringify(cpython)}, received ${JSON.stringify(ours)}`,
				);
			}
		}
		expect(wrong).toEqual([]);
		expect([...unused].map(({ reason }) => reason)).toEqual([]);
	}, 60_000);

	it.skipIf(process.env["SHOTPUT_CONFORMANCE_STRICT"] !== "1")(
		"has the cases that CPython gives now",
		async () => {
			const proc = Bun.spawn(
				["uv", "run", "--with", "jinja2", SCRIPT, "--stdout"],
				{ stdout: "pipe", stderr: "inherit" },
			);
			const live = (await new Response(proc.stdout).json()) as Expressions;
			expect(await proc.exited).toBe(0);
			expect(live).toEqual({ context, cases });
		},
		60_000,
	);
});
