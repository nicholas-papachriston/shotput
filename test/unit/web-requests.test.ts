import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	spyOn,
} from "bun:test";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { createServer, type Server } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TLSSocket } from "node:tls";
import { gzipSync } from "node:zlib";
import type { ShotputOverrides } from "../../src/builder/base";
import { createConfig } from "../../src/config";
import { shotput } from "../../src/index";
import { isPublicAddress } from "../../src/publicAddress";
import { validateUrl } from "../../src/security";
import { clearStatCache, findTemplateType } from "../../src/template";
import { TemplateType } from "../../src/types";
import {
	requestAddress,
	safeFetch,
	setHostLookupForTests,
} from "../../src/webRequest";

const PUBLIC = "93.184.215.14";
let root = "";
let looked: string[] = [];
let sent: string[] = [];
let headersSent: Headers[] = [];
let restoreFetch = (): void => undefined;

/** Names lead to these addresses, every other name to a public one. */
const lookUp = (names: Record<string, string[]> = {}): void => {
	setHostLookupForTests(async (host) => {
		looked.push(host);
		return (names[host] ?? [PUBLIC]).map((address) => ({ address }));
	});
};

type Answer = Response | Error | undefined;

/** Answer requests by "host/path"; `sent` lists what went out. */
const answer = (reply: (page: string, url: URL) => Answer): void => {
	restoreFetch();
	const mocked = spyOn(globalThis, "fetch").mockImplementation((async (
		input: string,
		init: BunFetchRequestInit,
	) => {
		const url = new URL(input);
		const headers = new Headers(init.headers);
		sent.push(`${init.method ?? "GET"} ${input} for ${headers.get("host")}`);
		headersSent.push(headers);
		const out = reply(`${headers.get("host")}${url.pathname}`, url);
		if (out instanceof Error) throw out;
		return out ?? new Response("page");
	}) as unknown as typeof fetch);
	restoreFetch = () => mocked.mockRestore();
};

const redirect = (location: string, status = 302): Response =>
	new Response("moved", { status, headers: { location } });

const run = (template: string, more: ShotputOverrides = {}) =>
	shotput()
		.with({
			templateDir: root,
			responseDir: join(root, "responses"),
			allowedBasePaths: [root],
			allowHttp: true,
			enableContentLengthPlanning: false,
			maxRetries: 0,
			template,
			...more,
		})
		.run();

const PRIVATE = "[Security Error: Access to private networks is not allowed:";

beforeAll(() => {
	root = realpathSync(mkdtempSync(join(tmpdir(), "test-temp-web-")));
});

afterAll(() => rmSync(root, { recursive: true, force: true }));

beforeEach(() => {
	looked = [];
	sent = [];
	headersSent = [];
	clearStatCache();
	lookUp();
	answer(() => undefined);
});

afterEach(() => {
	restoreFetch();
	restoreFetch = () => undefined;
	setHostLookupForTests(null);
});

describe("a web page", () => {
	it("is read from the address that was checked", async () => {
		const out = await run("{{https://example.com:8443/a?b=c}}", {
			enableContentLengthPlanning: true,
		});
		expect(out.content).toBe("page");
		expect(sent).toEqual([
			`HEAD https://${PUBLIC}:8443/a?b=c for example.com:8443`,
			`GET https://${PUBLIC}:8443/a?b=c for example.com:8443`,
		]);
	});

	it("is not asked for when one address of the name is private", async () => {
		lookUp({ "mixed.test": [PUBLIC, "10.0.0.1"], "six.test": ["fd00::1"] });
		for (const host of ["mixed.test", "six.test"]) {
			const out = await run(`{{http://${host}/}}`, {
				enableContentLengthPlanning: true,
			});
			expect(out.content).toBe(`${PRIVATE} ${host}]`);
		}
		expect(sent).toEqual([]);
	});

	it("is not asked for at a private address in any spelling", async () => {
		for (const host of [
			"localhost.",
			"a.LOCALHOST",
			"127.0.0.1.",
			"2130706433",
			"0x7f.1",
			"127.1",
			"[::1]",
			"[::ffff:127.0.0.1]",
			"[2002:7f00:1::]",
		]) {
			const out = await run(`{{http://${host}/}}`, {
				enableContentLengthPlanning: true,
			});
			expect(out.content).toStartWith(PRIVATE);
		}
		expect(looked).toEqual([]);
		expect(sent).toEqual([]);
	});

	it("is not asked for when the name has no address", async () => {
		setHostLookupForTests(async () => {
			throw new Error("ENOTFOUND");
		});
		const page = "http://example.com/";
		expect((await run(`{{${page}}}`)).content).toBe(`[Error fetching ${page}]`);
		lookUp({ "example.com": [] });
		expect((await run(`{{${page}}}`)).content).toBe(`[Error fetching ${page}]`);
		expect(sent).toEqual([]);
	});

	it("is read from the next address when one gives no answer", async () => {
		lookUp({ "example.com": ["2606:4700::1", "93.184.215.1", "93.184.215.2"] });
		answer((_page, url) =>
			url.hostname === "[2606:4700::1]" ? undefined : new Error("refused"),
		);
		expect((await run("{{http://example.com/}}")).content).toBe("page");
		expect(sent).toEqual([
			"GET http://93.184.215.1/ for example.com",
			"GET http://93.184.215.2/ for example.com",
			"GET http://[2606:4700::1]/ for example.com",
		]);
		sent = [];
		answer(() => new Response("no", { status: 500 }));
		await run("{{http://example.com/}}");
		expect(sent).toEqual(["GET http://93.184.215.1/ for example.com"]);
	});

	it("has one time limit, also for the look-up", async () => {
		setHostLookupForTests(() => new Promise(() => undefined));
		const out = await run("{{http://example.com/}}", { httpTimeout: 20 });
		expect(out.content).toBe("[Error: Request Timeout]");
		expect(sent).toEqual([]);
	});

	it("is not asked for at the next address after the time limit", async () => {
		lookUp({ "example.com": ["93.184.215.1", "93.184.215.2"] });
		const limit = new AbortController();
		answer(() => {
			limit.abort(new Error("too late"));
			return new Error("closed");
		});
		await expect(
			safeFetch(createConfig({}), "http://example.com/", {
				signal: limit.signal,
			}),
		).rejects.toThrow("closed");
		expect(sent).toEqual(["GET http://93.184.215.1/ for example.com"]);
	});

	it("can come from a custom source instead", async () => {
		const own = {
			name: "own",
			canContainTemplates: false,
			matches: (path: string) => path.startsWith("https://own.test/"),
			resolve: async () => ({ content: "own", remainingLength: 1 }),
		};
		const out = await run("{{https://own.test/a?b}}", { customSources: [own] });
		expect(out.content).toBe("own");
		expect(sent).toEqual([]);
	});
});

describe("a value in a web address", () => {
	const REFUSED = "Nothing can be inserted into the host of a web address";
	const VALUES = [
		".other.test/",
		"other.test/a?",
		"@other.test/",
		"/ok",
		"a",
		"",
	];
	const streamed = async (template: string, x: string): Promise<string> => {
		const { stream } = await shotput()
			.with({
				templateDir: root,
				allowedBasePaths: [root],
				allowHttp: true,
				template,
				context: { x, list: [x] },
			})
			.stream();
		return new Response(stream).text();
	};

	it.each([
		"{{https://api.example.com{{context.x}}}}",
		"{{ https://api.example.com:{{context.x}}/a }}",
		"{{https://api.{{context.x}}.com/a}}",
		"{{https://{{context.x}}.example.com/a}}",
		"{{https://{{context.x}}@example.com/a}}",
		"{{https:///api.example.com{{context.x}}/a}}",
		"{{https://api.example.com{{context.x}}?q=a/b}}",
		"{{#each context.list}}{{https://api.example.com{{context.__loop.item}}}}{{/each}}",
	])("fails the run in a host that is begun: %s", async (template) => {
		for (const x of VALUES) {
			const out = await run(template, { context: { x, list: [x] } });
			expect(out.error?.message).toContain(REFUSED);
			await expect(streamed(template, x)).rejects.toThrow(REFUSED);
		}
		expect(sent).toEqual([]);
	});

	it("fails the run in a Jinja file too, and before a scheme", async () => {
		await Bun.write(
			join(root, "host.j2"),
			"{% raw %}{{https://example.com{% endraw %}{{ x }}{% raw %}}}{% endraw %}",
		);
		for (const [template, x] of [
			["{{jinja:./host.j2}}", ".other.test/"],
			["{{{{context.x}}://example.com/}}", "https"],
			["{{https{{context.x}}example.com/}}", "://"],
			["{{https{{context.x}}example.com/}}", "://other.test/"],
			["{{https:{{context.x}}example.com/}}", "//other.test/"],
			["{{https:/{{context.x}}example.com/}}", "/other.test/"],
			["{{{{context.x}}//example.com/}}", "https:"],
			["{{{{context.x}}:/example.com/}}", "https://other.test/"],
			["{{{{context.x}}//example.com/}}", "https://other.test/?"],
			["{{{{context.x}}://example.com/}}", "https://other.test/"],
		]) {
			const out = await run(template ?? "", { context: { x } });
			expect(out.error?.message).toContain(REFUSED);
		}
		expect(sent).toEqual([]);
	});

	it.each<[template: string, x: string, page: string]>([
		["{{https://a.test/{{context.x}}}}", "@b.test/c", "/@b.test/c for a.test"],
		["{{https://a.test/{{context.x}}}}", "//b.test/", "///b.test/ for a.test"],
		["{{https://a.test/u/{{context.x}}/i}}", "n", "/u/n/i for a.test"],
		["{{https://a.test?q={{context.x}}}}", "@b.test", "/?q=@b.test for a.test"],
		["{{https://{{context.x}}/i}}", "b.test", "/i for b.test"],
		["{{https://{{context.x}}}}", "b.test/i", "/i for b.test"],
		["{{https://{{context.x}}?q=1}}", "b.test", "/?q=1 for b.test"],
		[
			"{{{{context.x}}/{{context.x}}}}",
			"https://b.test",
			"/https://b.test for b.test",
		],
		["{{{{context.x}}/i}}", "https://b.test", "/i for b.test"],
		["{{{{context.x}}/{{context.y}}/i}}", "https://b.test", "/n/i for b.test"],
		[
			"{{{{context.x}}//{{context.y}}/i}}",
			"https://b.test",
			"//n/i for b.test",
		],
		["{{{{context.x}}}}", "https://b.test/i", "/i for b.test"],
	])("can be after the host or all of it: %s", async (template, x, page) => {
		const context = { x, y: "n" };
		expect((await run(template, { context })).content).toBe("page");
		expect(sent).toEqual([`GET https://${PUBLIC}${page}`]);
	});
});

describe("a redirect", () => {
	it("is a new request with its own check", async () => {
		answer((page) => {
			if (page === "one.test/a") return redirect("/b", 301);
			if (page === "one.test/b") return redirect("https://two.test/c", 307);
			return undefined;
		});
		expect((await run("{{http://one.test/a}}")).content).toBe("page");
		expect(looked).toEqual(["one.test", "one.test", "two.test"]);
		expect(sent).toEqual([
			`GET http://${PUBLIC}/a for one.test`,
			`GET http://${PUBLIC}/b for one.test`,
			`GET https://${PUBLIC}/c for two.test`,
		]);
	});

	it("does not lead to a private address or another protocol", async () => {
		lookUp({ "inside.test": ["192.168.0.1"] });
		for (const target of [
			"http://127.0.0.1/",
			"http://[::1]/",
			"http://localhost/",
			"http://inside.test/",
			"file:///etc/hosts",
		]) {
			sent = [];
			answer(() => redirect(target));
			const out = await run("{{http://one.test/a}}");
			expect(out.content).toStartWith("[Security Error: ");
			expect(sent).toEqual([`GET http://${PUBLIC}/a for one.test`]);
		}
	});

	it("does not leave the allow list", async () => {
		for (const target of [
			"http://two.test/api/",
			"http://one.test:81/api/",
			"http://one.test/other",
		]) {
			sent = [];
			answer(() => redirect(target));
			const out = await run("{{http://one.test/api/a}}", {
				allowedDomains: ["one.test/api"],
			});
			expect(out.content).toStartWith("[Security Error: Domain not in");
			expect(sent).toHaveLength(1);
		}
	});

	it("can follow another one, up to five times", async () => {
		answer((_page, url) => redirect(`/${Number(url.pathname.slice(1)) + 1}`));
		const out = await run("{{http://one.test/0}}");
		expect(out.content).toBe("[Error fetching http://one.test/0]");
		expect(sent).toHaveLength(6);
	});

	it("takes a login and other headers only to the same origin", async () => {
		answer((page) => {
			if (page === "one.test/a") return redirect("/b");
			if (page === "one.test/b") return redirect("http://two.test/c");
			return undefined;
		});
		await safeFetch(createConfig({}), "http://me:pw@one.test/a", {
			headers: { Accept: "text/plain", "X-Key": "k" },
		});
		expect(sent).toEqual([
			`GET http://me:pw@${PUBLIC}/a for one.test`,
			`GET http://me:pw@${PUBLIC}/b for one.test`,
			`GET http://${PUBLIC}/c for two.test`,
		]);
		expect(headersSent.map((headers) => headers.get("x-key"))).toEqual([
			"k",
			"k",
			null,
		]);
		expect(headersSent[2]?.get("accept")).toBe("text/plain");
	});
});

describe("isPublicAddress", () => {
	const ranges: [first: string, last: string, below: string, above: string][] =
		[
			["0.0.0.0", "0.255.255.255", "", "1.0.0.0"],
			["10.0.0.0", "10.255.255.255", "9.255.255.255", "11.0.0.0"],
			["100.64.0.0", "100.127.255.255", "100.63.255.255", "100.128.0.0"],
			["127.0.0.0", "127.255.255.255", "126.255.255.255", "128.0.0.0"],
			["168.63.129.16", "168.63.129.16", "168.63.129.15", "168.63.129.17"],
			["169.254.0.0", "169.254.255.255", "169.253.255.255", "169.255.0.0"],
			["172.16.0.0", "172.31.255.255", "172.15.255.255", "172.32.0.0"],
			["192.0.0.0", "192.0.0.255", "191.255.255.255", "192.0.1.0"],
			["192.0.2.0", "192.0.2.255", "192.0.1.255", "192.0.3.0"],
			["192.88.99.0", "192.88.99.255", "192.88.98.255", "192.88.100.0"],
			["192.168.0.0", "192.168.255.255", "192.167.255.255", "192.169.0.0"],
			["198.18.0.0", "198.19.255.255", "198.17.255.255", "198.20.0.0"],
			["198.51.100.0", "198.51.100.255", "198.51.99.255", "198.51.101.0"],
			["203.0.113.0", "203.0.113.255", "203.0.112.255", "203.0.114.0"],
			["224.0.0.0", "255.255.255.255", "223.255.255.255", ""],
			["::", "1fff:ffff::", "", "2000::"],
			["2001::", "2001:1ff:ffff::", "2000:ffff::", "2001:200::"],
			["2001:db8::", "2001:db8:ffff::", "2001:db7:ffff::", "2001:db9::"],
			["2002::", "2002:ffff::", "2001:ffff::", "2003::"],
			["3fff::", "3fff:fff:ffff::", "3ffe:ffff::", "3fff:1000::"],
			["4000::", "ffff:ffff::", "3fff:ffff::", ""],
		];
	it.each(ranges)("%s to %s is not public", (first, last, below, above) => {
		expect([first, last].map(isPublicAddress)).toEqual([false, false]);
		for (const next of [below, above].filter((address) => address !== "")) {
			expect([next, isPublicAddress(next)]).toEqual([next, true]);
		}
	});

	it("looks at the IPv4 address in an IPv6 address", () => {
		for (const prefix of ["::ffff:", "0:0:0:0:0:ffff:", "64:ff9b::"]) {
			expect(isPublicAddress(`${prefix}93.184.215.14`)).toBe(true);
			for (const inner of ["127.0.0.1", "10.0.0.0", "0.0.0.0", "0.0.0.1"]) {
				expect(isPublicAddress(`${prefix}${inner}`)).toBe(false);
			}
		}
		expect(isPublicAddress("64:ff9b:1::5db8:d70e")).toBe(false);
		expect(isPublicAddress("2002:5db8:d70e::")).toBe(false);
	});

	it("is false for what is no address", () => {
		for (const text of ["", "example.com", "127.1", "2606:4700::1%en0"]) {
			expect(isPublicAddress(text)).toBe(false);
		}
	});
});

describe("allowedDomains", () => {
	const isAllowed = (entry: string, url: string): boolean => {
		try {
			validateUrl(
				createConfig({ allowHttp: true, allowedDomains: [entry] }),
				url,
			);
			return true;
		} catch (error) {
			expect(String(error)).toContain("Domain not in allowlist");
			return false;
		}
	};
	it.each<[entry: string, url: string, allowed: boolean]>([
		["example.com", "https://example.com", true],
		["example.com", "https://EXAMPLE.com./a?b#c", true],
		["Example.com", "http://example.com:80/a", true],
		["example.com", "https://a.example.com/", false],
		["example.com", "https://example.com:8443/", false],
		["example.com", "https://example.com@other.test/", false],
		["example.com:8443", "https://example.com:8443/a", true],
		["example.com:8443", "https://example.com/a", false],
		["example.com:443", "https://example.com/a", true],
		["example.com:443", "http://example.com/a", false],
		[".example.com", "https://a.b.example.com/", true],
		[".example.com", "https://example.com/", false],
		[".example.com", "https://aexample.com/", false],
		[".example.com", "https://a.exampleXcom/", false],
		[".example.com", "https://other.test?.example.com", false],
		[".example.com", "https://other.test#.example.com/", false],
		[".example.com", "https://other.test\\.example.com/", false],
		["example.com/api", "https://example.com/api", true],
		["example.com/api/", "https://example.com/api/x?y", true],
		["example.com/api", "https://example.com/apis", false],
		["example.com/api", "https://example.com/api/../x", false],
		["example.com/api", "https://example.com/api/..%2fx", false],
		["bücher.example", "https://xn--bcher-kva.example/", true],
	])("%s with %s: %p", (entry, url, allowed) => {
		expect(isAllowed(entry, url)).toBe(allowed);
	});

	it.each([
		"",
		" ",
		"https://example.com",
		"*.example.com",
		"a b",
		"a.com?b",
		"a.com:99999",
	])("the entry %p is an error, and nothing is sent", async (entry) => {
		const out = await run("{{https://example.com/}}", {
			allowedDomains: [entry],
			enableContentLengthPlanning: true,
		});
		expect(out.content).toStartWith(
			`[Security Error: Invalid entry in allowedDomains: "${entry}".`,
		);
		expect(sent).toEqual([]);
	});
});

describe("a remote skill", () => {
	const skill = "---\nname: n\ndescription: d\n---\nBody";
	const load = (path: string) =>
		run(`{{skill:github:${path}}}`, {
			allowRemoteSkills: true,
			allowHttp: false,
			allowedDomains: ["example.com"],
		});

	it("is read from its repository", async () => {
		answer(() => new Response(skill));
		const out = await load("anthropics/skills/own");
		expect(out.content).toBe("## Skill: n\n\n**Description:** d\n\nBody");
		expect(sent).toEqual([
			`GET https://${PUBLIC}/anthropics/skills/main/skills/own/SKILL.md for raw.githubusercontent.com`,
		]);
	});

	it.each([
		"anthropics/skills/../../../../other/repo/x",
		"anthropics/skills/..%2f..%2fx",
		"anthropics/skills/..%5cx",
		"anthropics/skills/..\\..\\x",
		"anthropics/skills/%2e%2e/%2e%2e/x",
		"anthropics/skills/x?y",
		"anthropics/skills/x#y",
	])("does not leave its repository: %s", async (path) => {
		answer(() => new Response(skill));
		for (const name of [path, `${path}:full`]) {
			expect((await load(name)).content).toStartWith("[Security Error: ");
		}
		expect(sent).toEqual([]);
	});

	it("needs a repository of the form owner/name", async () => {
		answer(() => new Response(skill));
		const own = await run("{{skill:github:a/.github/s}}", {
			allowRemoteSkills: true,
			allowedSkillSources: [],
		});
		expect(own.content).toStartWith("## Skill: n");
		sent = [];
		for (const source of ["../x", "a/..", "a/.", "a%2fb/c"]) {
			const out = await run(`{{skill:github:${source}/s}}`, {
				allowRemoteSkills: true,
				allowedSkillSources: [],
			});
			expect(out.content).toStartWith("[Security Error: Invalid remote skill");
		}
		expect(sent).toEqual([]);
	});

	it("is not read from another place after a redirect", async () => {
		for (const target of [
			"https://other.test/a",
			"/other/repo/main/skills/x",
			"/anthropics/skills/main/skills/..%2f..%2fx",
		]) {
			sent = [];
			answer(() => redirect(target));
			const out = await load("anthropics/skills/own");
			expect(out.content).toStartWith("[Security Error: Remote skill is");
			expect(sent).toHaveLength(1);
		}
	});
});

it("an address is not a glob, whatever characters it has", async () => {
	const type = (path: string) => findTemplateType(path, path, createConfig({}));
	expect(await type("https://example.com/a?b=[c]*")).toBe(TemplateType.Http);
	expect(await type("http://[::1]/")).toBe(TemplateType.Http);
	expect(await type("s3://bucket/a*")).toBe(TemplateType.S3);
	expect(await type("/data/*.md")).toBe(TemplateType.Glob);
});

describe("requestAddress", () => {
	let server: Server;
	let base = "";
	let certificate = "";
	const names: string[] = [];
	const ask = (host: string, path = "/", init: BunFetchRequestInit = {}) =>
		requestAddress(new URL(`https://${host}:${base}${path}`), "127.0.0.1", {
			tls: { ca: certificate },
			...init,
		});

	beforeAll(async () => {
		const made = Bun.spawnSync(
			[
				..."openssl req -x509 -newkey rsa:2048 -nodes -days 2".split(" "),
				..."-keyout key.pem -out cert.pem -subj /CN=right.test".split(" "),
				..."-addext subjectAltName=DNS:right.test".split(" "),
			],
			{ cwd: root },
		);
		expect(made.exitCode).toBe(0);
		certificate = readFileSync(join(root, "cert.pem"), "utf8");
		server = createServer(
			{
				key: readFileSync(join(root, "key.pem")),
				cert: certificate,
				SNICallback: (name, done) => {
					names.push(name);
					done(null);
				},
			},
			(request, response) => {
				if (request.url === "/zip") {
					response.setHeader("content-encoding", "gzip");
					response.end(gzipSync("unpacked"));
				} else if (request.url === "/moved") {
					response.writeHead(302, { location: "/" }).end();
				} else {
					response.end(
						`${request.headers.host} ${request.headers.authorization}`,
					);
				}
			},
		);
		await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
		base = String((server.address() as AddressInfo).port);
	});

	afterAll(() => server.close());

	beforeEach(() => restoreFetch());

	it("sends the name of the host, and its login", async () => {
		names.length = 0;
		expect(await (await ask("right.test")).text()).toBe(
			`right.test:${base} undefined`,
		);
		expect(names).toEqual(["right.test"]);
		names.length = 0;
		expect((await ask("right.test.")).status).toBe(200);
		expect(names).toEqual(["right.test"]);
		expect(await (await ask("me:pw@right.test")).text()).toBe(
			`right.test:${base} Basic ${btoa("me:pw")}`,
		);
	});

	it("never uses the connection of another request", async () => {
		const ports: unknown[] = [];
		const plain = createHttpServer((request, response) => {
			ports.push(request.socket.remotePort);
			response.end("page");
		});
		await new Promise<void>((done) => plain.listen(0, "127.0.0.1", done));
		const { port } = plain.address() as AddressInfo;
		const onConnect = (socket: TLSSocket) => secure.push(socket.remotePort);
		const secure: unknown[] = [];
		server.on("secureConnection", onConnect);
		const hosts = [
			"right.test",
			"right.test",
			"a:1@right.test",
			"b:2@right.test",
		];
		try {
			for (const host of [...hosts, "other.test"]) {
				const url = new URL(`http://${host}:${port}/`);
				await (await requestAddress(url, "127.0.0.1")).text();
			}
			for (const host of hosts) {
				await (await ask(host, "/", { keepalive: true })).text();
			}
		} finally {
			server.off("secureConnection", onConnect);
			plain.close();
		}
		expect(new Set(ports).size).toBe(5);
		expect(new Set(secure).size).toBe(4);
	});

	it("needs a certificate for the name, also after a right one", async () => {
		await (await ask("right.test")).text();
		await expect(ask("wrong.test")).rejects.toThrow(
			"ERR_TLS_CERT_ALTNAME_INVALID",
		);
		await expect(ask("127.0.0.1")).rejects.toThrow(
			"ERR_TLS_CERT_ALTNAME_INVALID",
		);
		await expect(ask("right.test", "/", { tls: {} })).rejects.toThrow(
			"self signed",
		);
	});

	it("unpacks the page, and does not follow a redirect", async () => {
		expect(await (await ask("right.test", "/zip")).text()).toBe("unpacked");
		expect((await ask("right.test", "/moved")).status).toBe(302);
	});
});
