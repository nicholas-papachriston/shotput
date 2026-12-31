import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { ShotputOverrides } from "../../src/builder/base";
import { compileShotputTemplate, shotput } from "../../src/index";

const CONFORMANCE = join(import.meta.dir, "../conformance");

let root = "";
let marker = "";

const raw = (text: string): string => `{% raw %}${text}{% endraw %}`;
const block = (body: string, name = "a"): string =>
	`{% block ${name} %}${body}{% endblock %}`;
const child = (file: string, body: string): string =>
	`{% extends '${file}' %}${body}`;

const write = (files: Record<string, string>): void => {
	for (const [name, text] of Object.entries(files)) {
		mkdirSync(dirname(join(root, name)), { recursive: true });
		writeFileSync(join(root, name), text);
	}
};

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

const text = async (
	template: string,
	context: Record<string, unknown> = {},
	more: ShotputOverrides = {},
): Promise<string | undefined> => {
	const out = await run(template, context, more);
	expect(out.error).toBeUndefined();
	return out.content;
};

const failure = async (
	template: string,
	context: Record<string, unknown> = {},
	more: ShotputOverrides = {},
): Promise<string | undefined> => {
	const out = await run(template, context, more);
	expect(out.content).toBeUndefined();
	return out.error?.message;
};

beforeEach(() => {
	root = realpathSync(mkdtempSync(join(tmpdir(), "test-temp-inherit-")));
	marker = join(root, "marker");
	write({ "base.j2": `A${block("pa")}Z`, "x.md": "FILE X" });
});

afterEach(() => {
	rmSync(root, { recursive: true, force: true });
});

describe("the output of CPython Jinja2", () => {
	const read = (file: string) =>
		JSON.parse(readFileSync(join(CONFORMANCE, file), "utf8"));
	const expected: Record<string, string> = read("expected.json");
	const { files, cases } = read("fixtures/phase2_inheritance.json");
	for (const { name, template, context } of cases) {
		it(name, async () => {
			write(files);
			expect(await text(template, context)).toBe(
				expected[`phase2_inheritance:${name}`] ?? "missing",
			);
		});
	}
});

describe("a shell placeholder in a block", () => {
	const live = raw("{{shell:printf RAN}}");
	const caught = "whose text is a value here, is not supported";

	it("runs where the text of the block is printed", async () => {
		write({
			"live.j2": `[${block(live)}]`,
			"mid.j2": child("live.j2", block("m{{ super() }}")),
		});
		expect(await text(child("live.j2", ""))).toBe("[RAN]");
		expect(await text(child("live.j2", block("<{{ super() }}>")))).toBe(
			"[<RAN>]",
		);
		expect(await text(child("mid.j2", block("{{super.super()}}")))).toBe(
			"[RAN]",
		);
		expect(await text(`${block(live)}{{ self.a() }}`)).toBe("RANRAN");
		expect(await text(child("base.j2", block(live)))).toBe("ARANZ");
	});

	it.each([
		"{{ super() | upper }}",
		"{{ super() + '' }}",
		"{{ (super()) }}",
		"{% if super() %}y{% endif %}",
		"{% set s = super() %}{{ s }}",
		"{% set s %}{{ super() }}{% endset %}{{ s }}",
		"{% filter upper %}{{ super() }}{% endfilter %}",
		"{% macro m() %}{{ super() }}{% endmacro %}{{ m() }}",
		"{% for c in super() %}{{ c }}{% endfor %}",
	])("fails the run in %s", async (body) => {
		write({
			"live.j2": `${block(raw(`{{shell:touch ${marker}}}`))}`,
		});
		const message = await failure(child("live.j2", block(body)));
		expect(message).toContain('the block "a" of live.j2');
		expect(message).toContain(caught);
		expect(existsSync(marker)).toBe(false);
	});

	it("fails the run through self in a macro and inside another block", async () => {
		write({
			"live.j2": `${block(block(live, "n"))}{% macro m() %}{{ self.a() }}{% endmacro %}{{ m() }}`,
		});
		const message = await failure(child("live.j2", ""));
		expect(message).toContain('the block "n" of live.j2');
	});

	it("fails the run where the parent catches the text of the child", async () => {
		write({
			"upper.j2": `{% filter upper %}${block("x")}{% endfilter %}`,
			"set.j2": `{% set s %}${block("x")}{% endset %}{{ s }}`,
			"macro.j2": `{% macro m() %}${block("x")}{% endmacro %}{{ m() }}`,
		});
		for (const file of ["upper.j2", "set.j2", "macro.j2"]) {
			for (const body of [live, block(live, "n")]) {
				expect(await failure(child(file, block(body)))).toContain(caught);
			}
			const off = { allowShell: false };
			const out = await run(child(file, block(live)), {}, off);
			expect(out.error).toBeUndefined();
		}
	});

	it("does not run in text that is dropped", async () => {
		const touch = raw(`{{shell:touch ${marker}}}`);
		const template = `{% extends 'base.j2' %}${touch}{% if 1 %}${touch}{% endif %}{% for i in [1] %}${touch}{% endfor %}${block("B")}`;
		expect(await text(template)).toBe("ABZ");
		expect(existsSync(marker)).toBe(false);
	});
});

describe("a placeholder that goes over a border", () => {
	const crosses =
		"A placeholder has to begin and end in the same block of one file";

	beforeEach(() => {
		write({
			"shell.j2": `${raw("{{shell:echo ")}${block("x")}${raw("}}")}`,
			"path.j2": `${raw("{{./")}${block("x")}${raw(".md}}")}`,
			"tail.j2": `${block("x")}${raw("x.md}}")}`,
			"open.j2": raw("{{./"),
			"value.j2": `${raw("{{./")}{{ x }}`,
			"closed.j2": `${raw("{{./")}{{ x }}${raw(".md}}")}`,
			"name.j2": "x",
		});
	});

	it.each([
		child("path.j2", ""),
		child("tail.j2", block(raw("{{./"))),
		child("tail.j2", block(`${raw("{{./")}{{ x }}`)),
		`${raw("{{./")}{% extends 'tail.j2' %}`,
		child("base.j2", block(`${raw("{{./")}{{ super() }}${raw(".md}}")}`)),
		`{% include 'open.j2' %}${raw("x.md}}")}`,
		`{% include 'value.j2' %}${raw(".md}}")}`,
		`{% if x %}{% include 'open.j2' %}{% endif %}${raw("x.md}}")}`,
	])("fails the run: %s", async (template) => {
		expect(await failure(template, { x: "x" })).toContain(crosses);
	});

	it("fails the run for a shell placeholder", async () => {
		const template = child("shell.j2", block("INJ"));
		expect(await failure(template)).toContain("shell placeholder");
	});

	it.each([
		["{{sh", "ell:printf HI", "}}"],
		["{{shell:pri", "ntf HI", "}}"],
		["{", "{shell:printf HI}}", ""],
		["", "{", "{shell:printf HI}}"],
		["{{sql", "ite://x.db/query:SELECT 1", "}}"],
	])(
		"fails the run for a cut shell or sqlite placeholder: %s|%s|%s",
		async (before, inside, after) => {
			write({
				"in.j2": raw(inside),
				"if.j2": `{% if x %}${raw(inside)}{% endif %}`,
			});
			for (const file of ["in.j2", "if.j2"]) {
				const template = `${raw(before)}{% include '${file}' %}${raw(after)}`;
				expect(await failure(template, { x: 1 }, { sqlite: true })).toContain(
					"Nothing can be inserted into a",
				);
			}
		},
	);

	it("not for a single brace, as in JSON", async () => {
		write({ "brace.j2": "{" });
		expect(await text(`{\n  {%- block a %}"k":1{% endblock %}}`)).toBe(
			'{"k":1}',
		);
		expect(await text(`{% include 'brace.j2' %}"a": 1}`)).toBe('{"a": 1}');
		expect(
			await text(`${raw("{")}${block(raw(`{shell:touch ${marker}}}`))}`),
		).toBe(`{{shell:touch ${marker}}}`);
		expect(existsSync(marker)).toBe(false);
	});

	it("not for one that is whole, or that an included file fills", async () => {
		const file = `filename:${join(root, "x.md")}:\nFILE X`;
		for (const template of [
			"{% include 'closed.j2' %}",
			`${raw("{{./")}{% include 'name.j2' %}${raw(".md}}")}`,
			`${raw("{{./")}{% include 'name.j2' %}${raw(".md}}")}${block("")}`,
		]) {
			expect(await text(template, { x: "x" })).toBe(file);
		}
	});
});

it("a value stays text in a block of any file", async () => {
	write({ "v.j2": `${block("{{ x }}")}|{{ x }}` });
	const x = "{{./x.md}}";
	for (const body of [
		"{{ super() }}",
		"{{ super() | trim }}",
		"{% filter trim %}{{ super() }}{% endfilter %}",
		"{{ x }}",
	]) {
		expect(await text(child("v.j2", block(body)), { x })).toBe(`${x}|${x}`);
	}
});

it("a value in a placeholder of a parent does not choose its kind", async () => {
	write({ "kind.j2": `${raw("{{")}{{ x }}${raw("}}")}${block("")}` });
	const x = "command:own";
	expect(await failure(child("kind.j2", ""), { x })).toBe(
		await failure(`${raw("{{")}{{ x }}${raw("}}")}`, { x }),
	);
});

it("a value in a placeholder of a child does not choose its kind", async () => {
	write({ "plain.j2": `P${block("")}` });
	const body = `${raw("{{")}{{ x }}${raw("}}")}`;
	expect(
		await failure(child("plain.j2", block(body)), { x: "command:own" }),
	).toStartWith("A value cannot choose the kind of a placeholder");
});

it("only calls inside each other count for the limit", async () => {
	const template = `{% for i in xs %}${block("x")}{{ self.a() }}{% endfor %}`;
	const xs = Array.from({ length: 300 }, (_, i) => i);
	expect(await text(template, { xs })).toBe("x".repeat(600));
});

it("a template that looks like the key of another is compiled by itself", async () => {
	write({ "part.j2": "P" });
	const template = '{% include "part.j2" %}';
	expect(await text(template)).toBe("P");
	// The quotes are escaped here, so this include tag names no file.
	const list = JSON.stringify([template, "part.j2", "P"]);
	expect(await text(list)).toBe('["","part.j2","P"]');
});

describe("an error names the file and the line", () => {
	beforeEach(() => {
		write({
			"dir/twice.j2": `\n${block("1")}\n${block("2")}`,
			"dir/required.j2": "\n{% block a required %}{% endblock %}",
			"loop1.j2": child("loop2.j2", ""),
			"loop2.j2": "\n{% extends 'loop1.j2' %}",
			"inc1.j2": "\n{% include 'inc2.j2' %}",
			"inc2.j2": "{% include 'inc1.j2' %}",
			"child.j2": child("base.j2", ""),
			"half.j2": "{% block a %}",
			"end.j2": "{% endblock %}",
			"endless.j2": `\n${block("{{ self.b() }}")}${block("{{ self.a() }}", "b")}`,
		});
	});

	it.each<[template: string, message: string]>([
		[
			child("dir/twice.j2", ""),
			'dir/twice.j2:3: The block "a" stands twice in this file',
		],
		[
			child("dir/required.j2", ""),
			'dir/required.j2:2: The block "a" is required',
		],
		[
			child("loop1.j2", ""),
			"loop2.j2:2: A file must not insert itself: template -> loop1.j2 -> loop2.j2 -> loop1.j2",
		],
		[
			"{% include 'inc1.j2' %}",
			"inc2.j2:1: A file must not insert itself: template -> inc1.j2 -> inc2.j2 -> inc1.j2",
		],
		[
			"{% include 'child.j2' %}",
			"child.j2:1: An included file cannot extend another file",
		],
		[
			"{% if 1 %}\n{% extends 'base.j2' %}{% endif %}",
			'template:2: "extends" cannot stand inside another tag',
		],
		[
			child("base.j2", "\n{% extends 'base.j2' %}"),
			'template:2: "extends" stands twice in this file',
		],
		[
			"{% extends name %}",
			'template:1: "extends" needs the name of a file in quotes',
		],
		["\n{% block a %}x", 'template:2: The block "a" does not end in this file'],
		[
			"{% block a %}{% block b %}x{% endblock %}",
			'template:1: The block "a" does not end in this file',
		],
		[
			"{% include 'half.j2' %}x{% include 'end.j2' %}",
			'half.j2:1: The block "a" does not end in this file',
		],
		[
			"{% block a %}\n{% endblock b %}",
			'template:2: The block "a" ends with the name "b"',
		],
		["{% block %}{% endblock %}", "template:1: This block tag is not valid: "],
		[
			child("base.j2", block("\n{{ super.super() }}")),
			'template:2: The block "a" has no parent here',
		],
		[block("{{ super() }}"), 'template:1: The block "a" has no parent here'],
		[block("{{ self.a() }}"), 'template:1: The block "a" calls itself'],
		[child("endless.j2", ""), 'endless.j2:2: The block "a" calls itself'],
		[
			child("base.j2", block("\n\n{{ 1 +* 2 }}")),
			"template:3: This expression cannot be read: 1 +* 2",
		],
		[
			child("base.j2", "\n{% set bad-name = 1 %}"),
			"template:2: Invalid Jinja identifier: bad-name",
		],
	])("%s", async (template, message) => {
		expect(await failure(template)).toBe(message);
	});

	it("only when the call or the block is reached", async () => {
		expect(await text(block("{% if no %}{{ super() }}{% endif %}y"))).toBe("y");
		const own = child("dir/required.j2", block("mine"));
		expect(await text(own)).toBe("\nmine");
	});
});

describe("other files", () => {
	it("a path begins beside the file that names it", async () => {
		write({
			"dir/page.j2": child("layout/base.j2", block("P")),
			"dir/layout/base.j2": `<${block("")}{% include 'foot.j2' %}>`,
			"dir/layout/foot.j2": "foot",
			"layout/base.j2": "wrong",
		});
		expect(await text(child("dir/page.j2", ""))).toBe("<Pfoot>");
	});

	it("a link does not hide a circle", async () => {
		write({ "one.j2": "{% include 'link.j2' %}" });
		symlinkSync(join(root, "one.j2"), join(root, "link.j2"));
		expect(await failure("{% include 'one.j2' %}")).toBe(
			"one.j2:1: A file must not insert itself: template -> one.j2 -> one.j2",
		);
	});

	it("the same template gives another text in another folder", async () => {
		write({
			"one/base.j2": `1${block("")}`,
			"two/base.j2": `2${block("")}`,
		});
		const template = child("base.j2", block("B"));
		for (const [dir, expected] of [
			["one", "1B"],
			["two", "2B"],
			["one", "1B"],
		]) {
			const templateDir = join(root, dir ?? "");
			expect(await text(template, {}, { templateDir })).toBe(expected);
		}
	});

	it("a file that changes counts in the next run", async () => {
		write({ "deep.j2": `1${block("")}`, "mid.j2": child("deep.j2", "") });
		const template = child("mid.j2", block("B"));
		expect(await text(template)).toBe("1B");
		write({ "deep.j2": `2${block("")}` });
		expect(await text(template)).toBe("2B");
	});

	it("each run checks the paths", async () => {
		write({ "in/x.j2": "", "out/base.j2": block("") });
		const template = child("../out/base.j2", block("B"));
		const templateDir = join(root, "in");
		expect(await text(template, {}, { templateDir })).toBe("B");
		const narrow = { templateDir, allowedBasePaths: [templateDir] };
		const outside = "which is outside allowed paths";
		expect(await failure(template, {}, narrow)).toContain(outside);
		symlinkSync(join(root, "out/base.j2"), join(templateDir, "link.j2"));
		const linked = child("link.j2", block("B"));
		expect(await failure(linked, {}, narrow)).toContain(outside);
	});

	it("every insertion counts for the limit", async () => {
		const files: Record<string, string> = { "f3.j2": "x" };
		for (let i = 0; i < 3; i++) {
			files[`f${i}.j2`] = `{% include 'f${i + 1}.j2' %}`.repeat(10);
		}
		write(files);
		expect(await failure("{% include 'f0.j2' %}")).toContain(
			"More than 1000 files are inserted into this template",
		);
		expect(await text("{% include 'f1.j2' %}")).toBe("x".repeat(100));
	});
});

describe("an included file", () => {
	beforeEach(() => {
		write({
			"trim.j2": "{%- if 1 %} T {% endif -%}",
			"names.j2": "{% set k = 'inc' %}",
			"if.j2": "{% if x %}",
			"own.j2": `${block("I")}{{ self.a() }}`,
			"loop.j2": block("{{ i }}"),
		});
	});

	it.each<[template: string, expected: string]>([
		["a  {% include 'trim.j2' %}  b", "a   T   b"],
		["a  {%- include 'names.j2' -%}  b", "ab"],
		["{% include 'names.j2' %}{{ k }}", "inc"],
		["{% include 'if.j2' %}yes{% endif %}", "yes"],
		["{# {% include 'none.j2' %} #}c", "c"],
		[raw("{% include 'none.j2' %}"), "{% include 'none.j2' %}"],
		["{% for i in [1, 2] %}{% include 'loop.j2' %}{% endfor %}", "12"],
		[`${block("O")}{% include 'own.j2' %}{{ self.a() }}`, "OIIO"],
	])("%s", async (template, expected) => {
		expect(await text(template, { x: 1 })).toBe(expected);
	});
});

describe("self and super as names", () => {
	it.each<[template: string, expected: string]>([
		["{{ self.k }}{{ super.k }}", "12"],
		[block("{{ super.k }}{{ self.k }}"), "21"],
		["{{ self.hi() }}", "hi"],
		[`${block("{{ x.super() }}")}`, "own"],
		[block("{{ 'super()' }}{{ 'self.a()' }}"), "super()self.a()"],
		[`${block("A")}{% set a = 'a' %}{{ self[a] }}`, "A"],
		[child("base.j2", block("{% set s = super %}{{ s.k }}")), "A2Z"],
	])("%s", async (template, expected) => {
		const context = {
			self: { k: 1, hi: () => "hi" },
			super: { k: 2 },
			x: { super: () => "own" },
		};
		expect(await text(template, context)).toBe(expected);
	});
});

describe("on purpose not as CPython", () => {
	it("text outside the blocks of a child is dropped everywhere", async () => {
		write({ "inc.j2": "I" });
		for (const outside of [
			"{% for i in [1, 2] %}q{% endfor %}",
			`{% for i in [1, 2] %}${block("q")}{% endfor %}`,
			"{% include 'inc.j2' %}",
		]) {
			const expected = outside.includes("block") ? "AqZ" : "ApaZ";
			expect(await text(child("base.j2", outside))).toBe(expected);
		}
	});

	it("the last line break of a file stays", async () => {
		write({ "line.j2": `${block("a")}\n` });
		expect(await text(`${block("x")}{% include 'line.j2' %}|`)).toBe("xa\n|");
	});
});

it("a template with only block tags keeps the way to the interpreter", async () => {
	const template = `{% set v = 1 %}{% for i in [1, 2] %}${block("{{ v }}{{ i }}")}{% block b scoped %}{{ i }}{% endblock %}{% endfor %}{{ 1 +* 2 }}`;
	expect(await text(template)).toBe("1112");
});

it("a template that is compiled first has blocks, but no other files", async () => {
	const out = await compileShotputTemplate(
		`${block("{{ x }}")}{{ self.a() }}`,
		settings(),
	)
		.with({ context: { x: "v" } })
		.run();
	expect(out.content).toBe("vv");
	expect(() =>
		compileShotputTemplate(child("base.j2", ""), settings()),
	).toThrow("does not support extends/import");
	write({ "page.j2": child("base.j2", "") });
	const named = await run(raw("{{jinja:./page.j2}}"));
	expect(named.content).toBe(`[Error reading ${join(root, "page.j2")}]`);
});
