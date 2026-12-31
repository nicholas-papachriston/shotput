import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ShotputOverrides } from "../../src/builder/base";
import { createConfig } from "../../src/config";
import { validateSqlitePath } from "../../src/db/sqlite";
import { shotput } from "../../src/index";
import { validateFunction, validatePath } from "../../src/security";

const TEXT = "the content";
const HEAD = "---\nname: n\ndescription: d\n---\n";
let root = "";
const at = (...parts: string[]): string => join(root, ...parts);

const run = (template: string, more: ShotputOverrides = {}) =>
	shotput()
		.with({
			templateDir: at("in"),
			responseDir: at("responses"),
			allowedBasePaths: [at("in")],
			allowHttp: false,
			enableContentLengthPlanning: false,
			maxRetries: 0,
			template,
			...more,
		})
		.run();

beforeAll(async () => {
	root = realpathSync(mkdtempSync(join(tmpdir(), "test-temp-folders-")));
	for (const folder of ["in", "in-other"]) {
		mkdirSync(at(folder, "s", "own"), { recursive: true });
		await Bun.write(at(folder, "a.txt"), TEXT);
		await Bun.write(at(folder, "big.txt"), TEXT.repeat(100));
		await Bun.write(at(folder, "big.yaml"), `k: ${TEXT.repeat(100)}`);
		await Bun.write(at(folder, "d", "b.txt"), TEXT);
		await Bun.write(at(folder, "a.yaml"), `k: ${TEXT}`);
		await Bun.write(at(folder, "a.j2"), TEXT);
		await Bun.write(at(folder, "c.md"), `${HEAD}${TEXT}`);
		await Bun.write(at(folder, "s", "own", "SKILL.md"), `${HEAD}${TEXT}`);
		await Bun.write(
			at(folder, "f.js"),
			`export default async (result, _path, match, left) => ({
				operationResults: result.replace(match, "${TEXT}"),
				combinedRemainingCount: left,
			});`,
		);
		const db = new Database(at(folder, "a.db"));
		db.run("CREATE TABLE t (x TEXT)");
		db.run("INSERT INTO t VALUES (?)", [TEXT]);
		db.close();
	}
});

afterAll(() => rmSync(root, { recursive: true, force: true }));

type Kind = [
	kind: string,
	template: (folder: string) => string,
	more: (folder: string) => ShotputOverrides,
];

const NO_MORE = (): ShotputOverrides => ({});

const KINDS: Kind[] = [
	["file", (folder) => `{{${at(folder, "a.txt")}}}`, NO_MORE],
	["folder", (folder) => `{{${at(folder, "d")}}}`, NO_MORE],
	["pattern", (folder) => `{{${at(folder, "*.txt")}}}`, NO_MORE],
	["yaml", (folder) => `{{yaml:${at(folder, "a.yaml")}}}`, NO_MORE],
	["jinja", (folder) => `{{jinja:${at(folder, "a.j2")}}}`, NO_MORE],
	[
		"command",
		() => "{{command:c}}",
		(folder) => ({ commandsDir: `../${folder}` }),
	],
	[
		"subagent",
		() => "{{subagent:c}}",
		(folder) => ({ subagentsDir: `../${folder}` }),
	],
	[
		"skill",
		() => "{{skill:own}}",
		(folder) => ({ skillsDir: at(folder, "s") }),
	],
	[
		"function",
		(folder) => `{{TemplateType.Function:${at(folder, "f.js")}}}`,
		() => ({ allowFunctions: true, allowedFunctionPaths: [at("in")] }),
	],
	[
		"sqlite",
		(folder) => `{{sqlite://${at(folder, "a.db")}/query:SELECT x FROM t}}`,
		() => ({ sqlite: true }),
	],
];

describe("an allowed folder", () => {
	it.each(KINDS)("holds a %s", async (_kind, template, more) => {
		const out = await run(template("in"), more("in"));
		expect(out.content).toContain(TEXT);
	});

	it.each(KINDS)(
		"does not hold a %s of a folder whose name begins the same",
		async (_kind, template, more) => {
			const out = await run(template("in-other"), more("in-other"));
			expect(out.content ?? "").not.toContain(TEXT);
			expect(`${out.error?.message} ${out.content}`).toMatch(
				/outside allowed paths|not in allowlist|Error reading sqlite/,
			);
		},
	);

	it("can be named with a slash at the end, and holds itself", () => {
		for (const entry of [at("in"), `${at("in")}/`, "/"]) {
			const config = createConfig({
				allowedBasePaths: [entry],
				allowFunctions: true,
				allowedFunctionPaths: [entry],
			});
			for (const path of [at("in"), at("in", "f.js")]) {
				expect(validatePath(config, path)).toBe(path);
				expect(validateSqlitePath(config, path, root)).toBe(path);
				expect(validateFunction(config, path)).toBe(path);
			}
		}
	});

	it("can be a single function file", () => {
		const config = createConfig({
			allowFunctions: true,
			allowedFunctionPaths: [at("in", "f.js")],
		});
		expect(validateFunction(config, at("in", "f.js"))).toBe(at("in", "f.js"));
		expect(() => validateFunction(config, at("in", "f.js2"))).toThrow(
			"not in allowlist",
		);
	});
});

it("the length planning asks only for the size of an allowed file", async () => {
	for (const [prefix, name] of [
		["", "big.txt"],
		["yaml:", "big.yaml"],
	]) {
		const plan = (folder: string) =>
			run(`{{${prefix}${at(folder, name ?? "")}}}`, {
				enableContentLengthPlanning: true,
				maxPromptLength: 500,
			});
		expect((await plan("in")).metadata?.resultMetadata).toEqual([]);
		expect((await plan("in-other")).content).toStartWith("[Security Error: ");
	}
});
