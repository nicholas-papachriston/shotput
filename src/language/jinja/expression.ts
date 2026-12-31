/**
 * Read a Jinja2 expression into a tree. The order of the operators is the one
 * of Jinja2. Nothing here knows the names of a template or the code made of it.
 */

export type MathOp = "+" | "-" | "*" | "/" | "//" | "%" | "**";
export type CompareOp = "==" | "!=" | "<" | "<=" | ">" | ">=" | "in" | "not in";

export interface Arguments {
	list: Expression[];
	named: Array<{ name: string; value: Expression }>;
}

type ExpressionNode =
	| { kind: "literal"; value: string | number | boolean | null }
	| { kind: "name"; name: string }
	/** Also a tuple */
	| { kind: "list"; items: Expression[] }
	| { kind: "dict"; entries: Array<{ key: Expression; value: Expression }> }
	| { kind: "sign"; op: "+" | "-"; value: Expression }
	| { kind: "not"; value: Expression }
	| { kind: "math"; op: MathOp; left: Expression; right: Expression }
	| { kind: "concat"; parts: Expression[] }
	| {
			kind: "compare";
			first: Expression;
			rest: Array<{ op: CompareOp; value: Expression }>;
	  }
	| { kind: "logic"; op: "and" | "or"; left: Expression; right: Expression }
	| { kind: "choice"; test: Expression; yes: Expression; no?: Expression }
	| { kind: "key"; target: Expression; key: Expression }
	| {
			kind: "slice";
			target: Expression;
			from?: Expression;
			to?: Expression;
			step?: Expression;
	  }
	| { kind: "call"; target: Expression; args: Arguments }
	| { kind: "filter"; value: Expression; name: string; args: Arguments }
	| {
			kind: "test";
			value: Expression;
			name: string;
			args: Arguments;
			negated: boolean;
	  };

export type Expression = ExpressionNode & {
	/** The levels below, also those of a long row of operators */
	depth: number;
	/** It has the name `loop` */
	usesLoop: boolean;
};

export interface FilterCall {
	name: string;
	args: Arguments;
}

export interface Parameter {
	name: string;
	default?: Expression;
}

/** What a `set` tag sets. The name of a key is as it is written: `ns.key`. */
export type SetTarget =
	| { kind: "name"; name: string }
	| { kind: "key"; name: string; owner: Expression; key: string };

export class ExpressionError extends Error {
	/** Where in the text */
	readonly position: number;

	constructor(message: string, position: number) {
		super(message);
		this.name = "ExpressionError";
		this.position = position;
	}
}

type Token =
	| { type: "name"; text: string; start: number }
	| { type: "string"; text: string; value: string; start: number }
	| { type: "number"; text: string; value: number; start: number }
	| { type: "symbol"; text: string; start: number }
	| { type: "end"; text: ""; start: number };

/** A table in a `set` is one expression, so a text can be long. */
const MAX_LENGTH = 100_000;
const MAX_TOKENS = 20_000;
/** Levels of the tree */
const MAX_DEPTH = 500;
/** Brackets, signs and the like inside each other, while reading */
const MAX_NESTING = 100;

const SPACE = /\s+/y;
const NAME = /[\p{ID_Start}_][\p{ID_Continue}]*/uy;
const NUMBER =
	/0[xX](?:_?[\da-fA-F])+|0[oO](?:_?[0-7])+|0[bB](?:_?[01])+|\d(?:_?\d)*(?:\.\d(?:_?\d)*)?(?:[eE][+-]?\d(?:_?\d)*)?/y;
const DIGITS = /\d+/y;
const STRING = /'(?:[^'\\]|\\[^])*'|"(?:[^"\\]|\\[^])*"/y;
const SYMBOL = /\/\/|\*\*|==|!=|<=|>=|[-+*/%~<>=|.,:()[\]{}]/y;
const ESCAPE =
	/\\(?:x([\da-fA-F]{2})|u([\da-fA-F]{4})|U([\da-fA-F]{8})|([^]))/g;
const SHORT_ESCAPES: Record<string, string> = {
	n: "\n",
	t: "\t",
	r: "\r",
	b: "\b",
	f: "\f",
	v: "\v",
	a: "\u0007",
	"0": "\0",
	"\\": "\\",
	"'": "'",
	'"': '"',
	"\n": "",
};

function matchAt(pattern: RegExp, text: string, at: number): string {
	pattern.lastIndex = at;
	return pattern.exec(text)?.[0] ?? "";
}

/** As in Python, a backslash before any other character stays. */
function unescape(text: string): string {
	return text.replace(ESCAPE, (all, two, four, eight, short: string) => {
		const digits: string | undefined = two ?? four ?? eight;
		if (digits === undefined) return SHORT_ESCAPES[short] ?? all;
		const code = Number.parseInt(digits, 16);
		return code <= 0x10ffff ? String.fromCodePoint(code) : all;
	});
}

function readToken(text: string, start: number): Token {
	const quoted = matchAt(STRING, text, start);
	if (quoted !== "") {
		const value = unescape(quoted.slice(1, -1));
		return { type: "string", text: quoted, value, start };
	}
	const name = matchAt(NAME, text, start);
	if (name !== "") return { type: "name", text: name, start };
	// In `a.0.1` each number is a place of its own.
	const isPlace = text.charAt(start - 1) === ".";
	const number = matchAt(isPlace ? DIGITS : NUMBER, text, start);
	if (number !== "") {
		const value = Number(number.replaceAll("_", ""));
		return { type: "number", text: number, value, start };
	}
	const symbol = matchAt(SYMBOL, text, start);
	if (symbol !== "") return { type: "symbol", text: symbol, start };
	const char = text.charAt(start);
	throw new ExpressionError(
		char === "'" || char === '"'
			? "A text in quotes does not end"
			: `The character "${char}" is not part of an expression`,
		start,
	);
}

function tokenize(text: string): Token[] {
	if (text.length > MAX_LENGTH) {
		throw new ExpressionError(
			`An expression can have at most ${MAX_LENGTH} characters`,
			0,
		);
	}
	const tokens: Token[] = [];
	let at = matchAt(SPACE, text, 0).length;
	while (at < text.length) {
		if (tokens.length >= MAX_TOKENS) {
			throw new ExpressionError(
				`An expression can have at most ${MAX_TOKENS} parts`,
				at,
			);
		}
		const token = readToken(text, at);
		tokens.push(token);
		at += token.text.length;
		at += matchAt(SPACE, text, at).length;
	}
	return tokens;
}

/** Words that cannot be the argument of a test without brackets. */
const AFTER_TEST = new Set(["else", "or", "and", "if", "in", "not", "is"]);
/** Words that are not names of values. */
const RESERVED = new Set(["and", "or", "not", "in", "is", "if", "else"]);
const CONSTANTS = new Map<string, boolean | null>([
	["true", true],
	["True", true],
	["false", false],
	["False", false],
	["none", null],
	["None", null],
]);
const COMPARE = new Set<string>(["==", "!=", "<", "<=", ">", ">="]);

const isCompareOp = (text: string): text is CompareOp => COMPARE.has(text);

function depthOf(children: Array<Expression | undefined>): number {
	let depth = 0;
	for (const child of children) depth = Math.max(depth, child?.depth ?? 0);
	return depth + 1;
}

const valuesOf = ({ list, named }: Arguments): Expression[] => [
	...list,
	...named.map(({ value }) => value),
];

/** Reads one tag or output from the left. */
export class ExpressionReader {
	private readonly tokens: Token[];
	private readonly end: Token;
	private index = 0;
	private nesting = 0;

	constructor(text: string) {
		this.tokens = tokenize(text);
		this.end = { type: "end", text: "", start: text.length };
	}

	private peek(ahead = 0): Token {
		return this.tokens[this.index + ahead] ?? this.end;
	}

	private is(text: string, ahead = 0): boolean {
		const token = this.peek(ahead);
		return token.type !== "string" && token.text === text && text !== "";
	}

	/** Go on when this symbol or word is next. */
	accept(text: string): boolean {
		if (!this.is(text)) return false;
		this.index++;
		return true;
	}

	expect(text: string): void {
		if (!this.accept(text)) this.fail(`"${text}"`);
	}

	atEnd(): boolean {
		return this.peek().type === "end";
	}

	expectEnd(): void {
		if (this.atEnd()) return;
		const { text, start } = this.peek();
		throw new ExpressionError(
			`"${text.slice(0, 40)}" cannot stand here`,
			start,
		);
	}

	private fail(wanted: string): never {
		const { type, text, start } = this.peek();
		const found = type === "end" ? "the end" : `"${text.slice(0, 40)}"`;
		throw new ExpressionError(`${wanted} is missing before ${found}`, start);
	}

	/** A name to set or to look up in a list of names, not a value */
	name(): string {
		const token = this.peek();
		if (token.type !== "name") this.fail("A name");
		this.index++;
		return token.text;
	}

	/** One or more with commas; brackets can stand around them. */
	private targets<T>(read: () => T): T[] {
		const hasBrackets = this.accept("(");
		const targets = [read()];
		while (this.accept(",")) {
			if (this.is(")") || this.is("in") || this.is("=")) break;
			targets.push(read());
		}
		if (hasBrackets) this.expect(")");
		return targets;
	}

	names(): string[] {
		return this.targets(() => this.name());
	}

	setTargets(): SetTarget[] {
		return this.targets(() => this.setTarget());
	}

	private setTarget(): SetTarget {
		let name = this.name();
		if (!this.is(".")) return { kind: "name", name };
		let owner = this.node({ kind: "name", name }, []);
		for (;;) {
			this.expect(".");
			const key = this.name();
			name += `.${key}`;
			if (!this.is(".")) return { kind: "key", name, owner, key };
			const literal = this.node({ kind: "literal", value: key }, []);
			owner = this.node({ kind: "key", target: owner, key: literal }, [
				owner,
				literal,
			]);
		}
	}

	/** `name = value` with commas */
	assignments(): Array<{ name: string; value: Expression }> {
		const out: Array<{ name: string; value: Expression }> = [];
		while (!this.atEnd()) {
			if (out.length > 0) this.expect(",");
			const name = this.name();
			this.expect("=");
			out.push({ name, value: this.value() });
		}
		return out;
	}

	/** The parameters of a macro, in brackets */
	parameters(): Parameter[] {
		this.expect("(");
		return this.until(")", () => {
			const name = this.name();
			return this.accept("=") ? { name, default: this.value() } : { name };
		});
	}

	/** `upper | trim`, each with its arguments */
	filterCalls(): FilterCall[] {
		const out: FilterCall[] = [];
		do {
			const name = this.dottedName();
			out.push({ name, args: this.optionalArguments() });
		} while (this.accept("|"));
		return out;
	}

	private node(
		node: ExpressionNode,
		children: Array<Expression | undefined>,
	): Expression {
		const depth = depthOf(children);
		if (depth > MAX_DEPTH) {
			throw new ExpressionError(
				`An expression can have at most ${MAX_DEPTH} levels`,
				this.peek().start,
			);
		}
		const usesLoop =
			(node.kind === "name" && node.name === "loop") ||
			children.some((child) => child?.usesLoop);
		return { ...node, depth, usesLoop };
	}

	private nested<T>(read: () => T): T {
		if (++this.nesting > MAX_NESTING) {
			throw new ExpressionError(
				`An expression can have at most ${MAX_NESTING} levels of brackets`,
				this.peek().start,
			);
		}
		const value = read();
		this.nesting--;
		return value;
	}

	/** One value, or several with commas as a list. */
	values(withChoice = true): Expression {
		const read = () => (withChoice ? this.value() : this.or());
		const first = read();
		if (!this.is(",")) return first;
		const items = [first];
		while (this.accept(",")) {
			if (this.atEnd() || this.is(")") || this.is("in")) break;
			items.push(read());
		}
		return this.node({ kind: "list", items }, items);
	}

	value(): Expression {
		return this.nested(() => {
			let yes = this.or();
			while (this.accept("if")) {
				const test = this.or();
				const no = this.accept("else") ? this.value() : undefined;
				const node = { kind: "choice" as const, test, yes };
				yes = this.node(no === undefined ? node : { ...node, no }, [
					test,
					yes,
					no,
				]);
			}
			return yes;
		});
	}

	/** Without `x if y`, for the list and the condition of a `for` */
	or(): Expression {
		let left = this.and();
		while (this.accept("or")) {
			const right = this.and();
			left = this.node({ kind: "logic", op: "or", left, right }, [left, right]);
		}
		return left;
	}

	private and(): Expression {
		let left = this.not();
		while (this.accept("and")) {
			const right = this.not();
			left = this.node({ kind: "logic", op: "and", left, right }, [
				left,
				right,
			]);
		}
		return left;
	}

	private not(): Expression {
		if (!this.accept("not")) return this.compare();
		const value = this.nested(() => this.not());
		return this.node({ kind: "not", value }, [value]);
	}

	private compareOp(): CompareOp | undefined {
		const { type, text } = this.peek();
		if (type === "symbol" && isCompareOp(text)) {
			this.index++;
			return text;
		}
		if (this.accept("in")) return "in";
		if (!this.is("not") || !this.is("in", 1)) return undefined;
		this.index += 2;
		return "not in";
	}

	private compare(): Expression {
		const first = this.sum();
		const rest: Array<{ op: CompareOp; value: Expression }> = [];
		for (let op = this.compareOp(); op !== undefined; op = this.compareOp()) {
			rest.push({ op, value: this.sum() });
		}
		if (rest.length === 0) return first;
		return this.node({ kind: "compare", first, rest }, [
			first,
			...rest.map(({ value }) => value),
		]);
	}

	/** A row of operators of the same rank, from the left */
	private row(ops: readonly MathOp[], read: () => Expression): Expression {
		let left = read();
		for (;;) {
			const op = ops.find((text) => this.accept(text));
			if (op === undefined) return left;
			const right = read();
			left = this.node({ kind: "math", op, left, right }, [left, right]);
		}
	}

	private sum(): Expression {
		return this.row(["+", "-"], () => this.concat());
	}

	private concat(): Expression {
		const first = this.product();
		if (!this.is("~")) return first;
		const parts = [first];
		while (this.accept("~")) parts.push(this.product());
		return this.node({ kind: "concat", parts }, parts);
	}

	private product(): Expression {
		return this.row(["*", "/", "//", "%"], () => this.power());
	}

	private power(): Expression {
		return this.row(["**"], () => this.signed(true));
	}

	private signed(withFilters: boolean): Expression {
		const op = (["-", "+"] as const).find((text) => this.accept(text));
		let node: Expression;
		if (op === undefined) {
			node = this.primary();
		} else {
			const value = this.nested(() => this.signed(false));
			node = this.node({ kind: "sign", op, value }, [value]);
		}
		node = this.postfix(node);
		return withFilters ? this.filters(node) : node;
	}

	private primary(): Expression {
		const token = this.peek();
		switch (token.type) {
			case "string": {
				let value = "";
				for (let t: Token = token; t.type === "string"; t = this.peek()) {
					value += t.value;
					this.index++;
				}
				return this.node({ kind: "literal", value }, []);
			}
			case "number":
				this.index++;
				return this.node({ kind: "literal", value: token.value }, []);
			case "name": {
				if (RESERVED.has(token.text)) return this.fail("A value");
				this.index++;
				const constant = CONSTANTS.get(token.text);
				return this.node(
					constant === undefined
						? { kind: "name", name: token.text }
						: { kind: "literal", value: constant },
					[],
				);
			}
			default:
				return this.nested(() => this.bracket());
		}
	}

	private bracket(): Expression {
		if (this.accept("(")) {
			if (this.accept(")")) return this.node({ kind: "list", items: [] }, []);
			const inner = this.values();
			this.expect(")");
			return inner;
		}
		if (this.accept("[")) {
			const items = this.until("]", () => this.value());
			return this.node({ kind: "list", items }, items);
		}
		if (this.accept("{")) {
			const entries = this.until("}", () => {
				const key = this.value();
				this.expect(":");
				return { key, value: this.value() };
			});
			return this.node(
				{ kind: "dict", entries },
				entries.flatMap(({ key, value }) => [key, value]),
			);
		}
		return this.fail("A value");
	}

	/** A list with commas; a comma can stand before its end. */
	private until<T>(close: string, read: () => T): T[] {
		const out: T[] = [];
		while (!this.accept(close)) {
			if (out.length > 0) {
				this.expect(",");
				if (this.accept(close)) break;
			}
			out.push(read());
		}
		return out;
	}

	private postfix(start: Expression): Expression {
		let node = start;
		for (;;) {
			if (this.accept(".")) node = this.member(node);
			else if (this.accept("[")) node = this.nested(() => this.subscript(node));
			else if (this.is("(")) node = this.call(node);
			else return node;
		}
	}

	private member(target: Expression): Expression {
		const token = this.peek();
		const isIndex = token.type === "number" && /^\d+$/.test(token.text);
		const value = isIndex ? token.value : this.name();
		if (isIndex) this.index++;
		const key = this.node({ kind: "literal", value }, []);
		return this.node({ kind: "key", target, key }, [target, key]);
	}

	private subscript(target: Expression): Expression {
		const isPart = () => !this.is(":") && !this.is("]");
		const from = isPart() ? this.values() : undefined;
		if (from !== undefined && this.accept("]")) {
			return this.node({ kind: "key", target, key: from }, [target, from]);
		}
		this.expect(":");
		const to = isPart() ? this.value() : undefined;
		const step = this.accept(":") && isPart() ? this.value() : undefined;
		this.expect("]");
		return this.node(
			{
				kind: "slice",
				target,
				...(from && { from }),
				...(to && { to }),
				...(step && { step }),
			},
			[target, from, to, step],
		);
	}

	private call(target: Expression): Expression {
		const args = this.arguments();
		return this.node({ kind: "call", target, args }, [
			target,
			...valuesOf(args),
		]);
	}

	/** The brackets of a call with what is in them */
	arguments(): Arguments {
		const args: Arguments = { list: [], named: [] };
		this.expect("(");
		this.nested(() =>
			this.until(")", () => {
				if (this.is("*") || this.is("**")) {
					throw new ExpressionError(
						`"${this.peek().text}" before an argument is not supported`,
						this.peek().start,
					);
				}
				if (this.peek().type === "name" && this.is("=", 1)) {
					const name = this.name();
					this.expect("=");
					args.named.push({ name, value: this.value() });
				} else if (args.named.length > 0) {
					this.fail("A name with =");
				} else {
					args.list.push(this.value());
				}
			}),
		);
		return args;
	}

	private dottedName(): string {
		let name = this.name();
		while (this.accept(".")) name += `.${this.name()}`;
		return name;
	}

	private optionalArguments(): Arguments {
		return this.is("(") ? this.arguments() : { list: [], named: [] };
	}

	/** Filters and tests after a value, from the left */
	filters(start: Expression): Expression {
		let node = start;
		for (;;) {
			if (this.accept("|")) {
				const name = this.dottedName();
				const args = this.optionalArguments();
				node = this.node({ kind: "filter", value: node, name, args }, [
					node,
					...valuesOf(args),
				]);
			} else if (this.accept("is")) node = this.test(node);
			else if (this.is("(")) node = this.call(node);
			else return node;
		}
	}

	private test(value: Expression): Expression {
		const negated = this.accept("not");
		const name = this.dottedName();
		const args = this.optionalTestArgument();
		return this.node({ kind: "test", value, name, args, negated }, [
			value,
			...valuesOf(args),
		]);
	}

	/** `is divisibleby 3`: one value without brackets, and nothing behind it */
	private optionalTestArgument(): Arguments {
		const { type, text, start } = this.peek();
		if (type === "name" && text === "is") {
			throw new ExpressionError("A test cannot follow a test", start);
		}
		const isValue =
			type === "string" ||
			type === "number" ||
			(type === "name" && !AFTER_TEST.has(text)) ||
			this.is("[") ||
			this.is("{");
		if (!isValue) return this.optionalArguments();
		return { list: [this.postfix(this.primary())], named: [] };
	}
}

/** The whole text as one expression. */
export function parseExpression(text: string): Expression {
	const reader = new ExpressionReader(text);
	const expression = reader.values();
	reader.expectEnd();
	return expression;
}
