import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { shotput } from "../../src";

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
});
