#!/usr/bin/env python3
"""The maintainer's part of a release with a made-up GitHub: a folder is its draft, a small program its `gh`."""
import hashlib
import importlib.util
import io
import json
import os
from pathlib import Path
import stat
import tempfile
import unittest
from contextlib import redirect_stdout
from unittest.mock import patch
import zipfile

spec = importlib.util.spec_from_file_location("release_finish", Path(__file__).with_name("release-finish.py"))
finish = importlib.util.module_from_spec(spec)
spec.loader.exec_module(finish)
TAG, COMMIT = "v0.3.0", "c" * 40
# state.json says what this GitHub knows; every call is written down.
GH = '''#!/usr/bin/env python3
import hashlib, json, pathlib, shutil, sys
top = pathlib.Path(__file__).resolve().parent.parent
state = json.loads((top / "state.json").read_text())
a = sys.argv[1:]
with (top / "calls").open("a") as calls: calls.write(json.dumps(a) + "\\n")
def value(name): return a[a.index(name) + 1]
def copy(source, into):
    pathlib.Path(into).mkdir(parents=True, exist_ok=True)
    for f in (top / source).iterdir(): shutil.copy(f, into)
if a[:2] == ["release", "view"]: print(json.dumps({"isDraft": state["draft"]}))
elif a[:2] == ["release", "download"]: copy("draft", value("--dir"))
elif a[:2] == ["run", "list"]: print(json.dumps(state["runs"]))
elif a[:2] == ["run", "download"]:
    assert a[2] == "7" and value("--name") == "android-arm64-unsigned"
    copy("artifact", value("--dir"))
elif a[:2] == ["attestation", "verify"]:
    digest = hashlib.sha256(pathlib.Path(a[2]).read_bytes()).hexdigest()
    if state["proof"].get(digest) != [value("--repo"), value("--signer-workflow"), value("--source-ref"), value("--source-digest")]:
        sys.exit("no attestation for this file")
elif a[:2] == ["release", "upload"]:
    for f in a[3:a.index("--repo")]: shutil.copy(f, top / "draft")
elif a[:2] == ["release", "edit"]: assert "--draft=false" in a
else: sys.exit("unknown: " + " ".join(a))
'''


def package(file, entries):
    with zipfile.ZipFile(file, "w") as archive:
        for name, data in entries.items():
            archive.writestr(name, data)


class Finish(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.top = Path(temp.name)
        for name in ("bin", "draft", "artifact"):
            (self.top / name).mkdir()
        gh = self.top / "bin" / "gh"
        gh.write_text(GH)
        gh.chmod(gh.stat().st_mode | stat.S_IXUSR)
        self.addCleanup(patch.stopall)
        patch.dict(os.environ, {"PATH": f"{gh.parent}:{os.environ['PATH']}"}).start()
        patch.object(finish, "repository", return_value="someone/tessera").start()
        for name in ("tessera-linux-x86_64.tar.gz", "install.sh"):
            (self.top / "draft" / name).write_bytes(name.encode())
        (self.top / "draft" / "SHA256SUMS").write_text("the list without the app\n")
        package(self.top / "artifact" / "android-arm64-unsigned.apk", {"classes.dex": b"the app"})
        self.state = {"draft": True, "runs": [
            {"databaseId": 6, "headBranch": "main", "event": "workflow_dispatch", "conclusion": "success"},
            {"databaseId": 7, "headBranch": TAG, "event": "push", "conclusion": "success"}], "proof": {}}
        for file in [*(self.top / "draft").glob("[ti]*"), *(self.top / "artifact").iterdir()]:
            self.state["proof"][hashlib.sha256(file.read_bytes()).hexdigest()] = [
                "someone/tessera", "someone/tessera/.github/workflows/release.yml", f"refs/tags/{TAG}", COMMIT]
        self.know()
        self.added = {"META-INF/TESSERA.RSA": b"signature"}
        self.real = finish.run
        patch.object(finish, "run", side_effect=self.run_some).start()
        self.to = self.top / "release"

    def know(self):
        (self.top / "state.json").write_text(json.dumps(self.state))

    def run_some(self, *args, env=None):
        """gh really runs; signing and the check of the files have tests of their own."""
        if args[0] == "gh":
            return self.real(*args, env=env)
        if "--file" in args:
            self.assertEqual(env["TESSERA_ANDROID_PUBLIC_RELEASE"], "1")
            with zipfile.ZipFile(args[3]) as archive:
                inside = {n: archive.read(n) for n in archive.namelist()}
            package(args[4], {**inside, **self.added})
            return ""
        self.assertEqual((Path(args[1]).name, env["TESSERA_RELEASE_ANDROID"]), ("check-release.py", "true"))
        return "Release complete."

    def quietly(self, do, *args):
        with redirect_stdout(io.StringIO()):
            do(*args)

    def get(self):
        self.quietly(finish.get, TAG, COMMIT, self.to)

    def calls(self, *what):
        lines = [json.loads(line) for line in (self.top / "calls").read_text().splitlines()]
        return [c for c in lines if tuple(c[:len(what)]) == what]

    def test_from_the_draft_to_the_public_release(self):
        self.get()
        dist = self.to / "dist"
        self.assertEqual(sorted(f.name for f in dist.iterdir()),
                         ["SHA256SUMS", "install.sh", "tessera-android-arm64.apk", "tessera-linux-x86_64.tar.gz"])
        for line in (dist / "SHA256SUMS").read_text().splitlines():
            digest, name = line.split("  ")
            self.assertEqual(digest, hashlib.sha256((dist / name).read_bytes()).hexdigest())
        self.assertFalse(self.calls("release", "upload"), "getting changes nothing on GitHub")
        with self.assertRaisesRegex(finish.Wrong, "other files.*tessera-android-arm64.apk"):
            self.quietly(finish.publish, TAG, self.to)
        self.quietly(finish.put, TAG, self.to)
        self.quietly(finish.publish, TAG, self.to)
        self.assertEqual(len(self.calls("release", "edit")), 1)

    def test_a_file_put_there_by_somebody_else_stops_everything(self):
        (self.top / "draft" / "tessera-linux-x86_64.tar.gz").write_bytes(b"not what was built")
        with self.assertRaisesRegex(finish.Wrong, "no attestation"):
            self.get()
        self.assertFalse((self.to / "proven.json").exists())

    def test_a_build_of_another_commit_or_another_workflow_is_refused(self):
        for place, other in ((3, "d" * 40), (2, "refs/heads/main"), (1, "someone/tessera/.github/workflows/other.yml")):
            with self.subTest(other=other):
                digest = hashlib.sha256((self.top / "draft" / "install.sh").read_bytes()).hexdigest()
                before = self.state["proof"][digest]
                self.state["proof"][digest] = [other if i == place else v for i, v in enumerate(before)]
                self.know()
                with self.assertRaisesRegex(finish.Wrong, "no attestation"):
                    self.quietly(finish.get, TAG, COMMIT, self.top / other.replace("/", "-"))
                self.state["proof"][digest] = before

    def test_only_a_run_the_tag_started_counts(self):
        self.state["runs"].pop()
        self.know()
        with self.assertRaisesRegex(finish.Wrong, "No finished run"):
            self.get()

    def test_public_files_are_never_changed(self):
        self.get()
        self.state["draft"] = False
        self.know()
        for do in (lambda: finish.put(TAG, self.to), lambda: finish.publish(TAG, self.to),
                   lambda: finish.get(TAG, COMMIT, self.top / "again")):
            with self.assertRaisesRegex(finish.Wrong, "public already"):
                do()
        self.assertFalse(self.calls("release", "upload"))

    def test_the_signed_app_is_the_one_that_was_built(self):
        self.added = {"classes2.dex": b"something more"}
        with self.assertRaisesRegex(finish.Wrong, "holds other files"):
            self.get()

    def test_a_file_changed_after_the_proof_goes_nowhere(self):
        self.get()
        (self.to / "dist" / "install.sh").write_bytes(b"changed")
        for do in (finish.put, finish.publish):
            with self.assertRaisesRegex(finish.Wrong, "changed since it was proven"):
                do(TAG, self.to)
        with self.assertRaisesRegex(finish.Wrong, "holds v0.3.0"):
            finish.put("v0.4.0", self.to)

    def test_a_draft_somebody_changed_meanwhile_does_not_go_public(self):
        self.get()
        self.quietly(finish.put, TAG, self.to)
        (self.top / "draft" / "install.sh").write_bytes(b"changed")
        with self.assertRaisesRegex(finish.Wrong, "other files.*install.sh"):
            finish.publish(TAG, self.to)
        self.assertFalse(self.calls("release", "edit"))


if __name__ == "__main__":
    unittest.main()
