#!/usr/bin/env python3
"""Offline checks for the flame graph of the server (scripts/flame.py)."""

import json
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import unittest

FLAME = Path(__file__).with_name("flame.py")
# Two samples of a search, one of the profiler itself, one of a thread without names.
SCRIPT = """tokio-rt-worker 101
\t    7f0000000001 __d_lookup ([kernel.kallsyms])
\t    7f0000000002 do_syscall_64 ([kernel.kallsyms])
\t    7f0000000003 __x64_sys_openat ([kernel.kallsyms])
\t    555500000001 <tessera_core::tools::search::Grep as tessera_core::tools::Tool>::run::{closure#0} (/opt/tessera)
\t    555500000002 <core::pin::Pin<alloc::boxed::Box<dyn core::future::future::Future>> as core::future::future::Future>::poll (/opt/tessera)
\t    555500000003 tessera_core::engine::Inner::run_tools::{closure#1}::{closure#0} (/opt/tessera)

tokio-rt-worker 101
\t    555500000009 <tessera_core::tools::search::Grep as tessera_core::tools::Tool>::run::{closure#0} (/opt/tessera)
\t    555500000003 tessera_core::engine::Inner::run_tools::{closure#1}::{closure#0} (/opt/tessera)

tokio-rt-worker 101
\t    7f0000000009 perf_event_task_tick ([kernel.kallsyms])
\t    555500000003 tessera_core::engine::Inner::run_tools::{closure#1} (/opt/tessera)

other 102
\t    7f000000000a [unknown] (/usr/lib/libc.so.6)
"""


class FlameTests(unittest.TestCase):
    def setUp(self):
        self.folder = tempfile.TemporaryDirectory()
        self.at = Path(self.folder.name)
        (self.at / "perf.script").write_text(SCRIPT, encoding="utf-8")

    def tearDown(self):
        self.folder.cleanup()

    def run_tool(self, *args):
        return subprocess.run([sys.executable, FLAME, *map(str, args)], check=True, capture_output=True, text=True).stdout

    def fold(self, name, *more):
        self.run_tool("fold", self.at / "perf.script", self.at / name, *more)
        return json.loads((self.at / name).read_text(encoding="utf-8"))

    def test_a_tree_holds_the_programs_own_time_under_readable_names(self):
        d = self.fold("a.json", "--title", "Before", "--cost", "12.5", "--unit", "ms a step")
        self.assertEqual((d["total"], d["cost"], d["unit"]), (3, 12.5, "ms a step"))
        tools, lib = d["tree"][3]
        self.assertEqual(tools, ["run_tools", "t", 0, [["search::Grep::run", "t", 1, [["openat", "k", 0, [["__d_lookup", "k", 1, []]]]]]]])
        self.assertEqual(lib, ["[libc.so.6]", "l", 1, []])

    def test_only_what_runs_under_a_function(self):
        self.assertEqual(self.fold("a.json", "--under", "Grep")["tree"][3][0][0], "search::Grep::run")

    def test_the_text_and_the_page(self):
        self.fold("a.json", "--title", "Before", "--cost", "12")
        self.fold("b.json", "--title", "Now", "--cost", "6")
        said = self.run_tool("text", self.at / "a.json")
        self.assertRegex(said, r"33\.33% +4\.00 ms +Tessera +search::Grep::run")
        self.run_tool("page", self.at / "o.html", self.at / "a.json", self.at / "b.json")
        page = (self.at / "o.html").read_text(encoding="utf-8")
        self.assertEqual([d["title"] for d in json.loads(re.search(r"const DATA = (\[.*\]);", page)[1])], ["Before", "Now"])


if __name__ == "__main__":
    unittest.main()
