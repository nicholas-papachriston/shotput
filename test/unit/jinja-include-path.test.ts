import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { shotput } from "../../src";

describe("jinja2 include base path enforcement", () => {
	let rootDir: string;
	let allowedDir: string;
	let siblingDir: string;
	let outsideDir: string;

	beforeEach(async () => {
		rootDir = join(
			tmpdir(),
			`shotput-inc-path-${Date.now()}-${Math.random().toString(36).slice(2)}`,
		);
		allowedDir = join(rootDir, "ok");
		siblingDir = join(rootDir, "ok-other");
		outsideDir = join(rootDir, "outside");
		await mkdir(join(allowedDir, "pages"), { recursive: true });
		await mkdir(join(allowedDir, "partials"), { recursive: true });
		await mkdir(siblingDir, { recursive: true });
		await mkdir(outsideDir, { recursive: true });

		await writeFile(join(allowedDir, "a.j2"), "ALLOWED_A");
		await writeFile(join(allowedDir, "v1..2.j2"), "DOTS_IN_NAME");
		await writeFile(
			join(allowedDir, "partials", "up.j2"),
			"{% include '../a.j2' %}",
		);
		await writeFile(join(siblingDir, "secret.j2"), "SIBLING_SECRET");
		await writeFile(join(outsideDir, "secret.j2"), "OUTSIDE_SECRET");
	});

	afterEach(async () => {
		await rm(rootDir, { recursive: true, force: true });
	});

	it("allows includes inside allowedBasePaths including .. within allowed dir, filenames with .., leading slash, and symlinked templateDir", async () => {
		// 1. ../ inside allowedBasePaths (templateDir = ok/pages, allowed = [ok])
		const upRes = await shotput()
			.templateSyntax("jinja2")
			.templateDir(join(allowedDir, "pages"))
			.allowedBasePaths([allowedDir])
			.template("{% include '../a.j2' %}")
			.run();
		expect(upRes.error).toBeUndefined();
		expect(upRes.content).toBe("ALLOWED_A");

		// 2. ../ inside an included file (partials/up.j2 -> ../a.j2)
		const nestedUpRes = await shotput()
			.templateSyntax("jinja2")
			.templateDir(allowedDir)
			.allowedBasePaths([allowedDir])
			.template("{% include 'partials/up.j2' %}")
			.run();
		expect(nestedUpRes.error).toBeUndefined();
		expect(nestedUpRes.content).toBe("ALLOWED_A");

		// 3. Filename containing '..'
		const dotsRes = await shotput()
			.templateSyntax("jinja2")
			.templateDir(allowedDir)
			.allowedBasePaths([allowedDir])
			.template("{% include 'v1..2.j2' %}")
			.run();
		expect(dotsRes.error).toBeUndefined();
		expect(dotsRes.content).toBe("DOTS_IN_NAME");

		// 4. Leading slash resolves relative to templateDir (matching main)
		const slashRes = await shotput()
			.templateSyntax("jinja2")
			.templateDir(allowedDir)
			.allowedBasePaths([allowedDir])
			.template("{% include '/a.j2' %}")
			.run();
		expect(slashRes.error).toBeUndefined();
		expect(slashRes.content).toBe("ALLOWED_A");

		// 5. templateDir reached through a symbolic link pointing to allowedDir
		const dirLink = join(rootDir, "link-to-ok");
		await symlink(allowedDir, dirLink);
		const linkDirRes = await shotput()
			.templateSyntax("jinja2")
			.templateDir(dirLink)
			.allowedBasePaths([allowedDir])
			.template("{% include 'a.j2' %}")
			.run();
		expect(linkDirRes.error).toBeUndefined();
		expect(linkDirRes.content).toBe("ALLOWED_A");
	});

	it("refuses parent traversal outside allowedBasePaths", async () => {
		const res = await shotput()
			.templateSyntax("jinja2")
			.templateDir(allowedDir)
			.allowedBasePaths([allowedDir])
			.template("{% include '../outside/secret.j2' %}")
			.run();
		expect(res.error).toBeDefined();
		expect(res.error?.name).toBe("SecurityError");
		expect(res.content).toBeUndefined();
	});

	it("refuses sibling directory sharing the allowedBasePaths prefix (ok vs ok-other)", async () => {
		const res = await shotput()
			.templateSyntax("jinja2")
			.templateDir(allowedDir)
			.allowedBasePaths([allowedDir])
			.template("{% include '../ok-other/secret.j2' %}")
			.run();
		expect(res.error).toBeDefined();
		expect(res.error?.name).toBe("SecurityError");
		expect(res.content).toBeUndefined();
	});

	it("refuses symbolic links to outside files and outside directories", async () => {
		await symlink(
			join(outsideDir, "secret.j2"),
			join(allowedDir, "file-link.j2"),
		);
		await symlink(outsideDir, join(allowedDir, "dir-link"));

		const fileLinkRes = await shotput()
			.templateSyntax("jinja2")
			.templateDir(allowedDir)
			.allowedBasePaths([allowedDir])
			.template("{% include 'file-link.j2' %}")
			.run();
		expect(fileLinkRes.error).toBeDefined();
		expect(fileLinkRes.error?.name).toBe("SecurityError");

		const dirLinkRes = await shotput()
			.templateSyntax("jinja2")
			.templateDir(allowedDir)
			.allowedBasePaths([allowedDir])
			.template("{% include 'dir-link/secret.j2' %}")
			.run();
		expect(dirLinkRes.error).toBeDefined();
		expect(dirLinkRes.error?.name).toBe("SecurityError");
	});
});
