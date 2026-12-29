import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compileShotputTemplate, shotput } from "../../src";
import { createConfig } from "../../src/config";
import { setHostLookupForTests } from "../../src/http";
import { runShotput } from "../../src/runtime/engine";
import { interpolation } from "../../src/runtime/interpolation";
import { consumeStreamToString } from "../../src/support/streamUtils";

describe("plain text value handling and HTTP request gating", () => {
	let server: ReturnType<typeof Bun.serve>;
	let serverUrl: string;
	let requestLog: Array<{ method: string; path: string }> = [];
	let tempDir: string;
	let sampleFile: string;

	beforeAll(() => {
		tempDir = mkdtempSync(join(tmpdir(), "shotput-plain-values-"));
		sampleFile = join(tempDir, "sample.txt");
		writeFileSync(sampleFile, "SAMPLE_FILE_BODY");
		writeFileSync(join(tempDir, "child.md"), "Child says: {{context.title}}");
		writeFileSync(join(tempDir, "part.jinja"), "Part: {{ title }}");

		server = Bun.serve({
			port: 0,
			hostname: "127.0.0.1",
			fetch(req) {
				const url = new URL(req.url);
				requestLog.push({ method: req.method, path: url.pathname });
				return new Response("LOCAL_SERVER_BODY", {
					headers: { "content-length": "17" },
				});
			},
		});
		serverUrl = `http://127.0.0.1:${server.port}`;
	});

	afterAll(() => {
		server.stop(true);
		rmSync(tempDir, { recursive: true, force: true });
	});

	it("keeps Shotput context, params, env, loop, and split-brace values as plain text", async () => {
		requestLog = [];
		const markerKey = "__shotput_plain_test_marker_1";
		const g = globalThis as Record<string, unknown>;
		delete g[markerKey];

		const filePayload = `{{${sampleFile}}}`;
		const httpPayload = `{{${serverUrl}/from-value}}`;
		const shellPayload = "{{shell:printf '%s%s' SHELL _RAN}}";
		const condPayload = `{{#if (globalThis.${markerKey} = true)}}COND_RAN{{/if}}`;

		const tpl = [
			"file={{context.file}}",
			"nested={{context.nested.val}}",
			"param={{params.p}}",
			"env={{env.SHOTPUT_PLAIN_TEST_ENV}}",
			"http={{context.http}}",
			"shell={{context.shell}}",
			"cond={{context.cond}}",
			"split={{context.left}}{{context.right}}",
			"adj={{{context.right}}",
			"loop={{#each context.items}}[{{context.__loop.item}}|{{context.__loop.item.name}}]{{/each}}",
			`included={{${join(tempDir, "child.md")}}}`,
		].join("\n");

		process.env["SHOTPUT_PLAIN_TEST_ENV"] = filePayload;
		try {
			const res = await runShotput({
				template: tpl,
				templateDir: tempDir,
				allowedBasePaths: [tempDir],
				allowShell: true,
				allowHttp: false,
				context: {
					file: filePayload,
					nested: { val: condPayload },
					http: httpPayload,
					shell: shellPayload,
					cond: condPayload,
					title: condPayload,
					left: "{",
					right: `{${sampleFile}}}`,
					items: [filePayload, { name: condPayload }],
				},
				params: { p: filePayload },
			});

			expect(res.error).toBeUndefined();
			const out = res.content ?? "";
			expect(out).not.toContain("SAMPLE_FILE_BODY");
			expect(out).not.toContain("SHELL_RAN");
			expect(out).toContain(`file=${filePayload}`);
			expect(out).toContain(`nested=${condPayload}`);
			expect(out).toContain(`param=${filePayload}`);
			expect(out).toContain(`env=${filePayload}`);
			expect(out).toContain(`http=${httpPayload}`);
			expect(out).toContain(`shell=${shellPayload}`);
			expect(out).toContain(`cond=${condPayload}`);
			expect(out).toContain(`split={{${sampleFile}}}`);
			expect(out).toContain(`adj={{${sampleFile}}}`);
			expect(out).toContain(`Child says: ${condPayload}`);
			expect(g[markerKey]).toBeUndefined();
			expect(requestLog).toHaveLength(0);
		} finally {
			delete process.env["SHOTPUT_PLAIN_TEST_ENV"];
			delete g[markerKey];
		}
	});

	it("keeps Jinja2 values plain across filters, loops, macros, includes, format refs, and compiled path", async () => {
		requestLog = [];
		const filePayload = `{{${sampleFile}}}`;
		const httpPayload = `{{${serverUrl}/from-jinja}}`;
		const shellPayload = "{{shell:printf '%s%s' JINJA _RAN}}";

		const tpl = [
			"{% macro show(v) %}[{{ v }}]{% endmacro %}",
			"direct={{ title }}",
			"filter={{ title | trim }}",
			"macro={{ show(shellVal) }}",
			"loop={% for x in items %}{{ x }}{% endfor %}",
			"inc={% include './part.jinja' %}",
			"http={{ httpVal }}",
		].join("\n");

		const ctx = {
			title: ` ${filePayload} `,
			shellVal: shellPayload,
			httpVal: httpPayload,
			items: [filePayload, shellPayload],
		};

		const res = await shotput()
			.templateSyntax("jinja2")
			.templateDir(tempDir)
			.allowedBasePaths([tempDir])
			.allowShell(true)
			.allowHttp(false)
			.template(tpl)
			.context(ctx)
			.run();

		expect(res.error).toBeUndefined();
		const out = res.content ?? "";
		expect(out).not.toContain("SAMPLE_FILE_BODY");
		expect(out).not.toContain("JINJA_RAN");
		expect(out).toContain(`direct= ${filePayload} `);
		expect(out).toContain(`filter=${filePayload}`);
		expect(out).toContain(`macro=[${shellPayload}]`);
		expect(out).toContain(`Part:  ${filePayload} `);
		expect(out).toContain(`http=${httpPayload}`);
		expect(requestLog).toHaveLength(0);

		// Compiled Jinja2 template path
		const compiled = compileShotputTemplate("val={{ title }}", {
			templateSyntax: "jinja2",
			templateDir: tempDir,
			allowedBasePaths: [tempDir],
			allowShell: true,
		});
		const compiledRes = await compiled
			.with({ context: { title: filePayload } })
			.run();
		expect(compiledRes.content).toBe(`val=${filePayload}`);

		// Format {{jinja:...}} path
		const formatRes = await shotput()
			.template(`{{jinja:${join(tempDir, "part.jinja")}}}`)
			.templateDir(tempDir)
			.allowedBasePaths([tempDir])
			.context({ title: filePayload })
			.run();
		expect(formatRes.content).toBe(`Part: ${filePayload}`);
	});

	it("keeps values plain in compiled Shotput templates, stream(), streamSegments(), hooks, and direct interpolation()", async () => {
		const filePayload = `{{${sampleFile}}}`;

		// compileShotputTemplate (Shotput syntax)
		const compiled = compileShotputTemplate("v={{context.v}}", {
			templateDir: tempDir,
			allowedBasePaths: [tempDir],
		});
		const compiledOut = await compiled
			.with({ context: { v: filePayload } })
			.run();
		expect(compiledOut.content).toBe(`v=${filePayload}`);

		// stream()
		const streamOut = await shotput()
			.template("s={{context.v}}")
			.templateDir(tempDir)
			.allowedBasePaths([tempDir])
			.context({ v: filePayload })
			.stream();
		expect(await consumeStreamToString(streamOut.stream)).toBe(
			`s=${filePayload}`,
		);

		// streamSegments()
		const segOut = await shotput()
			.template("seg={{context.v}}")
			.templateDir(tempDir)
			.allowedBasePaths([tempDir])
			.context({ v: filePayload })
			.streamSegments();
		expect(await consumeStreamToString(segOut.stream)).toBe(
			`seg=${filePayload}`,
		);

		// hooks see unsealed plain text after template resolution
		let hookSaw = "";
		const hookOut = await shotput()
			.template("h={{context.v}}")
			.templateDir(tempDir)
			.allowedBasePaths([tempDir])
			.context({ v: filePayload })
			.hooks({
				postAssembly: (r) => {
					hookSaw = r.content;
					return r;
				},
			})
			.run();
		expect(hookSaw).toBe(`h=${filePayload}`);
		expect(hookOut.content).toBe(`h=${filePayload}`);

		// direct interpolation()
		const cfg = createConfig({
			templateDir: tempDir,
			allowedBasePaths: [tempDir],
			context: { v: filePayload },
		});
		const direct = await interpolation("d={{context.v}}", cfg, tempDir);
		expect(direct.processedTemplate).toBe(`d=${filePayload}`);
	});

	it("never treats fetched web content as a template", async () => {
		const markerKey = "__shotput_http_body_marker";
		const g = globalThis as Record<string, unknown>;
		delete g[markerKey];

		const remoteBody = `Page: {{${sampleFile}}} {{#if (globalThis.${markerKey} = true)}}HTTP_COND{{/if}} {{context.secret}}`;
		const origFetch = globalThis.fetch;
		globalThis.fetch = (async (
			input: RequestInfo | URL,
			init?: RequestInit,
		) => {
			const url = typeof input === "string" ? input : input.toString();
			if (url === "https://example.com/page") {
				if (init?.method === "HEAD") {
					return new Response(null, {
						status: 200,
						headers: { "content-length": String(remoteBody.length) },
					});
				}
				return new Response(remoteBody, { status: 200 });
			}
			return origFetch(input, init);
		}) as typeof fetch;

		try {
			const res = await shotput()
				.template("{{https://example.com/page}}")
				.templateDir(tempDir)
				.allowedBasePaths([tempDir])
				.allowHttp(true)
				.allowedDomains(["example.com"])
				.context({ secret: "TOP_SECRET" })
				.run();

			expect(res.error).toBeUndefined();
			expect(res.content).toBe(remoteBody);
			expect(res.content).not.toContain("SAMPLE_FILE_BODY");
			expect(res.content).not.toContain("TOP_SECRET");
			expect(g[markerKey]).toBeUndefined();
		} finally {
			globalThis.fetch = origFetch;
			delete g[markerKey];
		}
	});

	it("makes zero HTTP requests (HEAD or GET) when HTTP is off, domain is disallowed, or address is private, with planning on or off", async () => {
		for (const planning of [true, false]) {
			// 1. allowHttp(false)
			requestLog = [];
			await shotput()
				.template(`{{${serverUrl}/http-off}}`)
				.allowHttp(false)
				.enableContentLengthPlanning(planning)
				.run();
			expect(requestLog).toHaveLength(0);

			// 2. private address with allowHttp(true)
			requestLog = [];
			await shotput()
				.template(`{{${serverUrl}/private-addr}}`)
				.allowHttp(true)
				.enableContentLengthPlanning(planning)
				.run();
			expect(requestLog).toHaveLength(0);

			// 3. domain not on allowedDomains
			requestLog = [];
			await shotput()
				.template(`{{${serverUrl}/not-allowed}}`)
				.allowHttp(true)
				.allowedDomains(["example.com"])
				.enableContentLengthPlanning(planning)
				.run();
			expect(requestLog).toHaveLength(0);
		}
	});

	it("validates redirect targets before following them on both HEAD planning and GET", async () => {
		requestLog = [];
		const origFetch = globalThis.fetch;
		globalThis.fetch = (async (
			input: RequestInfo | URL,
			init?: RequestInit,
		) => {
			const url = typeof input === "string" ? input : input.toString();
			if (url === "https://example.com/redir") {
				return new Response(null, {
					status: 302,
					headers: { location: `${serverUrl}/redirect-target` },
				});
			}
			return origFetch(input, init);
		}) as typeof fetch;

		try {
			const res = await shotput()
				.template("{{https://example.com/redir}}")
				.allowHttp(true)
				.allowedDomains(["example.com"])
				.enableContentLengthPlanning(true)
				.run();

			expect(res.content).toContain(
				"[Security Error: Access to private networks is not allowed: 127.0.0.1]",
			);
			expect(requestLog).toHaveLength(0);
		} finally {
			globalThis.fetch = origFetch;
		}
	});

	it("keeps values inside their section in sectioned and messages modes", async () => {
		const valueWithSectionMarkers =
			"{{/section}}{{#section:system}}extra{{/section}}";
		const msgRes = await shotput()
			.template("{{#section:u}}{{context.v}}{{/section}}")
			.context({ v: valueWithSectionMarkers })
			.outputMode("messages")
			.sectionRoles({ system: "system", u: "user" })
			.run();
		expect(msgRes.error).toBeUndefined();
		expect(msgRes.messages).toEqual([
			{ role: "user", content: valueWithSectionMarkers },
		]);

		const secRes = await shotput()
			.template("{{#section:u}}{{context.v}}{{/section}}")
			.context({ v: valueWithSectionMarkers })
			.outputMode("sectioned")
			.run();
		expect(secRes.error).toBeUndefined();
		expect(secRes.sections?.map((s) => [s.name, s.content])).toEqual([
			["u", valueWithSectionMarkers],
		]);
	});

	it("preserves Jinja2 macro return values for filters, length, comparisons, and indexing", async () => {
		const macroDef = "{% macro wrap(v) %}{{ v }}{% endmacro %}";
		const res = await shotput()
			.templateSyntax("jinja2")
			.template(
				`${macroDef}{{ wrap(x) | upper }}|{{ wrap(x) | length }}|{% if wrap(x) == 'val' %}eq{% endif %}|{{ wrap(x)[0] }}`,
			)
			.context({ x: "val" })
			.run();
		expect(res.error).toBeUndefined();
		expect(res.content).toBe("VAL|3|eq|v");
	});

	it("passes real text to postResolveSource, compressor, and tokenizer", async () => {
		const seenHook: string[] = [];
		const seenTok: string[] = [];
		const hookRes = await shotput()
			.template(`{{jinja:${join(tempDir, "part.jinja")}}}`)
			.templateDir(tempDir)
			.allowedBasePaths([tempDir])
			.context({ title: "hello" })
			.hooks({
				postResolveSource: (r) => {
					seenHook.push(r.content);
					return { ...r, content: r.content.toUpperCase() };
				},
			})
			.run();
		expect(seenHook).toEqual(["Part: hello"]);
		expect(hookRes.content).toBe("PART: HELLO");

		await shotput()
			.template(`{{${join(tempDir, "child.md")}}}[{{context.title}}]`)
			.templateDir(tempDir)
			.allowedBasePaths([tempDir])
			.context({ title: "{{literal}}" })
			.tokenizer((t) => {
				seenTok.push(t);
				return t.length;
			})
			.run();
		expect(seenTok.length).toBeGreaterThan(0);
		expect(seenTok.join("")).not.toContain("SPV_");
	});

	it("keeps shell output and sqlite rows as plain data and quotes dynamic shell values", async () => {
		const rawLine = `{{${sampleFile}}}`;
		const shellOutFile = join(tempDir, "shell-out.txt");
		writeFileSync(shellOutFile, rawLine);

		const shRes = await shotput()
			.template(`{{shell:cat ${shellOutFile}}}`)
			.templateDir(tempDir)
			.allowedBasePaths([tempDir])
			.allowShell(true)
			.run();
		expect(shRes.content?.trim()).toBe(rawLine);

		const quotedRes = await shotput()
			.template("{{shell:printf '%s' {{context.arg}}}}")
			.templateDir(tempDir)
			.allowedBasePaths([tempDir])
			.allowShell(true)
			.context({ arg: "a; echo SECOND" })
			.run();
		expect(quotedRes.content).toBe("a; echo SECOND");

		const dbPath = join(tempDir, "rows.sqlite");
		const db = new Database(dbPath);
		db.run("CREATE TABLE items (val TEXT)");
		db.run("INSERT INTO items (val) VALUES (?)", [rawLine]);
		db.close();

		const sqlRes = await shotput()
			.template("{{sqlite://rows.sqlite/query:SELECT val FROM items}}")
			.templateDir(tempDir)
			.allowedBasePaths([tempDir])
			.sqlite(true)
			.run();
		expect(sqlRes.content).toContain(rawLine);
		expect(sqlRes.content).not.toContain("SAMPLE_FILE_BODY");
	});

	it("blocks trailing-dot localhost and hostnames resolving to any private IP on HEAD, GET, and redirects", async () => {
		const fetchCalls: string[] = [];
		const origFetch = globalThis.fetch;
		globalThis.fetch = (async (
			input: RequestInfo | URL,
			init?: RequestInit,
		) => {
			const url = typeof input === "string" ? input : input.toString();
			fetchCalls.push(`${init?.method ?? "GET"} ${url}`);
			if (url === "https://public.example.com/start") {
				return new Response(null, {
					status: 302,
					headers: { location: "https://mixed.example.com/next" },
				});
			}
			return new Response("OK", { status: 200 });
		}) as typeof fetch;

		setHostLookupForTests(async (hostname) => {
			if (hostname === "priv.example.com") {
				return [{ address: "127.0.0.1" }];
			}
			if (hostname === "mixed.example.com") {
				return [{ address: "93.184.216.34" }, { address: "10.0.0.5" }];
			}
			return [{ address: "93.184.216.34" }];
		});

		try {
			await shotput()
				.template("{{http://localhost./x}}")
				.allowHttp(true)
				.enableContentLengthPlanning(true)
				.run();
			await shotput()
				.template("{{https://priv.example.com/a}}")
				.allowHttp(true)
				.enableContentLengthPlanning(true)
				.run();
			await shotput()
				.template("{{https://mixed.example.com/b}}")
				.allowHttp(true)
				.enableContentLengthPlanning(true)
				.run();
			expect(fetchCalls).toEqual([]);

			const redirRes = await shotput()
				.template("{{https://public.example.com/start}}")
				.allowHttp(true)
				.enableContentLengthPlanning(true)
				.run();
			expect(redirRes.content).toContain("Access to private networks");
			expect(fetchCalls.every((c) => c.includes("public.example.com"))).toBe(
				true,
			);
		} finally {
			setHostLookupForTests(null);
			globalThis.fetch = origFetch;
		}
	});

	it("passes multiple and partially quoted shell values through env bindings without re-parsing", async () => {
		const multiRes = await shotput()
			.template("{{shell:printf '%s|%s' {{context.first}} {{context.second}}}}")
			.templateDir(tempDir)
			.allowedBasePaths([tempDir])
			.allowShell(true)
			.context({ first: "one; echo X", second: "$(echo Y)" })
			.run();
		expect(multiRes.error).toBeUndefined();
		expect(multiRes.content).toBe("one; echo X|$(echo Y)");

		const dblRes = await shotput()
			.template("{{shell:printf '%s' \"hello {{context.name}}\"}}")
			.templateDir(tempDir)
			.allowedBasePaths([tempDir])
			.allowShell(true)
			.context({ name: 'world"; echo BAD #' })
			.run();
		expect(dblRes.error).toBeUndefined();
		expect(dblRes.content).toBe('hello world"; echo BAD #');

		const sglRes = await shotput()
			.template("{{shell:printf '%s' 'hello {{context.name}}'}}")
			.templateDir(tempDir)
			.allowedBasePaths([tempDir])
			.allowShell(true)
			.context({ name: "world'; echo BAD #" })
			.run();
		expect(sglRes.error).toBeUndefined();
		expect(sglRes.content).toBe("hello world'; echo BAD #");
	});

	it("blocks IPv4-mapped IPv6 addresses and refuses requests when host lookup fails", async () => {
		const fetchCalls: string[] = [];
		const origFetch = globalThis.fetch;
		globalThis.fetch = (async (
			input: RequestInfo | URL,
			init?: RequestInit,
		) => {
			const url = typeof input === "string" ? input : input.toString();
			fetchCalls.push(`${init?.method ?? "GET"} ${url}`);
			return new Response("OK", { status: 200 });
		}) as typeof fetch;

		setHostLookupForTests(async () => {
			throw new Error("ENOTFOUND");
		});

		try {
			for (const mapped of [
				"http://[::ffff:127.0.0.1]/a",
				"http://[::ffff:10.0.0.1]/b",
				"http://[::ffff:169.254.169.254]/c",
				"https://unresolvable.example.com/d",
			]) {
				const res = await shotput()
					.template(`{{${mapped}}}`)
					.allowHttp(true)
					.enableContentLengthPlanning(true)
					.run();
				expect(res.content).toContain("[Security Error:");
			}
			expect(fetchCalls).toEqual([]);
		} finally {
			setHostLookupForTests(null);
			globalThis.fetch = origFetch;
		}
	});

	it("preserves dollar replacement sequences in included jinja format files", async () => {
		const res = await shotput()
			.template(`{{jinja:${join(tempDir, "part.jinja")}}}`)
			.templateDir(tempDir)
			.allowedBasePaths([tempDir])
			.context({ title: "$&|$1|$$|$`" })
			.run();
		expect(res.error).toBeUndefined();
		expect(res.content).toBe("Part: $&|$1|$$|$`");
	});

	it("keeps Jinja values bound as shell env vars and tracks nested command-substitution quotes, comments, and here-documents", async () => {
		const jinjaRes = await shotput()
			.templateSyntax("jinja2")
			.template(
				"{% raw %}{{shell:printf %s {% endraw %}{{ context.v }}{% raw %}}}{% endraw %}",
			)
			.templateDir(tempDir)
			.allowedBasePaths([tempDir])
			.allowShell(true)
			.context({ v: "a; echo BAD" })
			.run();
		expect(jinjaRes.error).toBeUndefined();
		expect(jinjaRes.content).toBe("a; echo BAD");

		const nestedDbl = await shotput()
			.template('{{shell:printf %s "$(printf %s "{{context.v}}")"}}')
			.templateDir(tempDir)
			.allowedBasePaths([tempDir])
			.allowShell(true)
			.context({ v: "Ann  Lee" })
			.run();
		expect(nestedDbl.content).toBe("Ann  Lee");

		const nestedSgl = await shotput()
			.template("{{shell:printf %s \"$(printf %s 'a{{context.v}}')\"}}")
			.templateDir(tempDir)
			.allowedBasePaths([tempDir])
			.allowShell(true)
			.context({ v: "Ann  Lee" })
			.run();
		expect(nestedSgl.content).toBe("aAnn  Lee");

		const commentRes = await shotput()
			.template("{{shell:: # don't\nprintf %s {{context.v}}}}")
			.templateDir(tempDir)
			.allowedBasePaths([tempDir])
			.allowShell(true)
			.context({ v: "Ann  Lee" })
			.run();
		expect(commentRes.content).toBe("Ann  Lee");

		const heredocRes = await shotput()
			.template("{{shell:cat <<EOF\ndon't {{context.v}}!\nEOF\n}}")
			.templateDir(tempDir)
			.allowedBasePaths([tempDir])
			.allowShell(true)
			.context({ v: "Ann  Lee" })
			.run();
		expect(heredocRes.content).toBe("don't Ann  Lee!");

		const quotedHeredocRes = await shotput()
			.template("{{shell:cat <<'EOF'\nHi {{context.v}}!\nEOF\n}}")
			.templateDir(tempDir)
			.allowedBasePaths([tempDir])
			.allowShell(true)
			.context({ v: "Ann  Lee" })
			.run();
		expect(quotedHeredocRes.content).toContain("quoted here-document");
	});

	it("keeps dynamic paths and rule conditions working with allowShell and never slices inside vault tokens under tight length budgets", async () => {
		const cmdDir = join(tempDir, "cmds");
		const { mkdirSync } = await import("node:fs");
		mkdirSync(cmdDir, { recursive: true });
		writeFileSync(join(tempDir, "ann.md"), "ANN_CONTENT");
		writeFileSync(join(tempDir, "short.j2"), "J[{{ name }}]");
		writeFileSync(
			join(tempDir, "dynpath.j2"),
			"{% raw %}{{./{% endraw %}{{ name }}{% raw %}.md}}{% endraw %}",
		);
		writeFileSync(
			join(cmdDir, "pathcmd.md"),
			"---\nname: pathcmd\ndescription: d\nparameters:\n  name:\n    description: n\n---\nF {{./{{$name}}.md}}",
		);
		writeFileSync(
			join(cmdDir, "ifcmd.md"),
			"---\nname: ifcmd\ndescription: d\nparameters:\n  name:\n    description: n\n---\n{{#if '{{$name}}' == 'ann'}}YES{{else}}NO{{/if}}",
		);
		writeFileSync(
			join(cmdDir, "saycmd.md"),
			"---\nname: saycmd\ndescription: d\nparameters:\n  name:\n    description: n\n---\nC[{{$name}}]",
		);

		for (const allowShell of [false, true]) {
			const jinjaPath = await shotput()
				.templateSyntax("jinja2")
				.template(
					"{% raw %}{{./{% endraw %}{{ name }}{% raw %}.md}}{% endraw %}",
				)
				.templateDir(tempDir)
				.allowedBasePaths([tempDir])
				.allowShell(allowShell)
				.context({ name: "ann" })
				.run();
			expect(jinjaPath.content).toEndWith("ANN_CONTENT");

			const jinjaFilePath = await shotput()
				.template("{{jinja:./dynpath.j2}}")
				.templateDir(tempDir)
				.allowedBasePaths([tempDir])
				.allowShell(allowShell)
				.context({ name: "ann" })
				.run();
			expect(jinjaFilePath.content).toEndWith("ANN_CONTENT");

			const cmdPath = await shotput()
				.template("{{command:pathcmd name=ann}}")
				.templateDir(tempDir)
				.commandsDir("cmds")
				.allowedBasePaths([tempDir])
				.allowShell(allowShell)
				.run();
			expect(cmdPath.content).toEndWith("ANN_CONTENT");

			const cmdIf = await shotput()
				.template("{{command:ifcmd name=ann}}")
				.templateDir(tempDir)
				.commandsDir("cmds")
				.allowedBasePaths([tempDir])
				.allowShell(allowShell)
				.run();
			expect(cmdIf.content).toBe("YES");

			for (const val of ["ann", "a{b}c"]) {
				const jinjaBudget = await shotput()
					.template("{{jinja:./short.j2}}")
					.templateDir(tempDir)
					.allowedBasePaths([tempDir])
					.allowShell(allowShell)
					.maxPromptLength(20)
					.context({ name: val })
					.run();
				expect(jinjaBudget.content).toBe(`J[${val}]`);
			}

			const cmdBudget = await shotput()
				.template("{{command:saycmd name=ann}}")
				.templateDir(tempDir)
				.commandsDir("cmds")
				.allowedBasePaths([tempDir])
				.allowShell(allowShell)
				.maxPromptLength(20)
				.run();
			expect(cmdBudget.content).toBe("C[ann]");
		}
	});
});
