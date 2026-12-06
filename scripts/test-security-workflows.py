#!/usr/bin/env python3
"""Release action pins and just-in-time signing material, without running CI."""
import pathlib
import re
import unittest

ROOT = pathlib.Path(__file__).resolve().parent.parent


class Workflows(unittest.TestCase):
    def test_every_action_has_a_full_sha_and_tag_comment(self):
        for name in ("ci", "release"):
            text = (ROOT / ".github/workflows" / f"{name}.yml").read_text()
            actions = [line.strip() for line in text.splitlines() if "uses:" in line]
            self.assertTrue(actions)
            for line in actions:
                self.assertRegex(line, r"uses: [\w-]+/[\w-]+@[0-9a-f]{40} # v\S+$")

    def test_signing_material_is_not_written_during_setup(self):
        text = (ROOT / ".github/workflows/release.yml").read_text()
        setup, signing = text.split("      - name: Sign for release", 1)
        self.assertNotIn("base64 --decode", setup)
        self.assertEqual(signing.count("base64 --decode"), 1)
        self.assertLess(signing.index("base64 --decode"), signing.index("sh scripts/android-sign.sh"))
        self.assertIn("trap 'rm -f", signing)
        self.assertIn("unset KEY PASSWORD", signing)


if __name__ == "__main__":
    unittest.main()
