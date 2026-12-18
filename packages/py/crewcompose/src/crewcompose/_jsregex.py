"""Compile ECMAScript regular expressions with Python's `re`, keeping JavaScript semantics.

JSON Schema `pattern` values are ECMAScript regexes, and the TypeScript validator's own
patterns are JavaScript literals. The differences that matter in practice are:

* `$` matches only at the very end of the input (Python's `$` also matches before a final newline);
* `.` excludes all four JavaScript line terminators;
* `\\s` is JavaScript's whitespace set; `\\d`, `\\w` and `\\b` are ASCII only (hence `re.ASCII`);
* `[]` never matches and `[^]` matches anything;
* named groups are written `(?<name>...)` and back-referenced as `\\k<name>`.
"""

from __future__ import annotations

import re
import warnings
from functools import lru_cache

#: JavaScript's WhiteSpace and LineTerminator characters, as the body of a character class.
JS_WHITESPACE_CLASS = "\\t\\n\\x0b\\x0c\\r \\xa0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000\\ufeff"
#: The same characters as a plain string, for str.strip().
JS_WHITESPACE = "\t\n\x0b\x0c\r \xa0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff"
_DOT = "[^\\n\\r\\u2028\\u2029]"


def translate(source: str) -> str:
    """Rewrite an ECMAScript regex source as an equivalent Python regex source (for use with re.ASCII)."""
    out: list[str] = []
    i = 0
    n = len(source)
    in_class = False
    while i < n:
        c = source[i]
        if c == "\\" and i + 1 < n:
            d = source[i + 1]
            if d == "s":
                out.append(JS_WHITESPACE_CLASS if in_class else f"[{JS_WHITESPACE_CLASS}]")
                i += 2
                continue
            if d == "S" and not in_class:
                out.append(f"[^{JS_WHITESPACE_CLASS}]")
                i += 2
                continue
            if d == "u" and i + 2 < n and source[i + 2] == "{":
                end = source.find("}", i + 3)
                if end != -1:
                    out.append(f"\\U{int(source[i + 3 : end], 16):08x}")
                    i = end + 1
                    continue
            if d == "k" and i + 2 < n and source[i + 2] == "<" and not in_class:
                end = source.find(">", i + 3)
                if end != -1:
                    out.append(f"(?P={source[i + 3 : end]})")
                    i = end + 1
                    continue
            if d == "/":
                out.append("/")
                i += 2
                continue
            out.append(c + d)
            i += 2
            continue
        if in_class:
            if c == "]":
                in_class = False
                out.append(c)
            elif c == "[":
                out.append("\\[")
            else:
                out.append(c)
            i += 1
            continue
        if c == "[":
            if source.startswith("]", i + 1):
                out.append("(?!)")
                i += 2
                continue
            if source.startswith("^]", i + 1):
                out.append("[\\s\\S]")
                i += 3
                continue
            in_class = True
            out.append("[")
            i += 1
            if source.startswith("^", i):
                out.append("^")
                i += 1
            continue
        if c == "$":
            out.append("\\Z")
        elif c == ".":
            out.append(_DOT)
        elif c == "(" and source.startswith("?<", i + 1) and not source.startswith(("?<=", "?<!"), i + 1):
            out.append("(?P<")
            i += 3
            continue
        else:
            out.append(c)
        i += 1
    return "".join(out)


@lru_cache(maxsize=1024)
def js_regex(source: str, ignore_case: bool = False) -> re.Pattern[str]:
    """Compile an ECMAScript regex source. Raises re.error when Python cannot express it."""
    flags = re.ASCII | (re.IGNORECASE if ignore_case else 0)
    with warnings.catch_warnings():
        warnings.simplefilter("ignore", FutureWarning)
        return re.compile(translate(source), flags)


def js_trim(value: str) -> str:
    """String.prototype.trim."""
    return value.strip(JS_WHITESPACE)
