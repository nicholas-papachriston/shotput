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
import { shotput } from "../../src/index";

const CONFORMANCE = join(import.meta.dir, "../conformance");

let root = "";
let marker = "";

const raw = (text: string): string => `{% raw %}${text}{% endraw %}`;
const macro = (name: string, body: string): string =>
	`{% macro ${name}() %}${body}{% endmacro %}`;

const write = (files: Record<string, string>): void => {
	for (const [name, text] of Object.entries(files)) {
		mkdirSync(dirname(join(root, name)), { recursive: true });
		writeFileSync(join(root, name), text);
	}
};

const run = (
	template: string,
	context: Record<string, unknown> = {},
	more: ShotputOverrides = {},
) =>
	shotput()
		.with({
			templateDir: root,
			responseDir: join(root, "responses"),
			allowedBasePaths: [root],
			templateSyntax: "jinja2",
			allowShell: true,
			allowHttp: false,
			maxRetries: 0,
			template,
			context,
			...more,
		})
		.run();

const text = async (
	...args: Parameters<typeof run>
): Promise<string | undefined> => {
	const out = await run(...args);
	expect(out.error).toBeUndefined();
	return out.content;
};

const failure = async (
	...args: Parameters<typeof run>
): Promise<string | undefined> => {
	const out = await run(...args);
	expect(out.content).toBeUndefined();
	return out.error?.message;
};

beforeEach(() => {
	root = realpathSync(mkdtempSync(join(tmpdir(), "test-temp-import-")));
	marker = join(root, "marker");
	write({ "m.j2": macro("a", "A"), "x.md": "FILE X" });
});

afterEach(() => {
	rmSync(root, { recursive: true, force: true });
});

describe("the output of CPython Jinja2", () => {
	const read = (file: string) =>
		JSON.parse(readFileSync(join(CONFORMANCE, file), "utf8"));
	const expected: Record<string, string> = read("expected.json");
	const { files, cases } = read("fixtures/phase2_imports.json");
	for (const { name, template, context } of cases) {
		it(name, async () => {
			write(files);
			expect(await text(template, context)).toBe(
				expected[`phase2_imports:${name}`] ?? "missing",
			);
		});
	}
});

describe("a placeholder in an imported file", () => {
	it("is not read at the top of the file", async () => {
		write({
			"top.j2": `${raw(`{{shell:touch ${marker}}}{{./x.md}}`)}{% if 1 %}${raw(`{{shell:touch ${marker}}}`)}{% endif %}{% block b %}${raw(`{{shell:touch ${marker}}}`)}{% endblock %}${macro("a", "A")}`,
		});
		expect(await text("{% from 'top.j2' import a %}{{ a() }}")).toBe("A");
		expect(existsSync(marker)).toBe(false);
	});

	it("fails the run in the text of a macro, a set or a called block", async () => {
		const live = raw(`{{shell:touch ${marker}}}`);
		write({
			"macro.j2": macro("a", live),
			"set.j2": `{% set a %}${live}{% endset %}`,
			"self.j2": `{% block b %}${live}{% endblock %}${macro("a", "{{ self.b() }}")}`,
		});
		for (const file of ["macro.j2", "set.j2", "self.j2"]) {
			expect(await failure(`{% from '${file}' import a %}x`)).toContain(
				"is not supported",
			);
			expect(existsSync(marker)).toBe(false);
		}
	});

	it("is a value in the text of a macro", async () => {
		write({
			"v.j2": `{% macro a(x) %}${raw("{{./x.md}}")}{{ x }}{% endmacro %}`,
		});
		const x = "{{./x.md}}";
		expect(await text("{% from 'v.j2' import a %}{{ a(x) }}", { x })).toBe(
			`${x}${x}`,
		);
	});

	it("must end in the same block of the file", async () => {
		write({ "cut.j2": `${raw("{{./")}{% block b %}{% endblock %}` });
		expect(await failure("{% import 'cut.j2' as c %}")).toContain(
			"A placeholder has to begin and end in the same block of one file",
		);
	});
});

describe("an error names the file and the line", () => {
	beforeEach(() => {
		write({
			"names.j2":
				"{% from 'm.j2' import a %}{% import 'm.j2' as m %}{% set _p = 1 %}{% set k = 1 %}{% for i in [1] %}{% set inner = 1 %}{% endfor %}",
			"one.j2": "\n{% import 'two.j2' as t %}",
			"two.j2": "{% include 'part.j2' %}",
			"part.j2": "\n\n{% from 'one.j2' import x %}",
			"self.j2": "{% import 'self.j2' as s %}",
			"up.j2": "{% extends 'base.j2' %}",
			"base.j2": "{% import 'up.j2' as u %}",
			"bad.j2": "\n{% macro a() %}{{ 1 +* 2 }}{% endmacro %}",
			"stop.j2": "\n{% break %}",
		});
	});

	it.each<[template: string, message: string]>([
		[
			"\n{% from 'm.j2' import nope %}",
			'template:2: "m.j2" has no name "nope"',
		],
		[
			"{% from 'names.j2' import a %}",
			'template:1: "names.j2" has no name "a"',
		],
		[
			"{% from 'names.j2' import m %}",
			'template:1: "names.j2" has no name "m"',
		],
		[
			"{% from 'names.j2' import inner %}",
			'template:1: "names.j2" has no name "inner"',
		],
		[
			"{% from 'm.j2' import x with context %}",
			'template:1: "m.j2" has no name "x"',
		],
		[
			"{% from 'names.j2' import _p %}",
			"template:1: This import tag is not valid: from 'names.j2' import _p",
		],
		[
			"\n{% from 'm.j2' import %}",
			"template:2: This import tag is not valid: from 'm.j2' import",
		],
		[
			"{% from 'm.j2' import a b %}",
			"template:1: This import tag is not valid: from 'm.j2' import a b",
		],
		[
			"{% from 'm.j2' import a, %}",
			"template:1: This import tag is not valid: from 'm.j2' import a,",
		],
		[
			"{% import 'm.j2' %}",
			"template:1: This import tag is not valid: import 'm.j2'",
		],
		[
			"{% import name as m %}",
			"template:1: This import tag is not valid: import name as m",
		],
		[
			"{% import 'one.j2' as o %}",
			"part.j2:3: A file must not insert itself: template -> one.j2 -> two.j2 -> part.j2 -> one.j2",
		],
		[
			"{% import 'self.j2' as s %}",
			"self.j2:1: A file must not insert itself: template -> self.j2 -> self.j2",
		],
		[
			"{% import 'up.j2' as u %}",
			"base.j2:1: A file must not insert itself: template -> up.j2 -> base.j2 -> up.j2",
		],
		["{% import 'bad.j2' as b %}", 'bad.j2:2: A value is missing before "*"'],
		[
			"{% import 'm.j2' as m %}{{ m }}",
			'template:1: "m.j2" is imported, so it has names but no text',
		],
	])("%s", async (template, message) => {
		const context = { x: 1 };
		expect(await failure(template, context)).toBe(message);
	});

	it("a loop around the import is not a loop in the file", async () => {
		const template =
			"{% for i in [1] %}{% import 'stop.j2' as s %}{% endfor %}";
		expect(await failure(template)).toStartWith("stop.j2:2: ");
	});

	it("only when the import is reached", async () => {
		const template = "{% if no %}{% from 'm.j2' import nope %}{% endif %}y";
		expect(await text(template)).toBe("y");
	});
});

describe("a module as a value", () => {
	it("has only the names that the file set", async () => {
		write({ "p.j2": "{% set _p = 1 %}{% set k = 'K' %}" });
		const template =
			"{% import 'p.j2' as p %}[{{ p._p }}{{ p.toString }}{{ p[c] }}{{ p.k }}{{ p['k'] }}]";
		expect(await text(template, { c: "constructor" })).toBe("[KK]");
	});

	it("a name that is set to nothing can be imported", async () => {
		write({ "n.j2": "{% set k = gone %}" });
		expect(await text("{% from 'n.j2' import k %}[{{ k }}]")).toBe("[]");
	});
});

describe("other files", () => {
	it("a path begins beside the file that names it", async () => {
		write({
			"dir/lib.j2": `{% from 'sub/part.j2' import a %}${macro("b", "{{ a() }}")}`,
			"dir/sub/part.j2": macro("a", "right"),
			"sub/part.j2": macro("a", "wrong"),
		});
		expect(await text("{% from 'dir/lib.j2' import b %}{{ b() }}")).toBe(
			"right",
		);
	});

	it("a file that changes counts in the next run", async () => {
		write({ "lib.j2": `{% from 'm.j2' import a %}${macro("b", "{{ a() }}")}` });
		const template = "{% from 'lib.j2' import b %}{{ b() }}";
		expect(await text(template)).toBe("A");
		write({ "m.j2": macro("a", "B") });
		expect(await text(template)).toBe("B");
	});

	it("each run checks the paths, also after links", async () => {
		write({ "in/x.j2": "", "out/m.j2": macro("a", "A") });
		const templateDir = join(root, "in");
		symlinkSync(join(root, "out/m.j2"), join(templateDir, "link.j2"));
		const narrow = { templateDir, allowedBasePaths: [templateDir] };
		for (const path of ["../out/m.j2", "link.j2"]) {
			const template = `{% from '${path}' import a %}{{ a() }}`;
			expect(await text(template, {}, { templateDir })).toBe("A");
			expect(await failure(template, {}, narrow)).toContain(
				"which is outside allowed paths",
			);
		}
	});

	it("ten levels and 1,000 imports are the limit", async () => {
		const files: Record<string, string> = { "f10.j2": macro("a", "A") };
		for (let i = 1; i < 10; i++) {
			files[`f${i}.j2`] = `{% import 'f${i + 1}.j2' as f %}`;
		}
		write(files);
		expect(await text("{% import 'f1.j2' as f %}y")).toBe("y");
		write({ "f0.j2": "{% import 'f1.j2' as f %}" });
		expect(await failure("{% import 'f0.j2' as f %}")).toBe(
			"f9.j2:1: Maximum Jinja template composition depth (10) exceeded",
		);
		const one = "{% import 'm.j2' as m %}";
		expect(await text(`${one.repeat(1000)}{{ m.a() }}`)).toBe("A");
		expect(await failure(one.repeat(1001))).toContain(
			"More than 1000 files are inserted into this template",
		);
	});
});

it("each render runs an imported file anew", async () => {
	write({
		"count.j2":
			"{% set ns = namespace(n=0) %}{% macro next() %}{% set ns.n = ns.n + 1 %}{{ ns.n }}{% endmacro %}",
	});
	const template = "{% from 'count.j2' import next %}{{ next() }}{{ next() }}";
	expect(await text(template)).toBe("12");
	expect(await text(template)).toBe("12");
});
