#!/usr/bin/env python3
"""Generate the UI's protocol types without ts-rs trailing whitespace."""

import os
from pathlib import Path
import re
import subprocess
import tempfile

ROOT = Path(__file__).resolve().parent.parent


def normalize(data):
    return re.sub(rb"[ \t]+(?=\r?$)", b"", data, flags=re.MULTILINE)


def export(output):
    # Export tests run in parallel. Normalize only after all writers finish,
    # and leave the destination untouched if cargo fails.
    with tempfile.TemporaryDirectory(prefix="tessera-bindings-") as staging:
        env = {**os.environ, "TS_RS_EXPORT_DIR": staging}
        subprocess.run(
            ["cargo", "test", "--locked", "-p", "tessera-proto", "--features", "ts"],
            cwd=ROOT,
            env=env,
            check=True,
        )
        files = sorted(Path(staging).rglob("*.ts"))
        if not files:
            raise RuntimeError("ts-rs produced no bindings")
        for source in files:
            target = output / source.relative_to(staging)
            data = normalize(source.read_bytes())
            if not target.exists() or target.read_bytes() != data:
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_bytes(data)
        print(f"Exported {len(files)} whitespace-clean bindings to {output}")


if __name__ == "__main__":
    export(Path(os.environ.get("TS_RS_EXPORT_DIR", ROOT / "apps/tessera/ui/src/proto")))
