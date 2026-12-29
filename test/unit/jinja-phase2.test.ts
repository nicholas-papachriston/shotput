import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compileShotputTemplate, shotput } from "../../src";

describe("jinja2 phase 2 composition (extends, block, super, import)", () => {
	let tempDir: string;

	beforeEach(async () => {
		tempDir = join(
			process.cwd(),
			`test-temp-jinja-phase2-${Date.now()}-${Math.random().toString(36).slice(2)}`,
		);
		await mkdir(tempDir, { recursive: true });
	});

	afterEach(async () => {
		await rm(tempDir, { recursive: true, force: true });
	});

	async function render(
		template: string,
		context: Record<string, unknown> = {},
	): Promise<string> {
		const res = await shotput()
			.templateSyntax("jinja2")
			.templateDir(tempDir)
			.allowedBasePaths([tempDir])
			.template(template)
			.context(context)
			.run();
		if (res.error) throw res.error;
		return res.content ?? "";
	}

	it("supports standalone blocks without extends", async () => {
		expect(
			await render("A{% block mid %}{{ x }}{% endblock mid %}B", { x: 42 }),
		).toBe("A42B");
	});

	it("supports two-level extends, block override, default blocks, and super()", async () => {
		await writeFile(
			join(tempDir, "base.j2"),
			"<title>{% block title %}Base{% endblock %}</title><main>{% block body %}Default{% endblock %}</main><footer>{% block footer %}Foot{% endblock %}</footer>",
		);
		const child =
			"{% extends 'base.j2' %}{% block title %}{{ super() }} - {{ page }}{% endblock %}{% block body %}Hello {{ user }}{% endblock %}";
		expect(await render(child, { page: "Home", user: "Ada" })).toBe(
			"<title>Base - Home</title><main>Hello Ada</main><footer>Foot</footer>",
		);
	});

	it("supports three-level inheritance with chained super()", async () => {
		await writeFile(
			join(tempDir, "root.j2"),
			"[{% block content %}R{% endblock %}]",
		);
		await writeFile(
			join(tempDir, "mid.j2"),
			"{% extends 'root.j2' %}{% block content %}{{ super() }}>M{% endblock %}",
		);
		const leaf =
			"{% extends 'mid.j2' %}{% block content %}{{ super() }}>L{% endblock %}";
		expect(await render(leaf)).toBe("[R>M>L]");
	});

	it("supports from ... import and aliased macro imports", async () => {
		await writeFile(
			join(tempDir, "macros.j2"),
			"{% macro tag(t) %}[{{ t }}]{% endmacro %}{% macro shout(s) %}{{ s | upper }}!{% endmacro %}",
		);
		const tpl =
			"{% from 'macros.j2' import tag, shout as yell %}{{ tag('ok') }}:{{ yell('hi') }}";
		expect(await render(tpl)).toBe("[ok]:HI!");
	});

	it("supports import ... as namespace module", async () => {
		await writeFile(
			join(tempDir, "ui.j2"),
			"{% macro pill(label) %}({{ label }}){% endmacro %}{% macro bold(t) %}*{{ t }}*{% endmacro %}",
		);
		const tpl =
			"{% import 'ui.j2' as ui %}{{ ui.pill('new') }} {{ ui.bold(name) }}";
		expect(await render(tpl, { name: "world" })).toBe("(new) *world*");
	});

	it("ignores extends, block, and import tags inside comments and raw blocks", async () => {
		expect(await render("{# {% extends 'none.j2' %} #}hi")).toBe("hi");
		expect(
			await render("{% raw %}{% block a %}x{% endblock %}{% endraw %}"),
		).toBe("{% block a %}x{% endblock %}");
		expect(
			await render(
				"{# {% from 'missing.j2' import foo %} #}{% raw %}{% import 'missing.j2' as m %}{% endraw %}ok",
			),
		).toBe("{% import 'missing.j2' as m %}ok");
	});

	it("preserves literal dollar patterns ($$, $&, $', $`) through super()", async () => {
		await writeFile(
			join(tempDir, "base.j2"),
			"{% block price %}$100 $$ $& $' $`{% endblock %}",
		);
		const child =
			"{% extends 'base.j2' %}{% block price %}[{{ super() }}]{% endblock %}";
		expect(await render(child)).toBe("[$100 $$ $& $' $`]");
	});

	it("preserves multi-level nested block overrides across super()", async () => {
		await writeFile(
			join(tempDir, "base.j2"),
			"{% block b %}[{% block inner %}BASE{% endblock %}]{% endblock %}",
		);
		await writeFile(
			join(tempDir, "mid.j2"),
			"{% extends 'base.j2' %}{% block inner %}MID{% endblock %}",
		);
		const leaf1 =
			"{% extends 'mid.j2' %}{% block inner %}({{ super() }}){% endblock %}";
		expect(await render(leaf1)).toBe("[(MID)]");

		const leaf2 =
			"{% extends 'mid.j2' %}{% block b %}<{{ super() }}>{% endblock %}";
		expect(await render(leaf2)).toBe("<[MID]>");
	});

	it("preserves sibling macros and top-level set variables in imported files", async () => {
		await writeFile(
			join(tempDir, "lib.j2"),
			"{% set prefix = '>>' %}{% macro helper(v) %}{{ prefix }}{{ v }}{% endmacro %}{% macro card(x) %}[{{ helper(x) }}]{% endmacro %}",
		);
		expect(
			await render("{% from 'lib.j2' import card as box %}{{ box('ok') }}"),
		).toBe("[>>ok]");
		expect(
			await render("{% import 'lib.j2' as lib %}{{ lib.card('ok') }}"),
		).toBe("[>>ok]");
	});

	it("preserves top-level set and imports in child templates and supports scoped blocks", async () => {
		await writeFile(
			join(tempDir, "lib.j2"),
			"{% macro badge(t) %}<{{ t }}>{% endmacro %}",
		);
		await writeFile(
			join(tempDir, "base.j2"),
			"{% block body scoped %}default{% endblock %}",
		);
		const child =
			"{% extends 'base.j2' %}{% set label = 'VIP' %}{% from 'lib.j2' import badge %}{% block body scoped %}{{ badge(label) }}{% endblock %}";
		expect(await render(child)).toBe("<VIP>");
	});

	it("throws an explicit error when inheritance exceeds max depth", async () => {
		await writeFile(join(tempDir, "l0.j2"), "{% block a %}0{% endblock %}");
		for (let i = 1; i <= 12; i++) {
			await writeFile(
				join(tempDir, `l${i}.j2`),
				`{% extends 'l${i - 1}.j2' %}{% block a %}{{ super() }}-${i}{% endblock %}`,
			);
		}
		await expect(
			render("{% extends 'l12.j2' %}{% block a %}{{ super() }}{% endblock %}"),
		).rejects.toThrow("Maximum Jinja template composition depth");
	});

	it("throws an explicit error in compileShotputTemplate for extends/import", () => {
		expect(() =>
			compileShotputTemplate("{% extends 'base.j2' %}", {
				templateSyntax: "jinja2",
			}),
		).toThrow("does not support extends/import");
		expect(() =>
			compileShotputTemplate("{% from 'lib.j2' import m %}", {
				templateSyntax: "jinja2",
			}),
		).toThrow("does not support extends/import");
	});

	it("enforces allowedBasePaths (including symlinks) on extends and import", async () => {
		const outsideDir = join(
			tmpdir(),
			`shotput-outside-p2-${Date.now()}-${Math.random().toString(36).slice(2)}`,
		);
		await mkdir(outsideDir, { recursive: true });
		const outsideFile = join(outsideDir, "secret.j2");
		await writeFile(
			outsideFile,
			"{% block a %}SECRET{% endblock %}{% macro m() %}SECRET{% endmacro %}",
		);
		const linkPath = join(tempDir, "escape.j2");
		await symlink(outsideFile, linkPath);
		try {
			await expect(
				render("{% extends '../secret.j2' %}{% block a %}x{% endblock %}"),
			).rejects.toThrow("Potentially dangerous path pattern");
			await expect(
				render(`{% extends '${outsideFile}' %}{% block a %}x{% endblock %}`),
			).rejects.toThrow("Path traversal detected");
			await expect(
				render("{% extends 'escape.j2' %}{% block a %}x{% endblock %}"),
			).rejects.toThrow("Path traversal detected");
			await expect(
				render("{% from 'escape.j2' import m %}{{ m() }}"),
			).rejects.toThrow("Path traversal detected");
			await expect(
				render("{% import 'escape.j2' as s %}{{ s.m() }}"),
			).rejects.toThrow("Path traversal detected");
		} finally {
			await rm(outsideDir, { recursive: true, force: true });
		}
	});
});
