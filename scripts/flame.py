#!/usr/bin/env python3
"""Where the time goes, as a flame graph for reading and for showing.

  flame.py record now.json --pid 1234 [--seconds 60] [--title Now] [--cost 14.2 --unit "ms a step"]
  flame.py fold perf.script now.json     the same from a saved `perf script -F comm,tid,ip,sym,dso --no-inline`
  flame.py text now.json [--top 40]      what costs most, by itself and with what it calls
  flame.py page OUT.html before.json [now.json]   the picture; with a cost on each, the cheaper one is narrower

Needs Linux's `perf` (PERF= names another one) and a server built with names: docs/TESTING.md, "Flame graphs". The interface's
trees come from apps/tessera/ui/dev/flame.mjs. A tree is [name, kind, by itself, [children]].
"""
import argparse, collections, json, os, pathlib, re, subprocess, sys, tempfile

HERE = pathlib.Path(__file__).resolve().parent
KINDS = {"t": "Tessera", "l": "libraries", "s": "SQLite", "c": "crypto", "a": "memory", "k": "kernel", "r": "runtime"}
# Frames that say nothing between two others: how a task is polled, started or guarded.
WRAPPER = re.compile(r"^\[|::(poll|call_once|call_mut|call|with|drop_in_place)$|::(run_after_open|run_opened)\b|activity::monitor|spawn_unchecked|backtrace|catch_unwind|block_in_place|^blocking::run|tessera_core::blocking::run")
KERNEL_CALL = re.compile(r"^(__x64_sys_|__arm64_sys_|__do_sys_|do_sys_|asm_exc_|asm_sysvec|ret_from_fork)")
SHORTER = (("tessera_core::", ""), ("tessera_server::", "server "), ("engine::Inner::", ""), ("store::Store::", "store "), ("::{}", ""), ("{}", ""))
MANGLED = (("$LT$", "<"), ("$GT$", ">"), ("$u20$", " "), ("$RF$", "&"), ("$C$", ","), ("$u7b$", "{"), ("$u7d$", "}"), ("$BP$", "*"))


def no_generics(s):
    """What stands between angle brackets goes, "->" stays."""
    out, depth = [], 0
    for k, ch in enumerate(s):
        if ch == "<":
            depth += 1
        elif ch == ">" and depth and s[k - 1] != "-":
            depth -= 1
        elif not depth:
            out.append(ch)
    return "".join(out)


def closing(s):
    """Where the angle bracket that opens s ends."""
    depth = 0
    for k, ch in enumerate(s):
        if ch == "<":
            depth += 1
        elif ch == ">" and s[k - 1] != "-":
            depth -= 1
            if not depth:
                return k
    return len(s)


def short(symbol, seen={}):
    """A symbol as a person would write it: "<Grep as Tool>::run::{closure#0}" is "search::Grep::run::{}"."""
    if symbol in seen:
        return seen[symbol]
    s = re.sub(r"::h[0-9a-f]{16}$", "", symbol).split("+0x")[0]
    for a, b in MANGLED:
        s = s.replace(a, b)
    s = re.sub(r"\{closure#\d+\}|\{\{closure\}\}", "{}", s).replace("{shim:vtable#0}", "").replace("::<", "<")
    s = s[1:] if s.startswith("_<") else s
    if s.startswith("<"):
        end = closing(s)
        who = no_generics(s[1:end].split(" as ")[0]).strip("& ").replace("mut ", "")
        s = "::".join([x for x in who.split("::") if x][-2:]) + no_generics(s[end + 1:])
    else:
        s = no_generics(s)
    s = re.sub(r"(::\{\})+", "::{}", s).strip(": ") or symbol[:120]
    seen[symbol] = s
    return s


def kind(s, dso):
    if dso.startswith("[") or "vmlinux" in dso or re.search(r"\.ko(\.|$)", dso):
        return "k"
    if re.search(r"sqlite|fts5|\bpager|\bbtree|walIndex|unix(Read|Write|Lock|Shm)", s):
        return "s"
    if re.search(r"chacha|poly1305|snow::|curve25519|sha2|sha256|sha512|aes|gcm|rustls|ring::|aws_lc|blake", s, re.I):
        return "c"
    if re.search(r"^_?(int_)?(malloc|free|calloc|realloc|cfree)|_int_free|_int_malloc|malloc_consolidate|unlink_chunk|sysmalloc|memcpy|memmove|memset|memcmp|__rdl_|__rust_(de|re)?alloc|alloc::raw_vec|mi_", s):
        return "a"
    if "tessera" in s.split(" as ")[0][:90] and not re.match(r"<?(std|core|alloc|tokio|futures)", s):
        return "t"
    return "r" if re.search(r"^<?(std|core|alloc|tokio|mio|futures|parking_lot)|tokio", s) else "l"


def stacks(path):
    """Each sample of a `perf script`: [(name, kind)], outermost first."""
    frame = re.compile(r"^\s+[0-9a-f]+\s+(.*?)\s+\((.*?)\)\s*$")
    known, stack = {}, []

    def done():
        names = []
        for key in reversed(stack):
            if key not in known:
                symbol, dso = key
                known[key] = (short(symbol), kind(symbol, dso)) if symbol != "[unknown]" else (f"[{dso.split('/')[-1]}]", kind(symbol, dso))
            if not names or names[-1][0] != known[key][0]:
                names.append(known[key])
        return names

    with open(path, encoding="utf-8", errors="replace") as f:
        for line in f:
            m = frame.match(line)
            if m:
                stack.append(m.groups())
            elif not line.strip() and stack:
                yield done()
                stack = []
    if stack:
        yield done()


def readable(names):
    """Without the runtime's wrappers; of the kernel the call and its end."""
    last = len(names) - 1
    call = next((i for i, (n, k) in enumerate(names) if k == "k" and KERNEL_CALL.search(n)), None)
    kept = []
    for i, (n, k) in enumerate(names):
        if k == "k":
            if i == call:
                n = re.sub(r"__(x64|arm64)_sys_|asm_exc_|asm_", "", n)
            elif i != last:
                continue
        elif i != last and (k == "r" or WRAPPER.search(n)):
            continue
        if k != "k":
            for a, b in SHORTER:
                n = n.replace(a, b)
        if not kept or kept[-1][0] != n:
            kept.append((n, k))
    return kept or names


def fold(path, options):
    root, count = ["all", "r", 0, {}], 0
    for names in stacks(path):
        # What the profiler itself costs isn't the program's.
        if any(re.search(r"perf_event|perf_ibs|perf_ctx", n) for n, _ in names):
            continue
        names = names if options.whole else readable(names)
        if options.under:
            at = next((i for i, (n, _) in enumerate(names) if re.search(options.under, n)), None)
            if at is None:
                continue
            names = names[at:]
        count, node = count + 1, root
        for n, k in names:
            node = node[3].setdefault(n, [n, k, 0, {}])
        node[2] += 1

    def pack(n):
        return [n[0], n[1], n[2], [pack(c) for c in n[3].values()]]

    out = {"title": options.title, "total": count, "tree": pack(root)}
    if options.cost:
        out |= {"cost": options.cost, "unit": options.unit}
    pathlib.Path(options.out).write_text(json.dumps(out, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    print(f"{count} samples")


def record(options):
    perf = os.environ.get("PERF", "perf")
    with tempfile.TemporaryDirectory() as tmp:
        data, script = f"{tmp}/perf.data", f"{tmp}/perf.script"
        subprocess.run([perf, "record", "-q", "-F", "997", "-g", "--call-graph", "fp", "-o", data, "-p", str(options.pid), "--", "sleep", str(options.seconds)], check=True)
        with open(script, "w") as f:
            subprocess.run([perf, "script", "-i", data, "--no-inline", "-F", "comm,tid,ip,sym,dso"], stdout=f, stderr=subprocess.DEVNULL, check=True)
        fold(script, options)


def text(options):
    d = json.loads(pathlib.Path(options.tree).read_text(encoding="utf-8"))
    alone, whole, kinds, of = collections.Counter(), collections.Counter(), collections.Counter(), {}

    def walk(n, above):
        t = n[2] + sum(walk(c, above | {n[0]}) for c in n[3])
        alone[n[0]] += n[2]
        kinds[n[1]] += n[2]
        of[n[0]] = n[1]
        if n[0] not in above:
            whole[n[0]] += t
        return t

    walk(d["tree"], frozenset())
    names = KINDS | {k: v.lower() for k, v in d.get("kinds", {}).items()}
    say = lambda v: f"{100 * v / d['total']:6.2f}%" + (f" {d['cost'] * v / d['total']:9.2f} {d['unit']}" if d.get("cost") else "")
    print(d["title"], "·", ", ".join(f"{names[k]} {100 * v / d['total']:.0f}%" for k, v in kinds.most_common()))
    for head, counted in (("by themselves", alone), ("with what they call", whole)):
        print(f"\n== {head}")
        for n, v in counted.most_common(options.top):
            print(f"{say(v)}  {names[of[n]]:9} {n[:150]}")


def total(n):
    return n[2] + sum(total(c) for c in n[3])


def drawn(n, floor):
    """Biggest first, and what would be thinner than a line put together."""
    kids = sorted(((total(c), c) for c in n[3]), key=lambda x: -x[0])
    small = sum(t for t, _ in kids if t < floor)
    return [n[0], n[1], n[2], [drawn(c, floor) for t, c in kids if t >= floor] + ([["…", "l", small, []]] if small else [])]


def page(options):
    data = [json.loads(pathlib.Path(p).read_text(encoding="utf-8")) for p in options.trees]
    for d in data:
        d["tree"] = drawn(d["tree"], d["total"] * 0.0005)
    data = [{k: d[k] for k in ("title", "tree", "cost", "unit", "kinds") if k in d} for d in data]
    html = (HERE / "flame.html").read_text(encoding="utf-8")
    pathlib.Path(options.out).write_text(html.replace("/*DATA*/[]", json.dumps(data, ensure_ascii=False, separators=(",", ":")).replace("</", "<\\/")), encoding="utf-8")


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest="what", required=True)
    for what, does in (("record", record), ("fold", fold)):
        p = sub.add_parser(what)
        if what == "fold":
            p.add_argument("script")
        p.add_argument("out")
        if what == "record":
            p.add_argument("--pid", type=int, required=True)
            p.add_argument("--seconds", type=int, default=60)
        p.add_argument("--title", default="Server")
        p.add_argument("--cost", type=float, help="what the same work cost: an equal unit in both trees of a page")
        p.add_argument("--unit", default="ms")
        p.add_argument("--under", help="only what runs under this function")
        p.add_argument("--whole", action="store_true", help="with the runtime's wrappers and all of the kernel")
        p.set_defaults(run=does if what == "record" else lambda o: fold(o.script, o))
    p = sub.add_parser("text")
    p.add_argument("tree")
    p.add_argument("--top", type=int, default=40)
    p.set_defaults(run=text)
    p = sub.add_parser("page")
    p.add_argument("out")
    p.add_argument("trees", nargs="+")
    p.set_defaults(run=page)
    options = ap.parse_args()
    options.run(options)


if __name__ == "__main__":
    sys.exit(main())
