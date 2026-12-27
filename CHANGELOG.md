# Changelog

## 1.0.4 — 2026-12-27

Model-off-by-default release with a persistent model autostart switch.

- The local TTS model is now **off by default on startup**: the sidecar HTTP service still starts and stays online, but the GGUF/ONNX model is not loaded and does not occupy VRAM until you switch it on. Manual read-aloud, read-all and continuous modes no longer trigger loading on their own.
- New right-click **模型自启动 / Model autostart** switch placed above the **本地语音模型** power switch. When enabled, the model loads automatically every time DSH starts; when disabled, every DSH start defaults to model-off. It defaults to disabled and is persisted in `model-autostart.txt` inside the voices directory.
- Toggling autostart only changes the next startup and never changes the current model power/VRAM state.
- Sidecar gains `GET/POST /model-autostart` and the `--model-enabled` / `--no-model-enabled` startup overrides; the power switch keeps its existing confirm dialog and `/engine` behavior.
- Sidecar logs now report autostart preference and startup model state.

## 1.0.3 — 2026-12-27

- Fix repeated `DSH selected voice synced to sidecar: …` log spam when the loopback sidecar is shared with another DSH host that uses a different voice. Health polling no longer overwrites the host's last successfully applied voice; each host applies its DSH selection once and stops fighting over the shared preference.
- Deduplicate in-flight selected-voice writes, log only when the applied sidecar voice actually changes, and re-apply the DSH selection once when a replacement sidecar process is detected by PID.

## 1.0.2 — 2026-12-27

DSH 0.4.0-rc.1 compatibility release.

- Widen `engines.dsh` to `^0.3.0-rc.2 || ^0.4.0-rc.1`; DSH Desktop 0.3.0-rc.2 remains supported.
- Host: the 0.4.0-rc.1 speech synthesis registry keeps the same `register` / `follow` / `synthesize` provider contract and `SpeechSynthesisError` export.
- Client: the 0.4.0-rc.1 conversation and read-aloud surfaces still expose the DOM markers this plugin enhances (`data-read-aloud`, `data-chat-turn`, `data-chat-flow-kind`, `data-chat-group-part`, `data-composer-dock`).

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
