#!/usr/bin/env python3
"""Tell every Tessera that a new version is out: releases/latest.json and its signature.

Tessera looks at these two files on the repository's main branch, proves the signature with the
key built into it (crates/release/keys.txt) and installs only what they list. So this is the last
step of a release: pushed when the published files have been tested, never before.

  release-feed.py new-key PRIVATE_FILE         make a signing key; prints the line for keys.txt
  release-feed.py make FILES_FOLDER --version 0.3.0 --notes NOTES.txt [--date 2026-12-24]
                                               [--out releases/latest.json]
                                               (the folder release-finish.py proved; --unproven: any, for tests)
  release-feed.py sign [FILE]                  writes FILE.sig (key: TESSERA_RELEASE_KEY or
                                               TESSERA_RELEASE_KEY_FILE)
  release-feed.py check [FILE] [--folder FILES_FOLDER] [--keys crates/release/keys.txt]
  release-feed.py keys                         the keys this source knows; fails when there is none

Needs openssl 3. The private key never leaves the maintainer's computer: it isn't a secret of the
repository, so that somebody who gets into the repository still can't update anyone's Tessera.
See docs/RELEASING.md.
"""
import argparse
import base64
import datetime
import hashlib
import json
import os
from pathlib import Path
import re
import stat
import subprocess
import sys
import tempfile

ROOT = Path(__file__).resolve().parent.parent
FEED = ROOT / "releases" / "latest.json"
KEYS = ROOT / "crates" / "release" / "keys.txt"
# What is signed is this line and then the file (CONTEXT in crates/release/src/lib.rs).
CONTEXT = b"tessera release\n"
SCHEMA = 1
MAX_NOTES = 12
MAX_NOTE = 160
# Which published file is whose build (cli_platform, desktop_platform, android_platform there).
BUILDS = {
    "tessera-linux-x86_64.tar.gz": "linux-x86_64-cli",
    "tessera-linux-aarch64.tar.gz": "linux-aarch64-cli",
    "tessera-macos-x86_64.tar.gz": "macos-x86_64-cli",
    "tessera-macos-aarch64.tar.gz": "macos-aarch64-cli",
    "tessera-windows-x86_64.zip": "windows-x86_64-cli",
    "tessera-desktop-linux-x86_64.tar.gz": "linux-x86_64-desktop",
    "tessera-desktop-windows-x86_64-setup.exe": "windows-x86_64-desktop",
    "tessera-android-arm64.apk": "android-arm64",
}
# An Ed25519 public key as openssl reads it is these bytes and the key itself.
PUBLIC_PREFIX = bytes.fromhex("302a300506032b6570032100")


class Wrong(Exception):
    pass


def need(ok, why):
    if not ok:
        raise Wrong(why)


def openssl(*args, fds=(), feed=None):
    done = subprocess.run(["openssl", *args], input=feed, capture_output=True, pass_fds=fds, check=False)
    need(done.returncode == 0, f"openssl {args[0]} failed: {done.stderr.decode(errors='replace').strip()}")
    return done.stdout


def public_line(private_der):
    der = openssl("pkey", "-inform", "DER", "-pubout", "-outform", "DER", feed=private_der)
    need(der.startswith(PUBLIC_PREFIX) and len(der) == 44, "That isn't an Ed25519 key")
    return base64.b64encode(der[len(PUBLIC_PREFIX):]).decode()


def private_key():
    """The private key from the environment or its file: a PEM, or only the line inside it."""
    text = os.environ.get("TESSERA_RELEASE_KEY", "")
    if not text:
        file = os.environ.get("TESSERA_RELEASE_KEY_FILE")
        need(file, "Set TESSERA_RELEASE_KEY or TESSERA_RELEASE_KEY_FILE")
        path = Path(file).expanduser()
        mode = stat.S_IMODE(path.stat().st_mode)
        need(mode & 0o077 == 0, f"{path} can be read by others (mode {mode:o}): chmod 600 it")
        text = path.read_text()
    body = "".join(line for line in text.split("\n") if not line.startswith("-----"))
    try:
        return base64.b64decode("".join(body.split()), validate=True)
    except ValueError:
        raise Wrong("The key isn't readable") from None


def new_key(file):
    path = Path(file).expanduser()
    need(not path.exists(), f"{path} exists; a key is never overwritten")
    pem = openssl("genpkey", "-algorithm", "ed25519")
    path.parent.mkdir(parents=True, exist_ok=True)
    with os.fdopen(os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "wb") as out:
        out.write(pem)
    os.environ.pop("TESSERA_RELEASE_KEY", None)
    os.environ["TESSERA_RELEASE_KEY_FILE"] = str(path)
    print(public_line(private_key()))


def sha256(file):
    hasher = hashlib.sha256()
    with file.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1 << 20), b""):
            hasher.update(chunk)
    return hasher.hexdigest()


def read_notes(file):
    lines = [re.sub(r"^[-*]\s+", "", line.strip()) for line in Path(file).read_text().splitlines()]
    notes = [line for line in lines if line and not line.startswith("#")]
    need(0 < len(notes) <= MAX_NOTES, f"{file}: one to {MAX_NOTES} lines of what is new, a sentence each")
    for note in notes:
        need(len(note) <= MAX_NOTE, f"Longer than {MAX_NOTE} characters: {note}")
    return notes


def android_certificate(apk):
    out = subprocess.run(["apksigner", "verify", "--print-certs", str(apk)], capture_output=True, check=False)
    need(out.returncode == 0, f"apksigner refuses {apk.name}")
    found = set(re.findall(r"certificate SHA-256 digest: ([0-9a-f]{64})", out.stdout.decode()))
    need(len(found) == 1, f"{apk.name} must be signed with exactly one certificate")
    return found.pop()


def proven_here(folder, version):
    """Only files whose origin was proven are signed: release-finish.py wrote down what it saw, beside the folder."""
    file = Path(folder).resolve().parent / "proven.json"
    need(file.is_file(), f"{folder} wasn't proven: release-finish.py get (or --unproven, for a test)")
    proof = json.loads(file.read_text())
    need(proof["tag"] == f"v{version}", f"{file} is of {proof['tag']}")
    now = {f.name: sha256(f) for f in sorted(Path(folder).iterdir()) if f.name != "SHA256SUMS"}
    need(now == proof["files"], f"Something in {folder} changed since it was proven")


def make(folder, version, notes, date, certificate=None):
    need(re.fullmatch(r"\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?", version), f"Not a version: {version}")
    datetime.date.fromisoformat(date)
    folder = Path(folder)
    files = {}
    for name, platform in BUILDS.items():
        file = folder / name
        if file.is_file():
            files[platform] = {"name": name, "size": file.stat().st_size, "sha256": sha256(file)}
    need(files, f"No builds in {folder}")
    feed = {"schema": SCHEMA, "version": version, "date": date, "notes": notes, "files": files}
    if "android-arm64" in files:
        feed["android_certificate"] = certificate or android_certificate(folder / "tessera-android-arm64.apk")
    return json.dumps(feed, indent=2, ensure_ascii=False) + "\n"


def sign(data):
    """The signature of `data`, base64. The key goes to openssl through a pipe, never a file."""
    key = private_key()
    pem = b"-----BEGIN PRIVATE KEY-----\n" + base64.encodebytes(key) + b"-----END PRIVATE KEY-----\n"
    with tempfile.NamedTemporaryFile() as message:
        message.write(CONTEXT + data)
        message.flush()
        out, into = os.pipe()
        try:
            os.write(into, pem)
            os.close(into)
            sig = openssl("pkeyutl", "-sign", "-rawin", "-inkey", f"/dev/fd/{out}", "-in", message.name, fds=(out,))
        finally:
            os.close(out)
    need(len(sig) == 64, "Not an Ed25519 signature")
    return base64.b64encode(sig).decode()


def proven(data, signature, keys):
    for line in keys:
        with tempfile.TemporaryDirectory() as tmp:
            tmp = Path(tmp)
            (tmp / "key").write_bytes(PUBLIC_PREFIX + base64.b64decode(line))
            (tmp / "sig").write_bytes(base64.b64decode(signature))
            (tmp / "data").write_bytes(CONTEXT + data)
            done = subprocess.run(
                ["openssl", "pkeyutl", "-verify", "-rawin", "-pubin", "-keyform", "DER", "-inkey", tmp / "key",
                 "-sigfile", tmp / "sig", "-in", tmp / "data"], capture_output=True, check=False)
        if done.returncode == 0:
            return True
    return False


def known_keys(file):
    lines = [line.strip() for line in Path(file).read_text().splitlines()]
    keys = [line for line in lines if line and not line.startswith("#")]
    need(keys, f"No key in {file}: no Tessera built from this source could install a later release")
    for key in keys:
        need(len(base64.b64decode(key, validate=True)) == 32, f"Not a public Ed25519 key: {key}")
    return keys


def check(file, folder, keys):
    data = Path(file).read_bytes()
    feed = json.loads(data)
    need(feed["schema"] == SCHEMA, "An unknown kind of file")
    need(proven(data, Path(f"{file}.sig").read_text().strip(), known_keys(keys)),
         "The signature doesn't fit the file and the keys")
    if folder:
        for platform, build in feed["files"].items():
            path = Path(folder) / build["name"]
            need(path.is_file(), f"{platform}: {build['name']} isn't in {folder}")
            need(path.stat().st_size == build["size"] and sha256(path) == build["sha256"],
                 f"{platform}: {build['name']} is another build than the one listed")
    print(f"Tessera {feed['version']} for {', '.join(sorted(feed['files']))}: signed and complete.")


def main():
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    todo = parser.add_subparsers(dest="todo", required=True)
    one = todo.add_parser("new-key")
    one.add_argument("file")
    one = todo.add_parser("make")
    one.add_argument("folder")
    one.add_argument("--version", required=True)
    one.add_argument("--notes", required=True)
    one.add_argument("--date", default=datetime.date.today().isoformat())
    one.add_argument("--out", default=FEED)
    one.add_argument("--unproven", action="store_true")
    one = todo.add_parser("sign")
    one.add_argument("file", nargs="?", default=FEED)
    todo.add_parser("keys").add_argument("--keys", default=KEYS)
    one = todo.add_parser("check")
    one.add_argument("file", nargs="?", default=FEED)
    one.add_argument("--folder")
    one.add_argument("--keys", default=KEYS)
    args = parser.parse_args()
    if args.todo == "new-key":
        new_key(args.file)
    elif args.todo == "make":
        if not args.unproven:
            proven_here(args.folder, args.version)
        text = make(args.folder, args.version, read_notes(args.notes), args.date)
        Path(args.out).parent.mkdir(parents=True, exist_ok=True)
        Path(args.out).write_text(text)
        print(text, end="")
    elif args.todo == "sign":
        file = Path(args.file)
        Path(f"{file}.sig").write_text(sign(file.read_bytes()) + "\n")
        print(f"{file}.sig written")
    elif args.todo == "keys":
        print("\n".join(known_keys(args.keys)))
    else:
        check(args.file, args.folder, args.keys)


if __name__ == "__main__":
    try:
        main()
    except (Wrong, OSError, KeyError, ValueError) as error:
        print(f"release-feed: {error}", file=sys.stderr)
        sys.exit(1)
