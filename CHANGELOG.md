# Changelog

## 1.0.1 — 2026-12-25

First public release under the name **dsh-free-tts**.

- Local Qwen3-TTS GGUF Plus sidecar with dynamic voice list and selected-voice sync from DSH.
- Manual, read-all and continuous auto-reading with immediate blue pause/resume state.
- Right-click menu: confirmed model power switch with VRAM unload/reload, bracket include/skip, prose scope, continuous toggle.
- Pitch-preserving WSOLA speed control 0.5x–2.0x in 0.1 steps, live reflow of buffered audio.
- Custom voice creation from 5–15 s audio/video through FFmpeg; loopback-only API.
- Composer-docked display-only reading status; switching conversations stops or pauses old playback safely.
- Sidecar watches Host and DSH owner processes and releases VRAM on full exit.
- Portable public packaging: machine paths moved to environment variables or ignored local config; private voice data excluded.
- Bundled all six built-in voice references (Gemini, DeepSeek, Claude, GPT, Grok, Qwen).
- On-demand post-install download: `setup.bat` / `sidecar/bootstrap.py` downloads the ~2.4 GB model from pinned Hugging Face revision with size validation, HTTP Range resume, retry and hf-mirror/Emerald fallback; bundles small MIT runtime source and downloads llama.cpp/CUDA/FFmpeg via the runtime installer. No large model files are present in the tarball.
