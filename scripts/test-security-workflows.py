#!/usr/bin/env python3
"""Release action pins, and that nothing on GitHub can sign or publish, without running CI."""
import os
import pathlib
import re
import subprocess
import tempfile
import textwrap
import unittest

ROOT = pathlib.Path(__file__).resolve().parent.parent


def script(text, step):
    """What a step of a workflow runs."""
    body = text[text.index(f"- name: {step}\n"):].split("run: |\n", 1)[1]
    lines = body.splitlines()
    indent = len(lines[0]) - len(lines[0].lstrip())
    kept = []
    for line in lines:
        if line.strip() and len(line) - len(line.lstrip()) < indent:
            break
        kept.append(line)
    return textwrap.dedent("\n".join(kept)) + "\n"


class Workflows(unittest.TestCase):
    def test_every_action_has_a_full_sha_and_tag_comment(self):
        for name in ("ci", "macos", "release", "windows"):
            text = (ROOT / ".github/workflows" / f"{name}.yml").read_text()
            actions = [line.strip() for line in text.splitlines() if "uses:" in line]
            self.assertTrue(actions)
            for line in actions:
                self.assertRegex(line, r"uses: [\w-]+/[\w-]+@[0-9a-f]{40} # v\S+$")

    def test_a_release_run_holds_no_secret_and_makes_only_a_draft(self):
        text = (ROOT / ".github/workflows/release.yml").read_text()
        self.assertNotIn("secrets.", text)
        self.assertNotIn("KEYSTORE", text)
        # What is built is proven by tag and commit, so a run by hand on some branch must not exist.
        self.assertNotIn("workflow_dispatch", text)
        create = [line for line in text.splitlines() if "gh release create" in line]
        self.assertEqual(len(create), 1)
        self.assertIn("--draft", create[0])
        self.assertLess(text.index("What is public never changes"), text.index("--clobber"))
        self.assertLess(text.index("attest-build-provenance@"), text.index("gh release create"))
        # Whoever could name the tag of a public release would replace what people's computers check.
        self.assertNotIn("gh release view", text)
        self.assertIn("unsigned/*", text)
        # Only the last job may write to the repository.
        self.assertEqual(text.count("contents: write"), 1)
        self.assertGreater(text.index("contents: write"), text.index("  draft:"))

    def test_the_files_of_a_public_release_are_never_replaced(self):
        text = (ROOT / ".github/workflows/release.yml").read_text()
        # What GitHub lists under the tag (a line for each: is it a draft?), and what may happen then.
        cases = [
            ("", 0, True, "create"),
            ("true", 0, True, "upload"),
            ("false", 0, False, None),
            ("true\nfalse", 0, False, None),
            ("false\ntrue", 0, False, None),
            # GitHub didn't answer: nobody knows, so nothing happens.
            ("", 1, False, None),
        ]
        for listed, failed, goes_on, then in cases:
            for step in ("What is public never changes", "The draft"):
                with self.subTest(listed=listed, failed=failed, step=step), tempfile.TemporaryDirectory() as folder:
                    folder = pathlib.Path(folder)
                    (folder / "dist").mkdir()
                    (folder / "dist/a file").write_text("new")
                    gh = folder / "bin/gh"
                    gh.parent.mkdir()
                    gh.write_text(
                        '#!/bin/sh\necho "$1 $2" >> "$SEEN"\n'
                        '[ "$1" = api ] || exit 0\n'
                        '[ -z "$LISTED" ] || printf "%s\\n" "$LISTED"\nexit "$FAILED"\n'
                    )
                    gh.chmod(0o755)
                    env = {
                        "PATH": f"{gh.parent}:{os.environ['PATH']}",
                        "SEEN": str(folder / "seen"),
                        "LISTED": listed,
                        "FAILED": str(failed),
                        "TAG": "v1.2.3",
                        "GITHUB_REPOSITORY": "somebody/something",
                    }
                    (folder / "step.sh").write_text(script(text, step))
                    # GitHub's own way to run a step.
                    ran = subprocess.run(["bash", "-e", "step.sh"], cwd=folder, env=env, capture_output=True, text=True)
                    self.assertEqual(ran.returncode == 0, goes_on, ran)
                    did = [line.split()[1] for line in (folder / "seen").read_text().splitlines() if line[:3] != "api"]
                    self.assertEqual(did, [then] if then and step == "The draft" else [])


if __name__ == "__main__":
    unittest.main()
