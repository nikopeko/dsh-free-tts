# dsh-free-tts

**Local, free read-aloud for [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness).**  
`dsh-free-tts` replaces cloud TTS with a loopback-only Qwen3-TTS GGUF Plus sidecar. Text stays on your machine; there is no per-character billing and no cloud TTS request.

> Version **1.0.1**. Tested with DSH Desktop `0.3.0-rc.2` on Windows + NVIDIA CUDA.

## Features

- **Local synthesis** — `127.0.0.1:8898`, raw 24 kHz mono s16le PCM. Only loopback is allowed.
- **Two reading scopes** — read only the final prose block, or every narration/final prose block in the turn.
- **Continuous reading** — new assistant prose starts playing as it appears; speaker buttons stay blue while the mode is on.
- **Pause / resume / stop** — click the speaker to pause or resume immediately; click twice quickly to stop. Switching conversations stops the previous reading; continuous mode resumes on the next manual click with the new conversation's latest prose.
- **Right-click menu on any speaker**
  - Model power switch at the top, with confirmation dialogs for both disabling and enabling. Disabling unloads the model and releases VRAM while keeping the sidecar online.
  - Reading mode: read parenthetical/bracketed text or skip it. Supports nested `()`, `（）`, `[]`, `［］`, `【】`, `{}`, `｛｝`; persisted by the sidecar.
  - Read all prose / only final prose.
  - Continuous reading mode.
  - **Speed 0.5×–2.0× in 0.1 steps**, persisted locally. Playback uses WSOLA time-scaling, so **pitch and formants stay intact**; changing speed reflows the already buffered audio from the current position.
- **Custom voices** — next to the official voice selector, upload 5–15 s clean single-speaker audio or video. FFmpeg extracts/converts the audio; the local engine builds a reusable voice profile. Common audio and video containers are supported (WAV/MP3/M4A/AAC/FLAC/OGG/Opus; MP4/MOV/MKV/WEBM/AVI with audio). This is local voice cloning / speaker conditioning, not weight fine-tuning.
- **Selected voice follows DSH** — the Host provider observes `ctx.textToSpeech` and syncs DSH's selected voice to the sidecar; manual, read-all and continuous paths all use that voice.
- **Status inside the composer** — the reading/paused chip is display-only inside the input composer and never covers message text or catches clicks.
- **Cleanup on exit** — the sidecar watches both the Host process and the DSH desktop owner process and releases GPU memory when DSH fully exits.

## Download the model on demand

The plugin tarball is code-only: it does **not** include the multi-GB model weights, compiled llama.cpp CUDA runtime, FFmpeg or private voice recordings. After installing/enabling the plugin, run the included one-click downloader from the package/repository folder:

```powershell
setup.bat
# or: py -3.14 sidecar\bootstrap.py
```

It asks nothing destructive and can be interrupted safely:

- Downloads the ready-to-run 1.7B Base GGUF/ONNX export from Hugging Face (`Solidaxel/Qwen3-TTS-GGUF`, pinned revision) into `%LOCALAPPDATA%\dsh-free-tts\model-base`. Total model files are about 2.4 GB including embeddings.
- Uses `huggingface.co` first, then `hf-mirror.com`, then `Emerald7664/Qwen3-TTS-ONNX` as mirrors. Every file has a pinned byte size, is resumable by HTTP Range, verified for completeness and reused on re-run.
- Calls the bundled MIT runtime installer to create `.venv`, download the pinned llama.cpp runtime/CUDA DLLs and FFmpeg, and install Python dependencies.
- Writes an ignored `dsh-free-tts.local.json` under the DSH Desktop harness home pointing the provider at the downloaded model/runtime. Restart DSH after setup completes.

Use `py -3.14 sidecar\bootstrap.py --model-only` to download weights only. The default built-in `gemini` slot uses the bundled synthetic reference sample; replace it with your own recording or create additional voices through the UI. The downloader needs Python **3.14** on Windows x64 (the engine's requirement), a working network connection and enough disk space (allow at least 8 GB).

## Requirements

This repository ships the DSH Host provider, browser client, Python sidecar, a small vendored MIT inference source snapshot and the on-demand installer. It does **not** commit model weights, compiled llama.cpp runtime, FFmpeg binaries, private voice profiles or third-party reference recordings.

You need:

1. DSH Desktop with the official **Read aloud** bundle (`@deepseek-ai/dsh-read-aloud-bundle`) available.
2. A separately prepared `qwen3-tts-gguf-plus-eval` project containing:
   - the exported GGUF/ONNX model directory (`model-base`: Talker/Predictor GGUF + Encoder/Decoder ONNX);
   - a Python environment with the project's inference dependencies (llama.cpp CUDA, ONNX Runtime CUDA, NumPy, etc.).
3. A 5–15 s clean mono/stereo reference recording you have the right to use, for the built-in `gemini` voice slot (or your own reference audio).
4. FFmpeg only if you want to upload custom audio/video voices.

## Install

From a GitHub Release, install the attached package tarball through DSH's **Plugins → Add plugin** flow, or use the DSH CLI your build provides with the local `.tgz`. For development:

```powershell
dsh plugin --profile <profile> add <path-to-dsh-free-tts-1.0.1.tgz>
```

Enabling `dsh-free-tts` inserts the local Host provider and disables the shipped cloud `text-to-speech-deepseek` row. Keep the official Read aloud UI/controller bundle enabled.

## Configure

No machine-specific paths or private voice files are committed. Provide paths with environment variables:

| Variable | Purpose |
|---|---|
| `DSH_FREE_TTS_PROJECT_DIR` | Path to your `qwen3-tts-gguf-plus-eval` project |
| `DSH_FREE_TTS_PYTHON` | Python executable of its inference environment |
| `DSH_FREE_TTS_REF_AUDIO` | Reference WAV/JSON for the built-in `gemini` voice |
| `DSH_FREE_TTS_MODEL_DIR` | Model directory, relative to project dir (default `model-base`) |
| `DSH_FREE_TTS_REF_TEXT` | Optional exact transcript; empty uses zero-shot speaker embedding |
| `DSH_FREE_TTS_VOICES_DIR` | Directory for custom voice profiles and the saved reading mode |
| `DSH_FREE_TTS_FFMPEG` | FFmpeg executable for custom voice uploads |
| `DSH_FREE_TTS_LOG_FILE` | Optional sidecar log file |
| `DSH_FREE_TTS_LOCAL_CONFIG` | Optional JSON file containing any of the above provider config keys |

Alternatively place a `dsh-free-tts.local.json` next to the installed package or in the Host working directory with keys such as `projectDir`, `pythonPath`, `refAudio`, `voicesDir`, `ffmpeg`, `logFile`. That file is ignored by this repository. If required paths are missing, the provider reports the missing key in its availability message instead of starting a broken engine.

Startup is automatic (~6 s model load + warm-up on the tested machine). Right-click a speaker → top switch lets you unload/reload the model at any time.

## Local-only data

Your recordings, generated custom voice profiles, logs and `dsh-free-tts.local.json` stay on your machine and are excluded from Git and npm packages. Only you are responsible for having permission to clone and publish any voice.

## Architecture

- `index.js` — Host Provider registered into `ctx.textToSpeech` (`deepseek-tts`). Spawns/monitors the sidecar, syncs the selected voice, updates the dynamic voice list, and owns lifecycle cleanup.
- `sidecar/tts_sidecar.py` — loopback HTTP API: `/health`, `/voices`, `/reading-mode`, `/preferred-voice`, `/engine`, `/synthesize`. Loads the GGUF Plus engine, applies bracket filtering, manages voice profiles, unloads/reloads the engine and emits PCM.
- `client.js` — plain browser module loaded by DSH's client loader. Adds the custom reader (manual, read-all and continuous), pause/resume, WSOLA speed reflow, right-click menu, voice manager UI, confirm dialogs and composer status chip.
- `cordis.patch.yml` — portable bundle patch. Paths are resolved at runtime from env/local config, never hardcoded here.

## Known limitations

- Windows + NVIDIA CUDA is the tested platform; other GPUs/OSes depend on the separately installed GGUF Plus engine.
- Custom voice creation needs FFmpeg and 5–15 s of clean speech; very short clips are rejected and longer uploads use the first 15 s.
- Continuous mode only reads assistant prose that has appeared; it does not read tool logs, code blocks or private reasoning.
- The first sentence waits for the full sentence to be synthesized before WSOLA stretching; later sentences are queued and played back-to-back.
- The settings/voice selector page is owned by DSH's official Read aloud bundle; its labels come from the official UI.

## License

[MIT](LICENSE). This project is not affiliated with DeepSeek AI; DeepSeek Harness and Qwen are names of their respective projects.
