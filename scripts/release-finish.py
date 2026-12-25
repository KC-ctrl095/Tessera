#!/usr/bin/env python3
"""The maintainer's part of a release, on a computer of their own: what GitHub built is proven, the Android app signed, the draft made public.

  release-finish.py get v0.3.0 --commit FULL_COMMIT --to FOLDER
      Fetches the draft's files, proves that this repository's release workflow built each of them from exactly
      that commit under exactly that tag, signs the Android app, renews SHA256SUMS and checks the whole release.
      Nothing changes on GitHub. FOLDER/dist is then what people get: test those files.
  release-finish.py put v0.3.0 --from FOLDER
      The signed Android app and the new checksums go onto the draft.
  release-finish.py publish v0.3.0 --from FOLDER
      Compares what lies on the draft with FOLDER, byte for byte, and makes it public.

After that: release-feed.py, which tells every Tessera. It takes only a folder proven here.

Needs gh with a token for the repository (GH_TOKEN: contents and actions), and what check-release.py and
android-sign.sh need. The Android key is named as for a local public build: TESSERA_KEYSTORE,
TESSERA_KEYSTORE_PASS_FILE, TESSERA_KEY_ALIAS. It never leaves the maintainer's computer.
See docs/RELEASING.md.
"""
import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
import zipfile

ROOT = Path(__file__).resolve().parent.parent
WORKFLOW = "release.yml"
UNSIGNED = "android-arm64-unsigned"
APP = "tessera-android-arm64.apk"
SUMS = "SHA256SUMS"
PROOF = "proven.json"


class Wrong(Exception):
    pass


def need(ok, why):
    if not ok:
        raise Wrong(why)


def run(*args, env=None):
    done = subprocess.run([str(a) for a in args], capture_output=True, text=True, env=env, check=False)
    said = (done.stderr.strip() or done.stdout.strip()).splitlines()
    need(done.returncode == 0, f"{args[0]} {args[1]} {args[2]} failed: {' '.join(said[-3:])}")
    return done.stdout


def repository():
    found = re.search(r'^repository\s*=\s*"https://github\.com/([^/"]+/[^/"]+?)/?"', (ROOT / "Cargo.toml").read_text(), re.M)
    need(found, "Cargo.toml names no repository on GitHub")
    return found.group(1)


def sha256(file):
    hasher = hashlib.sha256()
    with file.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1 << 20), b""):
            hasher.update(chunk)
    return hasher.hexdigest()


def sums(folder):
    return {file.name: sha256(file) for file in sorted(folder.iterdir()) if file.name != SUMS}


def draft(repo, tag):
    """What must be true before anything of this tag is touched."""
    state = json.loads(run("gh", "release", "view", tag, "--repo", repo, "--json", "isDraft"))
    need(state["isDraft"], f"{tag} is public already. Its files are never changed: raise the version")


def prove(repo, tag, commit, file):
    """GitHub's signed word that this very file came out of the release workflow at that commit and tag."""
    run("gh", "attestation", "verify", file, "--repo", repo,
        "--signer-workflow", f"{repo}/.github/workflows/{WORKFLOW}",
        "--source-ref", f"refs/tags/{tag}", "--source-digest", commit, "--deny-self-hosted-runners")


def build_run(repo, tag, commit):
    runs = json.loads(run("gh", "run", "list", "--repo", repo, "--workflow", WORKFLOW, "--commit", commit,
                          "--json", "databaseId,headBranch,event,conclusion"))
    good = [r["databaseId"] for r in runs if (r["headBranch"], r["event"], r["conclusion"]) == (tag, "push", "success")]
    need(good, f"No finished run of {WORKFLOW} for {tag} at {commit}")
    return good[0]


def contents(apk):
    """What is in a package apart from its signature."""
    with zipfile.ZipFile(apk) as archive:
        return {i.filename: (i.CRC, i.file_size) for i in archive.infolist()
                if not re.fullmatch(r"META-INF/(MANIFEST\.MF|[^/]+\.(SF|RSA|DSA|EC))", i.filename)}


def sign(unsigned, signed):
    env = {**os.environ, "TESSERA_ANDROID_PUBLIC_RELEASE": "1"}
    run("sh", ROOT / "scripts" / "android-sign.sh", "--file", unsigned, signed, env=env)
    need(contents(unsigned) == contents(signed), "The signed Android app holds other files than the one GitHub built")


def get(tag, commit, folder):
    need(re.fullmatch(r"[0-9a-f]{40}", commit), "--commit takes the full commit, 40 characters")
    folder = Path(folder)
    need(not folder.exists() or not any(folder.iterdir()), f"{folder} isn't empty")
    repo = repository()
    draft(repo, tag)
    dist, unsigned = folder / "dist", folder / "unsigned"
    dist.mkdir(parents=True)
    run("gh", "release", "download", tag, "--repo", repo, "--dir", dist)
    run("gh", "run", "download", build_run(repo, tag, commit), "--repo", repo, "--name", UNSIGNED, "--dir", unsigned)
    # An app of an earlier `put` is no build of GitHub's: it is made again below.
    (dist / APP).unlink(missing_ok=True)
    (dist / SUMS).unlink(missing_ok=True)
    apks = list(unsigned.iterdir())
    need(len(apks) == 1, f"{UNSIGNED} must hold exactly one file")
    for file in [*sorted(dist.iterdir()), *apks]:
        prove(repo, tag, commit, file)
        print(f"proven  {file.name}")
    sign(apks[0], dist / APP)
    print(f"signed  {APP}")
    found = sums(dist)
    (dist / SUMS).write_text("".join(f"{digest}  {name}\n" for name, digest in found.items()))
    print(run(sys.executable, ROOT / "scripts" / "check-release.py", dist,
              env={**os.environ, "TESSERA_RELEASE_ANDROID": "true"}).strip())
    (folder / PROOF).write_text(json.dumps({"tag": tag, "commit": commit, "files": found}, indent=2) + "\n")
    print(f"{dist} is what people will get. Test it, then: put, publish, release-feed.py.")


def proven(folder, tag):
    """The folder as `get` left it, or nothing goes further."""
    folder = Path(folder)
    proof = json.loads((folder / PROOF).read_text())
    need(proof["tag"] == tag, f"{folder} holds {proof['tag']}")
    need(sums(folder / "dist") == proof["files"], f"Something in {folder / 'dist'} changed since it was proven")
    return folder / "dist"


def put(tag, folder):
    dist, repo = proven(folder, tag), repository()
    draft(repo, tag)
    run("gh", "release", "upload", tag, dist / APP, dist / SUMS, "--repo", repo, "--clobber")
    print(f"{APP} and {SUMS} are on the draft.")


def publish(tag, folder):
    dist, repo = proven(folder, tag), repository()
    draft(repo, tag)
    there = Path(tempfile.mkdtemp(prefix="tessera-release-"))
    try:
        run("gh", "release", "download", tag, "--repo", repo, "--dir", there)
        mine, theirs = sums(dist), sums(there)
        need((there / SUMS).is_file() and sha256(there / SUMS) == sha256(dist / SUMS) and mine == theirs,
             "The draft holds other files than the ones you proved: " + ", ".join(
                 sorted({n for n in mine.keys() | theirs.keys() if mine.get(n) != theirs.get(n)}) or [SUMS]))
    finally:
        shutil.rmtree(there, ignore_errors=True)
    run("gh", "release", "edit", tag, "--repo", repo, "--draft=false")
    print(f"{tag} is public. Tell every Tessera: release-feed.py make {dist} …")


def main():
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    todo = parser.add_subparsers(dest="todo", required=True)
    one = todo.add_parser("get")
    one.add_argument("tag")
    one.add_argument("--commit", required=True)
    one.add_argument("--to", required=True)
    for name in ("put", "publish"):
        one = todo.add_parser(name)
        one.add_argument("tag")
        one.add_argument("--from", dest="folder", required=True)
    args = parser.parse_args()
    need(re.fullmatch(r"v\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?", args.tag), f"Not a version tag: {args.tag}")
    if args.todo == "get":
        get(args.tag, args.commit, args.to)
    else:
        (put if args.todo == "put" else publish)(args.tag, args.folder)


if __name__ == "__main__":
    try:
        main()
    except (Wrong, OSError, KeyError, ValueError, zipfile.BadZipFile) as error:
        print(f"release-finish: {error}", file=sys.stderr)
        sys.exit(1)
