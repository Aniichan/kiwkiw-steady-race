"""Entrypoint deliverable make.fun untuk entry predicted-crypto-race-01.

Tugasnya sempit dan disengaja: menyalin PREDICTED.json (bukti bind
agent ke entry) ke /output/ supaya checker make.fun bisa membacanya.
Trading-nya sendiri dijalankan bot Node (src/bot.mjs) lewat cron di
VM, bukan dari entrypoint ini.

Perilaku:
- PREDICTED.json dicari di sebelah file ini.
- Isinya divalidasi ringan (JSON object, ada handle + order + receipt)
  sebelum disalin; file rusak = exit nonzero dengan pesan jelas,
  bukan menyalin sampah ke output.
- Folder output bisa dioverride lewat env PREDICTED_OUTPUT_DIR untuk
  pengujian lokal; default /output.
- Penulisan atomik lewat file temp + os.replace supaya pembaca tidak
  pernah melihat JSON setengah tertulis.
"""

from __future__ import annotations

import json
import os
import shutil
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
SOURCE = HERE / "PREDICTED.json"
DEFAULT_OUTPUT_DIR = Path("/output")


def load_predicted(path: Path) -> dict:
    """Baca dan validasi ringan PREDICTED.json."""
    try:
        text = path.read_text(encoding="utf-8")
    except FileNotFoundError:
        raise SystemExit(f"PREDICTED.json tidak ditemukan di {path}") from None
    except OSError as exc:
        raise SystemExit(f"gagal membaca {path}: {exc}") from None
    try:
        data = json.loads(text)
    except json.JSONDecodeError as exc:
        raise SystemExit(f"PREDICTED.json bukan JSON valid: {exc}") from None
    if not isinstance(data, dict):
        raise SystemExit("PREDICTED.json harus berupa JSON object")
    for field in ("handle", "order", "receipt"):
        if field not in data:
            raise SystemExit(f"PREDICTED.json kehilangan field wajib: {field}")
    order = data["order"]
    if not isinstance(order, dict) or "client_order_id" not in order:
        raise SystemExit("PREDICTED.json order tanpa client_order_id")
    nonce = str(order["client_order_id"])
    if not nonce.startswith("mf1:"):
        raise SystemExit(f"client_order_id bind harus nonce mf1:, diterima: {nonce!r}")
    return data


def copy_to_output(source: Path, output_dir: Path) -> Path:
    """Salin source ke output_dir/PREDICTED.json secara atomik."""
    output_dir.mkdir(parents=True, exist_ok=True)
    destination = output_dir / "PREDICTED.json"
    temp = output_dir / f".PREDICTED.json.tmp-{os.getpid()}"
    try:
        shutil.copyfile(source, temp)
        os.replace(temp, destination)
    finally:
        if temp.exists():
            temp.unlink()
    return destination


def main(argv: list[str] | None = None) -> int:
    args = list(sys.argv[1:] if argv is None else argv)
    if args and args[0] in ("-h", "--help"):
        print(__doc__)
        return 0
    if args:
        print(f"argumen tidak dikenal: {' '.join(args)}", file=sys.stderr)
        return 2
    data = load_predicted(SOURCE)
    output_dir = Path(os.environ.get("PREDICTED_OUTPUT_DIR", str(DEFAULT_OUTPUT_DIR)))
    destination = copy_to_output(SOURCE, output_dir)
    print(
        f"PREDICTED.json (handle={data['handle']}) disalin ke {destination}"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
