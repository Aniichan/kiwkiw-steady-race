#!/usr/bin/env python3
"""Entrypoint deliverable predicted-crypto-race-01 (Python 3.13, stdlib saja).

Grader sandbox (no network, no secrets) menjalankan file ini; tugasnya hanya
menyalin PREDICTED.json di root repo ke /output/PREDICTED.json.
Argumen opsional pertama = folder output lain (buat tes lokal).
Bot trading-nya sendiri jalan di VM operator (src/bot.mjs), bukan di grader.
"""

import shutil
import sys
from pathlib import Path


def main() -> int:
    here = Path(__file__).resolve().parent
    source = here / "PREDICTED.json"
    if not source.is_file():
        print(f"PREDICTED.json tidak ditemukan di {here}", file=sys.stderr)
        return 1
    output_dir = Path(sys.argv[1]) if len(sys.argv) > 1 else Path("/output")
    output_dir.mkdir(parents=True, exist_ok=True)
    destination = output_dir / "PREDICTED.json"
    shutil.copyfile(source, destination)
    print(f"PREDICTED.json disalin ke {destination}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
