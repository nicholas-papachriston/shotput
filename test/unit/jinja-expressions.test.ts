import { describe, expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { shotput } from "../../src/index";

const run = (template: string, context: Record<string, unknown> = {}) =>
	shotput().templateSyntax("jinja2").template(template).context(context).run();

const text = async (
	template: string,
	context: Record<string, unknown> = {},
): Promise<string | undefined> => {
	const out = await run(template, context);
	expect(out.error).toBeUndefined();
	return out.content;
};

const failure = async (
	template: string,
	context: Record<string, unknown> = {},
): Promise<string | undefined> => {
	const out = await run(template, context);
	expect(out.content).toBeUndefined();
	return out.error?.message;
};

const value = (expression: string, context: Record<string, unknown> = {}) =>
	text(`{{ ${expression} }}`, context);

describe("order of the operators", () => {
	it.each([
		["1 + 2 * 3", "7"],
		["2 ** 3 ** 2", "64"],
		["-2 ** 2", "4"],
		["7 // 2 * 2 + 7 % 2", "7"],
		["1 ~ 2 * 3", "16"],
		["'a' ~ 'b' == 'ab' and 'yes'", "yes"],
		["not 1 == 2 and 'yes'", "yes"],
		["1 or 0 and 0", "1"],
		["'a' if 0 else 'b' if 0 else 'c'", "c"],
		["'x' ~ 'y'|upper", "xY"],
		["8 is divisibleby 2 + 5", "6"],
	])("%s", async (expression, expected) => {
		expect(await value(expression)).toBe(expected);
	});

	it("gives no order to a number that is none", async () => {
		const template = "{{ n > 1 }}{{ n < 1 }}{{ n == n }}{{ i <= i }}";
		const numbers = { n: Number.NaN, i: Number.POSITIVE_INFINITY };
		expect(await text(template, numbers)).toBe("falsefalsefalsetrue");
	});

	it("reads a value in a chain of comparisons once", async () => {
		let calls = 0;
		const next = () => ++calls;
		expect(await value("'in' if 0 < next() < 5 else 'out'", { next })).toBe(
			"in",
		);
		expect(calls).toBe(1);
	});

	it("reads only the side that it needs", async () => {
		let calls = 0;
		const next = () => ++calls;
		const template =
			"{{ 0 and next() }}{{ 1 or next() }}{{ 2 if 1 else next() }}";
		expect(await text(template, { next })).toBe("012");
		expect(calls).toBe(0);
	});
});

describe("values", () => {
	it.each([
		["-7 // 2", "-4"],
		["-7 % 3", "2"],
		["7 % -3", "-2"],
		["'ab' + 'cd'", "abcd"],
		["([1] + [2])[1]", "2"],
		["'ab' * 2", "abab"],
		["'yes' if [1, {'a': 2}] == [1, {'a': 2}]", "yes"],
		["'no' if '1' == 1 else 'other'", "other"],
		["'empty' if not {} and not [] else 'full'", "empty"],
		["[1, 2, 3][-1]", "3"],
		["'hello'[1:3]", "el"],
		["'hello'[::-1]", "olleh"],
		["{'a': {'b': 2}}.a.b", "2"],
		["'}}' ~ '%}'", "}}%}"],
		["'it\\'s' 'x'", "it'sx"],
		["2 in [1, 2] and 'k' in {'k': 1} and 'b' in 'abc' and 'yes'", "yes"],
		["'yes' if 3 not in [1, 2]", "yes"],
		["range(1, 4)[2]", "3"],
	])("%s", async (expression, expected) => {
		expect(await value(expression)).toBe(expected);
	});

	it("keeps words of an expression in a text as they are", async () => {
		const words = "a and b or not c is d if e in f | g";
		expect(await value(`'${words}'`)).toBe(words);
	});

	it("does not read a value as an expression", async () => {
		expect(await value("x ~ y", { x: "1 + 1", y: "');throw 1;('" })).toBe(
			"1 + 1');throw 1;('",
		);
	});

	it("gives values with a name to a macro", async () => {
		const macro = "{% macro m(a, b='B') %}{{ a }}{{ b }}{% endmacro %}";
		expect(await text(`${macro}{{ m(b=1, a=2) }}{{ m(a=3) }}`)).toBe("213B");
		expect(await failure(`${macro}{{ m(1, a=2) }}`)).toBe(
			'template:1: The argument "a" stands twice',
		);
	});

	it("sets several names", async () => {
		expect(await text("{% set a, b = 1, 2 %}{{ b }}{{ a }}")).toBe("21");
	});
});

describe("missing names", () => {
	it("prints nothing, has no items and is false", async () => {
		const template =
			"[{{ q }}{{ q.a.b }}{% for i in q %}x{% endfor %}{{ 'f' if not q }}]";
		expect(await text(template)).toBe("[f]");
	});

	it.each([
		["q + 1", '"+" does not work with a missing value (q) and a number'],
		["1 - d.q", '"-" does not work with a number and a missing value (d.q)'],
		["q()", "a missing value (q) cannot be called"],
		["d.q()", "a missing value (d.q) cannot be called"],
		["-q", '"-" does not work with a missing value (q)'],
	])("%s is an error", async (expression, message) => {
		expect(await failure(`{{ ${expression} }}`, { d: {} })).toStartWith(
			`template:1: ${message}`,
		);
	});
});

describe("keys", () => {
	const data = JSON.parse(
		'{"o":{"a":1,"constructor":"own","__proto__":"own"},"s":"x"}',
	) as Record<string, unknown>;
	const reads = ["constructor", "prototype", "__proto__"];

	it.each(reads)("shows nothing for a key %s from data", async (key) => {
		const context = { ...data, key, f: () => 1 };
		const template = "[{{ o[key] }}{{ s[key] }}{{ f[key] }}{{ o.get(key) }}]";
		expect(await text(template, context)).toBe("[]");
	});

	it.each(reads)("refuses the written name %s", async (key) => {
		const message = `template:1: The name "${key}" cannot be used`;
		expect(await failure(`{{ o.${key} }}`, data)).toBe(message);
		expect(await failure(`{{ o['${key}'] }}`, data)).toBe(message);
		expect(await failure(`{{ {'${key}': 1} }}`, data)).toBe(message);
		expect(await failure(`{{ ${key} }}`, data)).toBe(message);
	});

	it.each(reads)("leaves the key %s out of a written dict", async (key) => {
		const template =
			"{% set d = {key: {'a': 1}} %}{{ d.keys()|length }}[{{ d.a }}]";
		expect(await text(template, { key })).toBe("0[]");
	});

	it("shows only the own keys of an object and none of a function", async () => {
		const template =
			"[{{ o.hasOwnProperty }}{{ o.valueOf }}{{ f.call }}{{ f.name }}]";
		expect(await text(template, { o: { a: 1 }, f: () => 1 })).toBe("[]");
	});

	it("calls the method of a dict when a key has its name", async () => {
		expect(await value("d.keys()[0]", { d: { keys: 1 } })).toBe("keys");
	});
});

describe("errors", () => {
	it.each([
		["{{ 1 + }}", "1: A value is missing before the end"],
		["a\n{{ (1 }}", '2: ")" is missing before the end'],
		["{{ 1 2 }}", '1: "2" cannot stand here'],
		["{{ a ? b }}", '1: The character "?" is not part of an expression'],
		["\n{{ 'a }} b", "2: A text in quotes does not end"],
		["{{ 1 is odd is even }}", "1: A test cannot follow a test"],
		["{{ 1|nope }}", '1: There is no filter "nope"'],
		["{{ 1 is nope }}", '1: There is no test "nope"'],
		["{% if 0 %}\n{{ 1|nope }}{% endif %}", '2: There is no filter "nope"'],
		["{% set a = {\n'x': 1,\n'y' 2} %}", '3: ":" is missing before "2"'],
	])("%s", async (template, message) => {
		expect(await failure(template)).toBe(`template:${message}`);
	});

	it.each([
		["1 / 0", "A number cannot be divided by zero"],
		["1 < 'a'", "a number and a text have no order"],
		["m", "A macro or function has no text. Call it with ()"],
		["m(1)", "This macro takes at most 0 arguments"],
		["m(x=1)", 'This macro has no argument "x"'],
	])("%s fails in the run", async (expression, message) => {
		const template = `{% macro m() %}{% endmacro %}\n{{ ${expression} }}`;
		expect(await failure(template)).toBe(`template:2: ${message}`);
	});

	it.each([
		["{{ constructor }}", "constructor"],
		["{{ ''.constructor }}", "constructor"],
		["{{ ''['constructor'] }}", "constructor"],
		["{{ d.prototype }}", "prototype"],
		["{{ d.__proto__ }}", "__proto__"],
		["{% if 0 %}{{ d.__proto__ }}{% endif %}", "__proto__"],
		["{% set ns = namespace() %}{% set ns.__proto__ = 1 %}", "__proto__"],
	])("%s is refused before the run", async (template, name) => {
		expect(await failure(template, { d: {} })).toBe(
			`template:1: The name "${name}" cannot be used`,
		);
	});

	it("does not show a value", async () => {
		const message = await failure("{{ secret + 1 }}", { secret: "hunter2" });
		expect(message).toStartWith('template:1: "+" does not work with a text');
		expect(message).not.toContain("hunter2");
	});

	it("does not show the argument of a method that fails", async () => {
		const context = { n: 1, secret: "hunter2 !", d: new Date(Number.NaN) };
		const failed = (name: string) =>
			`template:1: "${name}" does not work with this value or these arguments`;
		expect(await failure("{{ n.toLocaleString(secret) }}", context)).toBe(
			failed("toLocaleString"),
		);
		expect(await failure("{{ n.toFixed(500) }}", context)).toBe(
			failed("toFixed"),
		);
		expect(await failure("{{ d.toISOString() }}", context)).toBe(
			failed("toISOString"),
		);
	});

	it("leaves the error of a function of the context as it is", async () => {
		const f = () => {
			throw new Error("own error");
		};
		expect(await failure("{{ f() }}", { f })).toBe("own error");
	});

	it.each([
		["range(q)", "range"],
		["range(1, q)", "range"],
		["'a'.repeat(q)", "repeat"],
		["'a b'.split(q)", "split"],
		["[1].at(q)", "at"],
		["n.toFixed(q)", "toFixed"],
	])("%s counts with a missing value", async (expression, name) => {
		expect(await failure(`{{ ${expression} }}`, { n: 1 })).toBe(
			`template:1: "${name}" does not work with a missing value`,
		);
	});

	it.each(["{{shell:date}}", "{{ ./a.md }}", "{{/etc/a.md}}", "{{~/a.md}}"])(
		"%s names the raw block that it needs",
		async (template) => {
			expect(await failure(template)).toBe(
				"template:1: A placeholder has to stand between {% raw %} and {% endraw %}",
			);
		},
	);

	it("names the line of the caller after a macro has ended", async () => {
		const template =
			"{% macro m() %}\n\n{{ 1 }}{% endmacro %}\n{{ m() ~ (1 + q) }}";
		expect(await failure(template)).toStartWith("template:4: ");
	});

	it("names the line of the caller after a call block has ended", async () => {
		const template =
			"{% macro m() %}{{ caller() ~ (1 + q) }}{% endmacro %}\n{% call m() %}\n\n{{ 1 }}{% endcall %}";
		expect(await failure(template)).toStartWith("template:1: ");
	});

	it("names the line of the caller after a block has ended", async () => {
		const template =
			"{% block b %}\n\n{{ 1 }}{% endblock %}\n{{ self.b() ~ (1 + q) }}";
		expect(await failure(template)).toStartWith("template:4: ");
	});

	it("names the line of the caller after a file has been imported", async () => {
		const dir = await mkdtemp(join(tmpdir(), "shotput-expressions-"));
		try {
			await Bun.write(join(dir, "m.jinja"), "\n\n\n\n{% set x = 1 %}");
			const out = await shotput()
				.templateSyntax("jinja2")
				.templateDir(dir)
				.allowedBasePaths([dir])
				.template(
					'{{ 1 }}\n{% import "m.jinja" as m %}{{ m.x }}{% if 1 + q %}{% endif %}',
				)
				.run();
			expect(out.error?.message).toStartWith("template:2: ");
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});

	it("names the line in a macro that fails", async () => {
		const template = "{% macro m() %}\n{{ 1 + q }}{% endmacro %}\n\n{{ m() }}";
		expect(await failure(template)).toStartWith("template:2: ");
	});
});

describe("limits", () => {
	const nested = (levels: number) =>
		`{{ ${"(".repeat(levels)}1${")".repeat(levels)} }}`;
	const row = (length: number) => `{{ ${"1+".repeat(length)}1 }}`;

	it("reads what is below them", async () => {
		expect(await text(nested(40))).toBe("1");
		expect(await text(row(400))).toBe("401");
		const table = Array.from({ length: 5000 }, (_, i) => i).join(",");
		expect(await text(`{% set t = [${table}] %}{{ t[-1] }}`)).toBe("4999");
	});

	it.each([
		["brackets", nested(1_000)],
		["an endless row of brackets", `{{ ${"(".repeat(90_000)} }}`],
		["a row of operators", row(1_000)],
		["a row of keys", `{{ a${".b".repeat(1_000)} }}`],
		["a row of filters", `{{ 1${"|trim".repeat(1_000)} }}`],
		["a row of signs", `{{ ${"-".repeat(1_000)}1 }}`],
		["the length", `{{ '${"x".repeat(100_001)}' }}`],
		["the parts", `{{ [${"1,".repeat(12_000)}] }}`],
		["a long text", "{{ 'ab' * 1000000 }}"],
		["a text from replace", "{{ ('a' * 1000).replace('a', 'b' * 10000) }}"],
		["a wide text", "{{ 'a'.padStart(100000000) }}"],
		["a long range", "{{ range(100001) }}"],
	])("refuses %s", async (_, template) => {
		expect(await failure(template)).toMatch(/^template:1: .* at most \d+ /);
	});

	it("makes nothing of an empty list, at once", async () => {
		expect(await value("([] * 1000000000000000)|length")).toBe("0");
	});

	it("ends for a list that holds itself", async () => {
		const a: unknown[] = [];
		const b: unknown[] = [];
		a.push(a);
		b.push(b);
		expect(await failure("{{ a == b }}", { a, b })).toBe(
			"template:1: A value can have at most 100 levels",
		);
	});
});
