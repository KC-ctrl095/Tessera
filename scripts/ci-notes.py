"""ci-notes.py [--short] LOG: what went wrong in a run of cargo, as notes of GitHub's run (they can be read without
signing in).

One note per failed test with the start of its output, one per panic outside of those, one per error of the compiler
or of clippy. With --short a line or two per failed test, many in one note: for runs that are only looked at."""
import re
import sys

sys.stdout.reconfigure(encoding="utf-8", errors="replace")  # (Windows writes another one into a file.)
text = re.sub(r"\x1b\[[0-9;]*m", "", open(sys.argv[-1], encoding="utf-8", errors="replace").read())
lines = text.splitlines()


def note(title, said, kind="error", most=3000):
    print(f"::{kind} title={title}::" + "%0A".join(x.replace("%", "%25") for x in said)[:most])


if sys.argv[1] == "--short":
    told = []
    for name, where, body in re.findall(r"^thread '([^']+)' .*?panicked at (\S+):\d+:\n((?:(?!note: |thread ').*\n){0,4})", text, re.M):
        said = " / ".join(x.strip()[:220] for x in body.splitlines() if x.strip() and not x.startswith("test "))
        told.append(f"{name} ({where.replace(chr(92), '/').rsplit('/', 1)[-1]}): {said[:420]}")
    # (GitHub shows ten of a kind and step.)
    for n in range(8):
        part = []
        while told and sum(map(len, part)) + len(told[0]) < 3300:
            part.append(told.pop(0))
        if part:
            note(f"why {n + 1}", part, "notice", 3900)
    sys.exit()

for name, body in re.findall(r"^---- (\S+) stdout ----\n(.*?)(?=^---- |^failures:|\Z)", text, re.M | re.S)[:20]:
    note(name.replace("::", "."), [x for x in body.splitlines() if x.strip()][:15])
# Tests that run themselves again print their own panic outside of those blocks.
seen = set()
for i, line in enumerate(lines):
    if "panicked at" in line and line not in seen and len(seen) < 10:
        seen.add(line)
        note("panic", lines[i:i + 3])
found = [i for i, line in enumerate(lines) if re.match(r"error(\[\w+\])?: ", line) and "could not compile" not in line]
for i in found[:10]:
    note("compiler", lines[i:i + 2])
