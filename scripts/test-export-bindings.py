#!/usr/bin/env python3
"""Offline regression checks for the binding export command."""

import importlib.util
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location(
    "export_bindings", Path(__file__).with_name("export-bindings.py")
)
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)


class ExportTests(unittest.TestCase):
    def test_only_trailing_spaces_and_tabs_change(self):
        raw = b'// doc \t\r\nexport type T = { text: "a b", };  \n\tfield\t\n'
        clean = b'// doc\r\nexport type T = { text: "a b", };\n\tfield\n'
        self.assertEqual(module.normalize(raw), clean)
        self.assertEqual(module.normalize(clean), clean)

    def test_export_finishes_before_normalizing_and_is_repeatable(self):
        with tempfile.TemporaryDirectory() as directory:
            output = Path(directory) / "output"

            def cargo(args, *, cwd, env, check):
                self.assertEqual(args[:3], ["cargo", "test", "--locked"])
                self.assertEqual(cwd, module.ROOT)
                self.assertTrue(check)
                staging = Path(env["TS_RS_EXPORT_DIR"])
                self.assertNotEqual(staging, output)
                (staging / "Type.ts").write_bytes(b"export type T = string; \n")

            with patch.object(module.subprocess, "run", side_effect=cargo):
                module.export(output)
                target = output / "Type.ts"
                self.assertEqual(target.read_bytes(), b"export type T = string;\n")
                before = target.stat().st_mtime_ns
                module.export(output)
                self.assertEqual(target.stat().st_mtime_ns, before)

    def test_failed_cargo_does_not_change_existing_bindings(self):
        with tempfile.TemporaryDirectory() as directory:
            output = Path(directory)
            target = output / "Type.ts"
            target.write_bytes(b"previous\n")
            with patch.object(module.subprocess, "run", side_effect=subprocess.CalledProcessError(1, "cargo")):
                with self.assertRaises(subprocess.CalledProcessError):
                    module.export(output)
            self.assertEqual(target.read_bytes(), b"previous\n")

    def test_empty_export_does_not_replace_existing_bindings(self):
        with tempfile.TemporaryDirectory() as directory:
            output = Path(directory)
            with patch.object(module.subprocess, "run"):
                with self.assertRaisesRegex(RuntimeError, "no bindings"):
                    module.export(output)
            self.assertEqual(list(output.iterdir()), [])


if __name__ == "__main__":
    unittest.main()
