#!/usr/bin/env python3
"""The announcement of a release: made, signed, proven. Throwaway keys only."""
import base64
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

TOOL = Path(__file__).with_name("release-feed.py")
spec = importlib.util.spec_from_file_location("release_feed", TOOL)
feed = importlib.util.module_from_spec(spec)
spec.loader.exec_module(feed)
# The key with the seed 01 01 01 … as openssl keeps it.
SEED = bytes.fromhex("302e020100300506032b657004220420") + b"\x01" * 32


class ReleaseFeed(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.top = Path(temp.name)
        self.files = self.top / "files"
        self.files.mkdir()
        (self.files / "tessera-linux-x86_64.tar.gz").write_bytes(b"the build")
        (self.files / "install.sh").write_bytes(b"not a build")
        self.notes = self.top / "notes.txt"
        self.notes.write_text("# What is new\n\n- Updates install with one press.\n* Faster.\n")
        self.out = self.top / "releases" / "latest.json"
        self.key = self.top / "key"
        self.keys = self.top / "keys.txt"
        self.keys.write_text("# whose signature counts\n" + self.run_tool("new-key", self.key).stdout)

    def run_tool(self, *args, ok=True, **env):
        env = {**os.environ, "TESSERA_RELEASE_KEY": "", "TESSERA_RELEASE_KEY_FILE": str(self.key), **env}
        done = subprocess.run([sys.executable, TOOL, *map(str, args)], capture_output=True, text=True, env=env, check=False)
        self.assertEqual(done.returncode == 0, ok, done.stderr)
        return done

    def publish(self, version="0.3.0"):
        self.run_tool("make", self.files, "--version", version, "--notes", self.notes, "--date", "2026-12-24",
                      "--out", self.out, "--unproven")
        self.run_tool("sign", self.out)

    def check(self, ok=True):
        return self.run_tool("check", self.out, "--folder", self.files, "--keys", self.keys, ok=ok)

    def test_made_signed_and_proven(self):
        self.publish()
        made = json.loads(self.out.read_text())
        self.assertEqual((made["schema"], made["version"], made["date"]), (1, "0.3.0", "2026-12-24"))
        self.assertEqual(made["notes"], ["Updates install with one press.", "Faster."])
        self.assertEqual(list(made["files"]), ["linux-x86_64-cli"])
        self.assertEqual(made["files"]["linux-x86_64-cli"]["size"], 9)
        self.assertIn("signed and complete", self.check().stdout)

    def test_only_files_whose_origin_was_proven_are_announced(self):
        def make(ok, version="0.3.0"):
            return self.run_tool("make", self.files, "--version", version, "--notes", self.notes, "--out", self.out, ok=ok)
        self.assertIn("wasn't proven", make(False).stderr)
        (self.files / "SHA256SUMS").write_text("not a build either\n")
        seen = {n: feed.sha256(self.files / n) for n in ("install.sh", "tessera-linux-x86_64.tar.gz")}
        (self.top / "proven.json").write_text(json.dumps({"tag": "v0.3.0", "commit": "c" * 40, "files": seen}))
        make(True)
        self.assertIn("is of v0.3.0", make(False, "0.4.0").stderr)
        (self.files / "tessera-linux-x86_64.tar.gz").write_bytes(b"put here afterwards")
        self.assertIn("changed since it was proven", make(False).stderr)

    def test_a_changed_word_a_changed_build_or_another_key_is_refused(self):
        self.publish()
        text = self.out.read_text()
        self.out.write_text(text.replace("Faster", "Slower"))
        self.assertIn("signature doesn't fit", self.check(ok=False).stderr)
        self.out.write_text(text)
        (self.files / "tessera-linux-x86_64.tar.gz").write_bytes(b"The build")
        self.assertIn("another build", self.check(ok=False).stderr)
        (self.files / "tessera-linux-x86_64.tar.gz").write_bytes(b"the build")
        self.check()
        self.keys.write_text(self.run_tool("new-key", self.top / "other").stdout)
        self.assertIn("signature doesn't fit", self.check(ok=False).stderr)
        self.keys.write_text("# none\n")
        self.assertIn("No key", self.check(ok=False).stderr)
        self.assertIn("No key", self.run_tool("keys", "--keys", self.keys, ok=False).stderr)

    def test_the_key_stays_with_its_owner(self):
        self.assertEqual(self.key.stat().st_mode & 0o777, 0o600)
        self.assertIn("never overwritten", self.run_tool("new-key", self.key, ok=False).stderr)
        self.publish()
        self.key.chmod(0o644)
        self.assertIn("can be read by others", self.run_tool("sign", self.out, ok=False).stderr)
        # From the environment, as its whole text or as the one line inside it.
        line = "".join(self.key.read_text().splitlines()[1:-1])
        signature = Path(f"{self.out}.sig").read_text()
        for text in (self.key.read_text(), line):
            done = self.run_tool("sign", self.out, TESSERA_RELEASE_KEY=text)
            self.assertNotIn(line, done.stdout + done.stderr)
            self.assertEqual(Path(f"{self.out}.sig").read_text(), signature)

    def test_a_version_and_notes_people_can_read(self):
        for version in ("0.3", "v0.3.0", "0.3.0 beta"):
            self.run_tool("make", self.files, "--version", version, "--notes", self.notes, "--out", self.out, ok=False)
        self.notes.write_text("x" * 161)
        self.run_tool("make", self.files, "--version", "0.3.0", "--notes", self.notes, "--out", self.out, ok=False)

    def test_what_is_signed_here_is_what_tessera_proves(self):
        # The same line is in crates/release/src/tests.rs, proven there.
        with patch.dict(os.environ, {"TESSERA_RELEASE_KEY": base64.b64encode(SEED).decode()}):
            self.assertEqual(feed.public_line(feed.private_key()), "iojj3XQJ8ZX9UtstPLpdcspnCb8dlBIb83SIAbQPb1w=")
            self.assertEqual(feed.sign(b"{}\n"), KNOWN)


KNOWN = "kZMjTYz5dTjYFwaRSFWekYi2ibEPo8jJ2827L+/murt8gYJsxytMYHf4EZQVSu7rAZvNBQo9GrVOXhDn5suaAA=="

if __name__ == "__main__":
    unittest.main()
