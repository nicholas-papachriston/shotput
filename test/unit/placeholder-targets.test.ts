import {
	afterAll,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	spyOn,
} from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { type AddressInfo, type Server, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ShotputOverrides } from "../../src/builder/base";
import { shotput } from "../../src/index";
import { clearStatCache } from "../../src/template";
import { setHostLookupForTests } from "../../src/webRequest";

const HEAD = "---\nname: n\ndescription: d\n---\n";
let root = "";
let redis: Server;
let port = 0;
let connections = 0;
const asked: string[] = [];
let restoreFetch = (): void => undefined;

const settings = (
	template: string,
	x: string,
	more: ShotputOverrides = {},
): ShotputOverrides => ({
	templateDir: root,
	responseDir: join(root, "responses"),
	allowedBasePaths: [root],
	allowHttp: true,
	allowFunctions: true,
	allowedFunctionPaths: [root],
	allowRemoteSkills: true,
	skillsDir: join(root, "skills"),
	commandsDir: "commands",
	subagentsDir: "agents",
	redis: `redis://127.0.0.1:${port}`,
	// Nothing listens there, so a request ends at once on this machine.
	cloudflareR2Url: "127.0.0.1:1",
	s3AccessKeyId: "test",
	s3SecretAccessKey: "test",
	customSources: [
		{
			name: "own",
			canContainTemplates: false,
			matches: (path) => path.startsWith("own:") || path.startsWith("item "),
			resolve: async ({ rawPath, remainingLength }) => ({
				content: `<${rawPath}>`,
				remainingLength,
			}),
		},
	],
	enableContentLengthPlanning: false,
	maxRetries: 0,
	template,
	context: { x },
	...more,
});

const run = (template: string, x: string, more?: ShotputOverrides) =>
	shotput()
		.with(settings(template, x, more))
		.run();

beforeAll(async () => {
	root = realpathSync(mkdtempSync(join(tmpdir(), "test-temp-targets-")));
	const files: Record<string, string> = {
		"a.txt": "FILE",
		"a.yaml": "k: YAML",
		"out.md": `${HEAD}OUTSIDE`,
		"out/SKILL.md": `${HEAD}OUTSIDE`,
		"commands/c.md": `${HEAD}COMMAND`,
		"commands/sub/c.md": `${HEAD}COMMAND`,
		"commands-other/c.md": `${HEAD}OUTSIDE`,
		"agents/c.md": `${HEAD}AGENT`,
		"skills/c/SKILL.md": `${HEAD}SKILL`,
		"f.js": `export default async (result, _path, match, left) => ({
			operationResults: result.replace(match, "RAN"),
			combinedRemainingCount: left,
		});`,
	};
	for (const [path, text] of Object.entries(files)) {
		await Bun.write(join(root, path), text);
	}
	redis = createServer((socket) => {
		connections++;
		socket.on("error", () => undefined);
		socket.on("data", (data) => {
			const isHello = data.toString().includes("HELLO");
			socket.write(isHello ? "%1\r\n+proto\r\n:3\r\n" : "$4\r\nDATA\r\n");
		});
	});
	await new Promise<void>((done) => redis.listen(0, "127.0.0.1", done));
	port = (redis.address() as AddressInfo).port;
	setHostLookupForTests(async () => [{ address: "93.184.215.14" }]);
	const mocked = spyOn(globalThis, "fetch").mockImplementation((async (
		url: string,
		init: BunFetchRequestInit,
	) => {
		const { pathname } = new URL(url);
		asked.push(`${new Headers(init.headers).get("host")}${pathname}`);
		return new Response(
			pathname.endsWith("SKILL.md") ? `${HEAD}REMOTE` : "WEB",
		);
	}) as unknown as typeof fetch);
	restoreFetch = () => mocked.mockRestore();
});

afterAll(() => {
	restoreFetch();
	setHostLookupForTests(null);
	redis.close();
	rmSync(root, { recursive: true, force: true });
});

beforeEach(() => {
	clearStatCache();
	asked.length = 0;
	connections = 0;
});

const KIND = "A value cannot choose the kind of a placeholder";
const FUNCTION = "Nothing can be inserted into the path of a function";
const BUCKET = "Nothing can be inserted into the bucket of an S3 path";
const REPO = "Nothing can be inserted into the repository of a remote skill";
const REDIS = "Nothing can be inserted into a redis placeholder";

describe("a value that chooses the kind or the target fails the run", () => {
	it.each<[template: string, value: string, message: string]>([
		["{{{{context.x}}}}", "TemplateType.Function:./f.js", KIND],
		["{{{{context.x}}}}", "skill:c", KIND],
		["{{{{context.x}}}}", "skill:github:anthropics/skills/a", KIND],
		["{{{{context.x}}}}", "command:c", KIND],
		["{{{{context.x}}}}", "subagent:c", KIND],
		["{{{{context.x}}}}", "redis:///get:k", KIND],
		["{{{{context.x}}}}", "s3://bucket-a/k", KIND],
		["{{{{context.x}}}}", "own:1", KIND],
		["{{{{context.x}}}}", "item 1", KIND],
		["{{{{context.x}}}}", "yaml:./a.yaml", KIND],
		["{{{{context.x}}:c}}", "command", KIND],
		["{{sk{{context.x}}}}", "ill:c", KIND],
		["{{{{context.x}}skill:c}}", "", KIND],
		["{{TemplateType.Function:{{context.x}}}}", "./f.js", FUNCTION],
		["{{TemplateType.Function:./{{context.x}}.js}}", "f", FUNCTION],
		["{{TemplateType.Function:./f.js{{context.x}}}}", "", FUNCTION],
		["{{s3://{{context.x}}/k}}", "bucket-a", BUCKET],
		["{{s3://bucket{{context.x}}}}", "/k", BUCKET],
		["{{skill:{{context.x}}}}", "github:anthropics/skills/a", REPO],
		["{{skill:github:{{context.x}}/a}}", "anthropics/skills", REPO],
		["{{skill:github:anthropics/skills{{context.x}}}}", "/a", REPO],
		["{{redis://{{context.x}}/get:k}}", "127.0.0.1:1", REDIS],
		["{{redis:///{{context.x}}}}", "keys:*", REDIS],
		["{{redis:///get:{{context.x}}}}", "k", REDIS],
	])("%s with %p", async (template, value, message) => {
		const out = await run(template, value);
		expect(out.error?.message).toContain(message);
		expect(out.content ?? "").toBe("");
		const { stream } = await shotput().with(settings(template, value)).stream();
		await expect(new Response(stream).text()).rejects.toThrow(message);
		expect([asked, connections]).toEqual([[], 0]);
	});

	it("also from a parameter, a loop and a Jinja2 expression", async () => {
		await Bun.write(
			join(root, "commands", "f.md"),
			`${HEAD}{{TemplateType.Function:{{$p}}}}`,
		);
		await Bun.write(
			join(root, "f.j2"),
			"{% raw %}{{TemplateType.Function:{% endraw %}{{ x }}{% raw %}}}{% endraw %}",
		);
		for (const template of [
			"{{command:f p={{context.x}}}}",
			"{{#each context.list}}{{TemplateType.Function:{{context.__loop.item}}}}{{/each}}",
			"{{jinja:./f.j2}}",
		]) {
			const context = { x: "./f.js", list: ["./f.js"] };
			const out = await run(template, "", { context });
			expect(out.error?.message).toContain(FUNCTION);
		}
	});
});

describe("a value inside the target is used", () => {
	it.each<[template: string, value: string, content: string]>([
		["{{{{context.x}}}}", "./a.txt", "FILE"],
		["{{{{context.x}}}}", "https://example.com/a", "WEB"],
		["{{yaml:./{{context.x}}.yaml}}", "a", "YAML"],
		["{{command:{{context.x}}}}", "c", "COMMAND"],
		["{{command:{{context.x}}}}", "sub/../sub/c", "COMMAND"],
		["{{subagent:{{context.x}}}}", "c", "AGENT"],
		["{{skill:{{context.x}}}}", "c", "SKILL"],
		["{{skill:github:anthropics/skills/{{context.x}}}}", "a", "REMOTE"],
		["{{s3://bucket-a/u/{{context.x}}/k}}", "me", "s3://bucket-a/u/me/k"],
		["{{own:{{context.x}}}}", "a:b", "<own:a:b>"],
		["{{item {{context.x}}}}", "7", "<item 7>"],
	])("%s with %p", async (template, value, content) => {
		const out = await run(template, value);
		expect(out.error).toBeUndefined();
		expect(out.content).toContain(content);
	});

	it("and the template can write every kind itself", async () => {
		const out = await run(
			"{{TemplateType.Function:./f.js}} {{context.x}}",
			"X",
		);
		expect(out.content).toBe("RAN X");
		const stored = await run("{{redis:///get:k}} {{context.x}}", "X");
		expect(stored.content).toBe("DATA X");
	});
});

describe("a command, a subagent and a skill stay in their own folder", () => {
	it.each<[template: string, value: string]>([
		["{{command:{{context.x}}}}", "../out"],
		["{{command:{{context.x}}}}", "../commands-other/c"],
		["{{command:../out}}", ""],
		["{{subagent:{{context.x}}}}", "../out"],
		["{{skill:{{context.x}}}}", "../out"],
		["{{skill:{{context.x}}}}", "../out:full"],
	])("%s with %p", async (template, value) => {
		const { content } = await run(template, value);
		expect(content).toMatch(/^\[Security Error: .* is outside its folder\]$/);
	});
});
