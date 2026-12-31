# Shotput

[![npm](https://img.shields.io/npm/v/shotput-js)](https://www.npmjs.com/package/shotput-js)
[![github](https://img.shields.io/github/stars/nicholas-papachriston/shotput)](https://github.com/nicholas-papachriston/shotput)

Zero dependency plug-and-play templating for Bun

## Installation

```bash
bun add shotput-js
```

## Motivation

Shotput is a programmatic templating library for managing personas, system prompts, and other text-based configurations. It works in any Bun project but is particularly useful for Gen AI applications.

## Features

- Arbitrary source retrieval and output destination
- Streaming for large files (>1MB)
- Security validation for all paths
- **Templating sources:** file paths, directory paths, glob/regex, HTTP, S3 (including directory buckets), functions, [Anthropic Skills](https://github.com/anthropics/skills), SQLite, Redis, custom source plugins
- **Conditionals and loops:** `{{#if}}` / `{{#each}}` with `context`, `env`, `params`
- **Optional native Jinja2 syntax mode:** `{% if %}`, `{% elif %}`, `{% else %}`, `{% for %}` (+ `else`, `if`), `{% break %}`, `{% continue %}`, `{% set %}` (also as a block), `{% with %}`, `{% macro %}`, `{% call %}`, `{% filter %}`, `{% raw %}`, `{% include "..." %}`, `{% extends "..." %}`, `{% block %}`, `{% import %}`, `{% from %}`, filters/tests via `templateSyntax("jinja2")` (or auto-detected from `.jinja`, `.jinja2`, `.j2` template files)
- **Variable substitution:** `{{context.x}}`, `{{params.x}}`, `{{env.X}}` (nested paths supported)
- **Token-aware budgeting and semantic compression:** optional `tokenizer` and `compressor`
- **Lifecycle hooks:** preResolve, postResolveSource, postAssembly, preOutput
- **Output modes:** flat, sectioned, or messages (system/user/assistant)
- **Commands and subagents:** `{{command:name}}`, `{{subagent:name}}`
- **Open Knowledge Format (OKF):** first-class concept parsing via `.parseOkf(true)` — preferred document metadata (`output.okf`, `resultMetadata[].okf`) with YAML stripped from assembled prompts
- **Embedded shell execution:** `{{shell:printf 'hello'}}` (requires `allowShell: true`); only shell placeholders written in the template run
- **Format utilities:** in-template `{{yaml:path}}`, `{{json:path}}`, `{{jsonl:path}}`, `{{xml:path}}`, `{{md:path}}`, `{{jinja:path}}`; programmatic Markdown, JSONL, XML helpers

**Template authoring for LLMs:** [llms.txt](./llms.txt) links to the [template guide](docs/llm-template-guide.txt) (syntax, patterns, pitfalls).

## Benchmarks

Benchmark suite comparing Shotput against EJS, Handlebars, Mustache, Nunjucks, Binja, and Jinja2.
See [examples/benchmark](./examples/benchmark) for full methodology and current results.

```bash
bun run benchmark
```

The benchmark includes:

- Runtime (parse + render)
- Pre-compiled (render-only)
- Jinja parse/compile-only (Shotput native Jinja, Binja, CPython Jinja2)

## Quick start

```ts
import { shotput } from "shotput-js";

const result = await shotput()
	.templateDir("./templates")
	.templateFile("prompt.md")
	.allowedBasePaths(["./data"])
	.run();

console.log(result.content);
```

**API:** `shotput()` returns a builder. Chain config (e.g. `.templateDir()`, `.context()`, `.allowedBasePaths()`), then `.run()`, `.stream()`, `.streamSegments()`, or `.build()`.

## Documentation

- [Usage](docs/usage.md) - Template syntax, variables, S3/R2, parallel processing
- [API Reference](docs/api.md) - Builder setters, types, format utilities, examples list
- [Environment Variables](docs/environment-variables.md) - All env configuration
- [Security](docs/security.md) - Best practices and vulnerabilities

## Scripts

| Command                        | Description                                                            |
| ------------------------------ | ---------------------------------------------------------------------- |
| `bun run build`                | Build dist (Bun bundle + single `index.d.ts` via dts-bundle-generator) |
| `bun test`                     | Run all tests                                                          |
| `bun run test:conformance`     | Strict Jinja2 parity test against live CPython Jinja2 output           |
| `bun run conformance:generate` | Generate CPython Jinja2 snapshots (`test/conformance/expected.json`)   |
| `bun run examples`             | Run all examples                                                       |
| `bun run lint`                 | oxfmt + oxlint (writes fixes, then fails on leftovers)                 |
| `bun run typecheck`            | TypeScript check                                                       |

## Prerequisites

- [Bun](https://bun.sh) >= 1.5.0
- [uv](https://docs.astral.sh/uv/)
- [Python 3](https://www.python.org/)
- [jinja2](https://pypi.org/project/Jinja2/) package for conformance harness (`uv add jinja2` or `pip install jinja2`)

## Jinja2 Support Scope

Shotput's native Jinja engine currently supports:

- Output expressions: `{{ expr }}`
- Control flow: `if/elif/else`, `for`, `for ... else`, `for ... if`, `break`, `continue`
- Loop values: `loop.index`, `index0`, `revindex`, `revindex0`, `first`, `last`, `length`, `depth`, `depth0`, `previtem`, `nextitem`, `cycle()`
- Assignments and scope: `set`, block `set` with filters, `with`, `namespace()`
- Macros: `macro` declarations with default values, macro invocation, `call` blocks with `caller()`
- Filter blocks: `{% filter name %}`
- Delimiter features: comments `{# ... #}`, `raw` blocks and white space control with `-`
- Includes: `{% include "path/to/partial.jinja" %}`
- Inheritance: `{% extends "base.jinja" %}`, `{% block name %}` (also `scoped` and `required`), `super()`, `super.super()`, `self.name()`
- Imports: `{% import "forms.jinja" as forms %}`, `{% from "forms.jinja" import field as f %}`, both also `with context`
- Expressions: the operators of Jinja2 in its order (`+ - * / // % **`, `~`, `== != < <= > >=`, `in`, `not in`, `and`, `or`, `not`, `a if b else c`), chains such as `1 < x < 5`, slices, lists, dicts and tuples
- Functions: `range()`, `dict()`, `namespace()`, `cycler()`, `joiner()`
- Filters for text: `capitalize`, `center`, `escape` (`e`), `format`, `indent`, `lower`, `replace`, `safe`, `string`, `title`, `trim`, `truncate`, `upper`, `wordcount`
- Filters for lists and dicts: `batch`, `dictsort`, `first`, `groupby`, `items`, `join`, `last`, `length` (`count`), `list`, `map`, `max`, `min`, `reject`, `rejectattr`, `reverse`, `select`, `selectattr`, `slice`, `sort`, `sum`, `unique`
- Other filters: `abs`, `default` (`d`), `float`, `int`, `round`, `tojson`
- Tests: `boolean`, `callable`, `defined`, `divisibleby`, `eq`, `even`, `false`, `float`, `ge`, `gt`, `in`, `integer`, `iterable`, `le`, `lower`, `lt`, `mapping`, `ne`, `none`, `number`, `odd`, `sameas`, `sequence`, `string`, `true`, `undefined`, `upper`, with the other names that Jinja2 has for them; also `startingwith` and `endingwith`
- Methods of a text as in Python: `split`, `join`, `find`, `count`, `zfill`, `startswith`, `format` and others
- Formats: `'%s has %d' % (name, n)`, `'{} has {:>5}'.format(name, n)`

An expression follows the rules of Jinja2 for its values:

- `+` adds numbers, or joins two texts or two lists. Use `~` to join a text and a number.
- A name that is missing prints nothing, is false and has no items. To count with it or to call it is an error.
- A filter, test or tag that does not exist is an error, also in a branch that does not run. So is a tag without its end.
- A filter reads its arguments by place or by name, as in Jinja2. An argument that it does not have is an error.
- One operation makes a text or a list of at most 1,000,000 parts.
- `{% set a.b = 1 %}` works only for an `a` that `namespace()` made. A template does not set keys on the data that it gets.
- An object shows only its own keys. The names `constructor`, `prototype` and `__proto__` are never shown.

These things differ from CPython Jinja2: `true` and `false` print in lower case, `none` prints nothing, `2.0` prints `2`, a list prints its items with commas, and a key of a missing value is missing too. No text is marked as safe, so `x|tojson|e` and `x|safe|e` are escaped. The filters `attr`, `filesizeformat`, `forceescape`, `pprint`, `random`, `striptags`, `urlencode`, `urlize`, `wordwrap` and `xmlattr`, the tests `escaped`, `filter` and `test`, and the formats `%r`, `%c`, `{!r}` and a width in `{ }` inside of `{ }` do not exist. The full list is in `test/conformance/expressions.test.ts`.

Conformance coverage is validated against CPython Jinja2 using fixtures in `test/conformance/fixtures` and the Python renderer `test/conformance/jinja2_render.py`.
