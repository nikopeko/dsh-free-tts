#!/usr/bin/env python3
"""dsh-free-tts on-demand installer.

Plugin packages never contain the multi-GB model or compiled runtime libraries.
Run this after installing/enabling the plugin to download what you choose into a
writable data directory, with resume, retry and mirror fallback.

Usage:
  py -3.14 sidecar/bootstrap.py              # model + Python env + llama runtime + FFmpeg
  py -3.14 sidecar/bootstrap.py --model-only # only missing model files
"""
from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import time
import urllib.error
import urllib.request

HERE = Path(__file__).resolve().parent
RUNTIME = HERE.parent / "runtime"
CHUNK = 4 * 1024 * 1024


def human(n: float) -> str:
    return f"{n / 1048576:.1f} MB"


def download_one(url: str, dest: Path, size: int | None, label: str, retries: int = 3) -> None:
    dest.parent.mkdir(parents=True, exist_ok=True)
    for attempt in range(1, retries + 1):
        have = dest.stat().st_size if dest.exists() else 0
        if size and have == size:
            print(f"  [OK] {label} ({human(size)})")
            return
        if size and have > size:
            dest.unlink()
            have = 0
        headers = {"User-Agent": "dsh-free-tts-bootstrap/1.0.1"}
        if have:
            headers["Range"] = f"bytes={have}-"
        try:
            req = urllib.request.Request(url, headers=headers)
            with urllib.request.urlopen(req, timeout=45) as resp:
                status = getattr(resp, "status", 200)
                if have and status != 206:
                    have = 0
                mode = "ab" if have else "wb"
                total = size or (have + int(resp.headers.get("Content-Length") or 0) if resp.headers.get("Content-Length") else 0)
                last = time.monotonic()
                with open(dest, mode) as fh:
                    while True:
                        chunk = resp.read(CHUNK)
                        if not chunk:
                            break
                        fh.write(chunk)
                        have += len(chunk)
                        now = time.monotonic()
                        if now - last >= 0.8:
                            pct = f" {have * 100 / total:5.1f}%" if total else ""
                            print(f"  {label}: {human(have)}{pct}", flush=True)
                            last = now
            got = dest.stat().st_size
            if size and got != size:
                raise IOError(f"incomplete file {got}/{size} bytes")
            print(f"  [OK] {label} ({human(got)})")
            return
        except Exception as exc:  # noqa: BLE001
            print(f"  [retry {attempt}/{retries}] {label}: {exc}", flush=True)
            if attempt == retries:
                raise RuntimeError(f"download failed: {label}: {exc}") from exc
            time.sleep(1.5 * attempt)


def fetch_model(model_dir: Path, mirrors: list[str], files: list[dict]) -> None:
    model_dir.mkdir(parents=True, exist_ok=True)
    for index, item in enumerate(files, 1):
        rel, size = item["path"], int(item["size"])
        dest = model_dir / rel
        if dest.exists() and dest.stat().st_size == size:
            continue
        print(f"[{index}/{len(files)}] {rel} ({human(size)})", flush=True)
        errors = []
        for base in mirrors:
            url = base + rel + "?download=true"
            try:
                download_one(url, dest, size, rel)
                errors.clear()
                break
            except Exception as exc:  # noqa: BLE001
                errors.append(str(exc))
                print(f"  mirror failed: {base}", flush=True)
        if errors:
            raise RuntimeError("; ".join(errors))


def write_local_config(model_dir: Path) -> None:
    runtime_python = RUNTIME / ".venv" / "Scripts" / "python.exe"
    runtime_ffmpeg = RUNTIME / "vendor" / "ffmpeg"
    ffmpeg_hits = list(runtime_ffmpeg.glob("*/bin/ffmpeg.exe")) + list(runtime_ffmpeg.glob("bin/ffmpeg.exe"))
    cfg = {
        "projectDir": str(RUNTIME),
        "modelDir": str(model_dir),
        "pythonPath": str(runtime_python),
        "voicesDir": str(RUNTIME / "voices"),
        "refAudio": str(HERE.parent / "assets" / "voices" / "gemini.wav"),
        "ffmpeg": str(ffmpeg_hits[0]) if ffmpeg_hits else "",
    }
    out = Path(os.environ.get("APPDATA", str(Path.home()))) / "dsh-desktop" / "harness" / "dsh-free-tts.local.json"
    try:
        out.parent.mkdir(parents=True, exist_ok=True)
        out.write_text(json.dumps(cfg, indent=2, ensure_ascii=False), encoding="utf-8")
        print(f"Local config written: {out}")
    except OSError as exc:
        print(f"Could not write {out}: {exc}\nSet DSH_FREE_TTS_PROJECT_DIR={RUNTIME} instead.")


def main() -> int:
    ap = argparse.ArgumentParser(description="Download dsh-free-tts model and runtime on demand")
    ap.add_argument("--model-only", action="store_true", help="download missing model files only")
    ap.add_argument("--data-dir", default=os.environ.get("DSH_FREE_TTS_HOME", str(Path(os.environ.get("LOCALAPPDATA", Path.home())) / "dsh-free-tts")))
    args = ap.parse_args()
    data = Path(args.data_dir)
    model_dir = data / "model-base"
    manifest = json.loads((HERE / "model-manifest.json").read_text(encoding="utf-8"))
    print("dsh-free-tts on-demand setup")
    print(f"Model source: {manifest['repo']} @ {manifest['revision'][:12]}")
    print(f"Model target: {model_dir}")
    total = sum(int(f["size"]) for f in manifest["files"])
    print(f"Download size: {human(total)} (resumable, mirrors: Hugging Face -> hf-mirror -> Emerald mirror)")
    fetch_model(model_dir, manifest["mirrors"], manifest["files"])
    if args.model_only:
        return 0
    # Runtime (venv, llama.cpp DLLs, FFmpeg) is installed by the vendored MIT installer.
    installer = RUNTIME / "install.py"
    if not installer.exists():
        print(f"Missing bundled runtime installer: {installer}", file=sys.stderr)
        return 2
    print("Installing Python environment, llama.cpp runtime and FFmpeg...", flush=True)
    rc = subprocess.call([sys.executable, str(installer), "--yes"], cwd=str(RUNTIME))
    if rc != 0:
        print("Runtime installer returned non-zero. Re-run bootstrap to resume.", file=sys.stderr)
        return rc
    write_local_config(model_dir)
    print("Done. Restart DSH if it was already running.")
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except KeyboardInterrupt:
        print("\nCancelled. Re-run to resume downloads.")
        raise SystemExit(130)
    except Exception as exc:  # noqa: BLE001
        print(f"ERROR: {exc}", file=sys.stderr)
        raise SystemExit(1)
