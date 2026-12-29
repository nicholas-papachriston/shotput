import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { shotput } from "../../src";

describe("jinja2 include allowedBasePaths enforcement", () => {
	let rootDir: string;
	let allowedDir: string;
	let outsideDir: string;

	beforeEach(async () => {
		rootDir = join(
			process.cwd(),
			`test-temp-jinja-include-sec-${Date.now()}-${Math.random().toString(36).slice(2)}`,
		);
		allowedDir = join(rootDir, "allowed");
		outsideDir = join(rootDir, "outside");
		await mkdir(allowedDir, { recursive: true });
		await mkdir(outsideDir, { recursive: true });
		await writeFile(join(allowedDir, "ok.j2"), "allowed-content");
		await writeFile(join(outsideDir, "secret.j2"), "outside-secret");
		await symlink(
			join(outsideDir, "secret.j2"),
			join(allowedDir, "link-out.j2"),
		);
	});

	afterEach(async () => {
		await rm(rootDir, { recursive: true, force: true });
	});

	it("allows includes inside allowedBasePaths", async () => {
		const res = await shotput()
			.templateSyntax("jinja2")
			.templateDir(allowedDir)
			.allowedBasePaths([allowedDir])
			.template("{% include 'ok.j2' %}")
			.run();
		expect(res.error).toBeUndefined();
		expect(res.content).toBe("allowed-content");
	});

	it("refuses parent-directory traversal includes", async () => {
		const res = await shotput()
			.templateSyntax("jinja2")
			.templateDir(allowedDir)
			.allowedBasePaths([allowedDir])
			.template("{% include '../outside/secret.j2' %}")
			.run();
		expect(res.error).toBeDefined();
		expect(res.content ?? "").not.toContain("outside-secret");
	});

	it("refuses absolute paths outside allowedBasePaths", async () => {
		const absPath = join(outsideDir, "secret.j2");
		const res = await shotput()
			.templateSyntax("jinja2")
			.templateDir(allowedDir)
			.allowedBasePaths([allowedDir])
			.template(`{% include '${absPath}' %}`)
			.run();
		expect(res.error).toBeDefined();
		expect(res.content ?? "").not.toContain("outside-secret");
	});

	it("refuses symbolic links pointing outside allowedBasePaths", async () => {
		const res = await shotput()
			.templateSyntax("jinja2")
			.templateDir(allowedDir)
			.allowedBasePaths([allowedDir])
			.template("{% include 'link-out.j2' %}")
			.run();
		expect(res.error).toBeDefined();
		expect(res.content ?? "").not.toContain("outside-secret");
	});
});
