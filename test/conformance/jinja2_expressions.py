#!/usr/bin/env python3
"""Renders single expressions with CPython Jinja2 into expressions.json.

Beside the text of CPython a case can have a second text: the same values,
printed by the rules of Shotput (true, false, none, 2.0, lists and dicts).
"""

import argparse
import json
import random
import sys
from pathlib import Path

try:
    from jinja2 import ChainableUndefined, Environment, Undefined, nodes, runtime
except ImportError:
    print("Missing dependency: jinja2. Install with `uv add jinja2` or `pip install jinja2`.", file=sys.stderr)
    sys.exit(1)

OUTPUT_FILE = Path(__file__).resolve().parent / "expressions.json"
SEED = 17
RANDOM_CASES_PER_DEPTH = 200

CONTEXT = {
    'a': 2,
    'b': 3,
    'n': 7,
    'z': 0,
    'neg': -3,
    'f': 1.5,
    's': 'abc',
    't': 'b',
    'e': '',
    'xs': [3, 1, 2],
    'ys': [
        'b',
        'a',
    ],
    'd': {
        'k': 'v',
        'num': 4,
        'in': {
            'x': [5, 6],
        },
    },
    'none': None,
    'yes': True,
    'no': False,
    'us': [{'name': 'Al', 'age': 3}, {'name': 'Bo', 'age': 1}],
    'p': 'constructor',
    'keys': {
        'items': 1,
        'constructor': 2,
    },
}

WRITTEN = {
    'arithmetic': [
        'a+b*n',
        '(a+b)*n',
        'n//b',
        'n/b',
        'n%b',
        'neg%b',
        'neg//2',
        'a**b',
        '-a**2',
        '2**3**2',
        '2**-1',
        'a-b-1',
        'n-(a-b)',
        '-n//2',
        '+a',
        'a*-b',
        'n//b*b+n%b',
        '1.5+f',
        'a+f',
        '10/5',
    ],
    'concat': [
        's~a',
        'a~b',
        "s~'-'~t",
        'a+b~s',
        's~none',
        's~yes',
        's~xs',
        "'x'~a+b",
        's~a*b',
        's~(a~b)',
        "'a~b'~s",
        'e~e',
    ],
    'in': [
        'a in xs',
        'n in xs',
        't in s',
        "'z' in s",
        "'k' in d",
        "'v' in d",
        'a not in xs',
        'n not in xs',
        'not a in xs',
        'a in xs and b in xs',
        "'in' in s",
        "'b' in ys",
        'a in [1,2]',
        'a in (1,2)',
        "'a' in 'cat' ~ s",
        '(a in xs) == yes',
        "'not in' in 'x not in y'",
    ],
    'ternary': [
        'a if yes else b',
        'a if no else b',
        'a if no',
        "'x' if a>b else 'y' if b>a else 'z'",
        '(a if yes else b)+1',
        'a+1 if yes else b',
        "s if s else 'none'",
        "'if' if yes else 'else'",
        'a if a in xs else 0',
        '[a if no else b][0]',
        'a if not no else b',
        '(1 if z else 2) if yes else 3',
        's|upper if yes else t',
    ],
    'slices': [
        's[0]',
        's[-1]',
        'xs[-1]',
        'xs[2 / 1]',
        's[1:]',
        's[:2]',
        's[::-1]',
        's[1:2]',
        's[a:]',
        's[-2:]',
        'xs[a-1]',
        's[10]',
        's[10:]',
        "d['in']['x'][0]",
        "'hello'[1:3]",
        's[1:][0]',
    ],
    'comparison': [
        '1<a<b',
        '1<b<a',
        'a==2',
        'a!=2',
        'a<=2 and b>=3',
        "'a'<'b'",
        'a==2.0',
        "s=='abc'",
        'none==none',
        'yes==1',
        '1==yes',
        '[1,2]==[1,2]',
        'xs==[3,1,2]',
        "d.k=='v'",
        'not a==2',
        'not a',
        "e==''",
        'none==0',
        "'1'==1",
        '(1,2)==(1,2)',
        "{'x':1}=={'x':1}",
        '1<2==2',
    ],
    'logic': [
        'a and b',
        'z and b',
        'z or b',
        'a or b',
        "e or 'x'",
        'not z',
        'not not a',
        "[] or 'e'",
        "{} or 'e'",
        "xs and 'y'",
        'a and not z',
        'not a or b',
        'none or z',
        '(a or b) and s',
        "z or e or 'last'",
        'not (a and z)',
        'a and b or z',
        "yes and [] or 'q'",
    ],
    'methods': [
        's.upper()',
        "s.replace('a','x')",
        "s.startswith('a')",
        "d.get('k')",
        "d.get('q','def')",
        "' x '.strip()",
        "'a,b'.split(',')[1]",
        's.upper().lower()',
        "s.endswith('c')",
    ],
    'literals': [
        '1',
        '1.5',
        '1e3',
        '1_000',
        "'a'",
        '"a"',
        "'it\\'s'",
        "'a' 'b'",
        'true',
        'True',
        'none',
        'None',
        'false',
        '[1,2]|length',
        '(1,2)|length',
        '(1,)|length',
        "{'a':1}.a",
        "{'a':1}['a']",
        "{'a':{'b':2}}.a.b",
        "'a\\nb'",
        "'}'",
        "'{'",
        '[]|length',
        '[[1,2],[3]]|length',
        '()|length',
        "'\\\\'",
        "'é'",
        '{1:2}[1]',
    ],
    'attributes': [
        'd.k',
        'd.num+1',
        "d['k']",
        'd.q',
        'd.q is defined',
        "d.q|default('x')",
        'us[0].name',
        "us[0]['age']",
        'd.in.x[1]',
        'us[-1].name',
        'xs.0',
        'xs.0+1',
        'd[t]',
        'd.items is defined',
        'us.0.name',
    ],
    'tests': [
        '2.5 is odd',
        '2.5 is even',
        '-3 is odd',
        'a is defined if b',
        'range(q)',
        'a is even',
        'b is odd',
        'a is not odd',
        'q is defined',
        'q is undefined',
        'a is divisibleby 2',
        'a is divisibleby(2)',
        'n is divisibleby a+1',
        'a is even and b is odd',
        'not a is odd',
        'a+1 is odd',
    ],
    'filters': [
        's|upper',
        's|upper|lower',
        'a|default(5)',
        'q|default(5)',
        "e|default('x',true)",
        "e|default('x',boolean=true)",
        'xs|length+1',
        'a+xs|length',
        's|upper~t',
        's~t|upper',
        "'a|b'|upper",
        's|length',
        "s|trim('a')",
        "'A'|lower",
    ],
    'calls': [
        'dict(a=1).a',
        'dict(a=1,b=2)|length',
        'namespace(x=1).x',
        'range(a)|length',
        "cycler('a','b').next()",
        "joiner(',')()",
    ],
    'missing': [
        'q',
        'q.x',
        "q['x']",
        "q or 'x'",
        "'a' if q else 'b'",
        'q == q',
        'q == none',
        'q == 0',
        "q ~ 'x'",
        'q is defined',
        "d.q ~ 'x'",
        'q in xs',
        "'b' in q",
        'q + 1',
        '1 - q',
        '-q',
        'q()',
        'q < 1',
        'q|length',
        'q|upper',
        "q|default('x')",
        'xs[q]',
        'xs[9]',
        'not q',
    ],
    'names': [
        'd.constructor',
        "d['__proto__']",
        "d['prototype']",
        'd[p]',
        'xs[p]',
        's[p]',
        'us[0][p]',
        's.__class__',
        'xs.__class__',
        'd.__class__',
        "s['__class__']",
        's.length',
        'xs.length',
        'd.length',
        's.push',
        'keys.items == 1',
        "keys['items']",
        'keys.constructor',
    ],
    'refused': [
        'a b',
        'a +',
        '1 2',
        'a if',
        '(a',
        'a)',
        '[1, 2',
        'a is',
        'a is not',
        'a|',
        'a.',
        'a..b',
        'a ? b : c',
        'a && b',
        'a || b',
        '!a',
        'a === 2',
        '{1, 2}',
        'a = 2',
        's[1:2:3:4]',
        's[]',
        "d.'k'",
        "'abc",
        '1 +* 2',
        'a not b',
        'if',
        'a is no_such_test',
        'a|no_such_filter',
        's + 1',
        '1 + s',
        's - 1',
        'xs + 1',
        's < 1',
        'none < 1',
        '1 / 0',
        '1 // 0',
        '1 % 0',
        'a in 5',
        's(1)',
        's * 1.5',
    ],
    'repeat': [
        's * 2',
        '2 * s',
        'xs * 2 == [3,1,2,3,1,2]',
        's * -1',
        'xs + [4]',
        '[1] + [2] == [1,2]',
        'yes + 1',
        'yes * 3',
        's * yes',
    ],
}

# The random expressions are made of these parts. `q` is missing and `p` holds a
# name that no value shows.
LEAVES = {
    "number": ["a", "b", "n", "z", "neg", "1", "2", "5", "d.num", "xs[0]", "xs[-1]", "q"],
    "text": ["s", "t", "e", "'x'", "'a-b'", "'and'", "' in '", "d.k", "s[0]", "ys[1]", "d[p]", "q"],
    "truth": ["yes", "no", "true", "false", "q", "none"],
}
FORMS = {
    "number": [
        "N + N", "N - N", "N * N", "N // N", "N % N", "N / N", "N ** 2", "-N", "(S)|length",
        "N if B else N", "N or N", "N and N", "xs[N]", "S + N",
    ],
    "text": [
        "S ~ S", "S ~ N", "S ~ B", "S + S", "S * 2", "(S)|upper", "S|lower", "(S)[1:]", "(S)[:2]", "(S)[-2:]",
        "(S)[::-1]", "(S)[0:1]", "S if B else S", "S or S", "S and S", "(S).replace('a', S)", "S|default('z')",
    ],
    "truth": [
        "N < N", "N > N", "N <= N", "N >= N", "N == N", "N != N", "N < N <= N", "S == S", "S in S", "N in xs",
        "N not in xs", "S not in ys", "not B", "B and B", "B or B", "N is even", "N is not odd", "S is defined",
    ],
}
KINDS = {"N": "number", "S": "text", "B": "truth"}


def make(source, kind, depth):
    if depth == 0:
        return source.choice(LEAVES[kind])
    parts = []
    for char in source.choice(FORMS[kind]):
        if char in KINDS:
            part = make(source, KINDS[char], source.randrange(depth))
            char = f"({part})" if source.random() < 0.35 else part
        parts.append(char)
    return "".join(parts)


def random_expressions():
    source = random.Random(SEED)
    for depth in (1, 2, 3):
        seen = set()
        while len(seen) < RANDOM_CASES_PER_DEPTH:
            expression = make(source, source.choice(list(FORMS)), depth)
            if len(expression) <= 160 and expression not in seen:
                seen.add(expression)
                yield f"random {depth}", expression


def printed(value):
    """The text that Shotput prints for a value"""
    if value is None:
        return ""
    if isinstance(value, bool):
        return str(value).lower()
    if isinstance(value, float) and value.is_integer():
        return str(int(value))
    if isinstance(value, (list, tuple)):
        return ",".join(printed(item) for item in value)
    if isinstance(value, dict):
        return "[object Object]"
    return str(value)


def not_constant(*_):
    """Keeps the compiler from joining constant parts itself, without `str_join`"""
    raise nodes.Impossible


def render(expression, finalize=None):
    """The text, or None when CPython refuses the expression.

    With `finalize` it is the text by the rules of Shotput: values print in its
    way, and a key of a missing value is missing too.
    """
    joined, folded = runtime.str_join, nodes.Concat.as_const
    if finalize:
        runtime.str_join = lambda parts: "".join(finalize(part) for part in parts)
        nodes.Concat.as_const = not_constant
    try:
        env = Environment(finalize=finalize, undefined=ChainableUndefined if finalize else Undefined)
        return env.from_string("{{ " + expression + " }}").render(**CONTEXT)
    except Exception:  # Every kind of failure counts as refused.
        return None
    finally:
        runtime.str_join, nodes.Concat.as_const = joined, folded


def main():
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--stdout", action="store_true", help="Print the cases instead of writing the file")
    args = parser.parse_args()
    written = ((group, expression) for group, all_ in WRITTEN.items() for expression in all_)
    cases = []
    for group, expression in (*written, *random_expressions()):
        case = [group, expression, render(expression)]
        shown = render(expression, printed)
        cases.append(case if shown == case[2] else [*case, shown])
    lines = ",\n".join("\t\t" + json.dumps(case, ensure_ascii=False) for case in cases)
    text = f'{{\n\t"context": {json.dumps(CONTEXT)},\n\t"cases": [\n{lines}\n\t]\n}}\n'
    if args.stdout:
        print(text)
    else:
        OUTPUT_FILE.write_text(text)
        print(f"Wrote {len(cases)} cases to {OUTPUT_FILE}")


if __name__ == "__main__":
    main()
