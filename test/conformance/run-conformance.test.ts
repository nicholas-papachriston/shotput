import { describe, expect, it } from "bun:test";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { shotput } from "../../src";

interface FixtureCase {
	name: string;
	template: string;
	context?: Record<string, unknown>;
}

interface FixtureBundle {
	/** The files that the templates of this bundle name */
	files?: Record<string, string>;
	cases: FixtureCase[];
}

const CONFORMANCE_DIR = join(process.cwd(), "test/conformance");
const FIXTURES_DIR = join(CONFORMANCE_DIR, "fixtures");
const PYTHON_RENDER_SCRIPT = join(CONFORMANCE_DIR, "jinja2_render.py");

interface LoadedFixture {
	id: string;
	data: FixtureCase;
	files: Record<string, string>;
}

async function loadFixtures(): Promise<LoadedFixture[]> {
	const entries = await readdir(FIXTURES_DIR);
	const jsonFiles = entries.filter((entry) => entry.endsWith(".json"));
	const out: LoadedFixture[] = [];

	for (const file of jsonFiles) {
		const raw = await readFile(join(FIXTURES_DIR, file), "utf8");
		const bundle = JSON.parse(raw) as FixtureBundle;
		const suiteName = file.replace(/\.json$/, "");
		for (const testCase of bundle.cases) {
			out.push({
				id: `${suiteName}:${testCase.name}`,
				data: testCase,
				files: bundle.files ?? {},
			});
		}
	}

	return out;
}

async function renderFixture({ data, files }: LoadedFixture) {
	const dir = await mkdtemp(join(tmpdir(), "shotput-conformance-"));
	try {
		for (const [name, text] of Object.entries(files)) {
			await Bun.write(join(dir, name), text);
		}
		return await shotput()
			.templateSyntax("jinja2")
			.templateDir(dir)
			.allowedBasePaths([dir])
			.template(data.template)
			.context(data.context ?? {})
			.run();
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}

async function renderWithPythonJinja2(): Promise<Record<string, string>> {
	const proc = Bun.spawn(
		["uv", "run", "--with", "jinja2", PYTHON_RENDER_SCRIPT, "--stdout"],
		{
			stdout: "pipe",
			stderr: "pipe",
		},
	);
	const [exitCode, stdoutText, stderrText] = await Promise.all([
		proc.exited,
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
	]);
	if (exitCode !== 0) {
		throw new Error(stderrText.trim() || "uv run jinja2 render failed");
	}
	return JSON.parse(stdoutText) as Record<string, string>;
}

describe("jinja2 conformance against CPython Jinja2", () => {
	it("matches CPython output for every fixture", async () => {
		const strictMode = process.env["SHOTPUT_CONFORMANCE_STRICT"] === "1";
		const fixtures = await loadFixtures();
		let expectedById: Record<string, string>;
		try {
			expectedById = await renderWithPythonJinja2();
		} catch (error) {
			if (strictMode) {
				throw error;
			}
			// Non-strict local runs can skip when Python/Jinja2 is unavailable.
			return;
		}

		const mismatches: string[] = [];
		for (const fixture of fixtures) {
			const expectedOutput = expectedById[fixture.id];
			if (expectedOutput === undefined) {
				throw new Error(
					`Missing CPython output for fixture "${fixture.id}" from ${PYTHON_RENDER_SCRIPT}.`,
				);
			}

			const result = await renderFixture(fixture);
			if (result.error !== undefined) {
				mismatches.push(
					`${fixture.id}: shotput error: ${result.error.message ?? String(result.error)}`,
				);
				continue;
			}

			if (result.content !== expectedOutput) {
				mismatches.push(
					`${fixture.id}: expected ${JSON.stringify(expectedOutput)} received ${JSON.stringify(result.content ?? "")}`,
				);
			}
		}

		if (mismatches.length > 0) {
			throw new Error(
				[
					`CPython conformance failed for ${mismatches.length} fixture(s):`,
					...mismatches.map((line) => `- ${line}`),
				].join("\n"),
			);
		}
	});
});
