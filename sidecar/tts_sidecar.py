# -*- coding: utf-8 -*-
"""Qwen3-TTS GGUF local read-aloud sidecar (loopback HTTP, chunked raw PCM).

Endpoints (HTTP/1.1):
  GET    /health         -> JSON status
  GET    /voices         -> builtin voice (first) + custom voices, active voice
  POST   /voices?name=.. -> raw audio/video upload -> ffmpeg decode -> 24k mono
                            s16le reference WAV + metadata JSON in --voices-dir
  DELETE /voices/<id>    -> remove a custom voice (builtin is protected)
  GET    /reading-mode   -> {"ok": true, "mode": "include" | "skip"}
  POST   /reading-mode   -> {"mode": "include" | "skip"}; persisted atomically as
                            plain text <voices-dir>/reading-mode.txt (never a .json)
  GET    /model-autostart  -> {"ok": true, "enabled": bool}
  POST   /model-autostart  -> {"enabled": bool}; persisted to <voices-dir>/model-autostart.txt
  POST   /synthesize     -> {"text", "voice"?, "language"?}; body is raw s16le PCM,
                            24000 Hz mono, streamed with Transfer-Encoding: chunked.
                            In "skip" mode paired bracketed text is stripped first;
                            if nothing pronounceable remains, a valid empty chunked
                            200 (no audio frames, engine untouched) is returned.
  OPTIONS *              -> CORS/PNA preflight (204) for trusted origins

Only one engine operation (synthesis, voice switch, voice create/delete) runs
at a time. A waiting request blocks on a lock; if its client disconnects while
waiting it is dropped. During generation the decode call is wrapped: every
intermediate chunk is pushed to the request thread as soon as the ONNX decoder
returns it, and cancellation is honoured before the next decode call. All
characters in user text are treated as opaque data.
"""
from __future__ import annotations

import argparse
import datetime
import ipaddress
import json
import os
import queue
import re
import select
import shutil
import signal
import socket
import subprocess
import sys
import tempfile
import threading
import time
import traceback
import unicodedata
import wave
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, unquote, urlsplit

SAMPLE_RATE = 24000
ENGINE_NAME = "qwen3-tts-gguf-plus"
_BUNDLED_RUNTIME = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "runtime")
if os.path.isdir(_BUNDLED_RUNTIME) and _BUNDLED_RUNTIME not in sys.path:
    sys.path.insert(0, _BUNDLED_RUNTIME)
DEFAULT_PROJECT_DIR = os.environ.get("DSH_FREE_TTS_PROJECT_DIR", "")
DEFAULT_REF_AUDIO = os.environ.get("DSH_FREE_TTS_REF_AUDIO", "")
DEFAULT_VOICES_DIR = os.environ.get("DSH_FREE_TTS_VOICES_DIR", "")
MAX_BODY_BYTES = 1 << 20
WARMUP_TEXT = "你好，这是本地朗读的试听。"
MAX_VOICE_UPLOAD_BYTES = 150 * 1024 * 1024
VOICE_MIN_SEC = 3.0
VOICE_MAX_SEC = 15.0
VOICE_MAX_SAMPLES = SAMPLE_RATE * 15
VOICE_REF_TEXT_MAX = 500
VOICE_NAME_MAX = 24
VOICE_SOURCE_EXTS = {"bin"} | {"wav", "mp3", "m4a", "aac", "flac", "ogg", "opus", "mp4", "mov", "mkv", "webm", "avi", "m4v", "3gp", "mpeg", "mpg", "ts", "wma", "amr", "aiff", "aif"}  # advisory only; ffmpeg probes content
_WIN_RESERVED_NAMES = {"CON", "PRN", "AUX", "NUL"} | {f"COM{i}" for i in range(1, 10)} | {f"LPT{i}" for i in range(1, 10)}
MODEL_FILES = (
    "qwen3_tts_talker.q5_k.gguf",
    "qwen3_tts_predictor.q8_0.gguf",
    "qwen3_tts_decoder.fp16.onnx",
    "qwen3_tts_codec_encoder.fp16.onnx",
    "qwen3_tts_speaker_encoder.fp16.onnx",
    "tokenizer.json",
)
AUDIO_EXTS = {".wav", ".mp3", ".flac", ".m4a", ".opus"}
# Reading-mode ("读括号内文字" preference). Stored as plain text inside --voices-dir
# under a .txt name so the *.json voice scanner never mistakes it for a profile.
READING_MODES = ("include", "skip")
DEFAULT_READING_MODE = "include"
READING_MODE_FILE = "reading-mode.txt"
READING_MODE_BODY_MAX = 4096
MODEL_AUTOSTART_FILE = "model-autostart.txt"
DEFAULT_MODEL_AUTOSTART = False
# Paired brackets removed in "skip" mode: half/full-width round, square, lenticular
# and curly brackets, plus the tortoise-shell pair. Keys are openers.
BRACKET_PAIRS = {
    "(": ")", "（": "）",
    "[": "]", "［": "］",
    "【": "】",
    "{": "}", "｛": "｝",
    "〖": "〗",
}
_CLOSE_TO_OPEN = {close: opener for opener, close in BRACKET_PAIRS.items()}
_SPACE_RUN_RE = re.compile(r"[ \t]+")
_SPACE_AROUND_NEWLINE_RE = re.compile(r" *([\r\n]) *")
_READABLE_RE = re.compile(r"[^\W_]", re.UNICODE)


class StartupError(RuntimeError):
    """Fatal error before the HTTP listener becomes ready."""


class _ClientCancelled(BaseException):
    """Raised inside the wrapped decoder to abort generation.

    Derived from BaseException so TTSStream.clone (which catches Exception and
    returns None) lets it unwind straight back to the generation worker.
    """


# ---------------------------------------------------------------------------
# Logging
# ---------------------------------------------------------------------------

class SidecarLog:
    def __init__(self, path=None, debug=False):
        self._lock = threading.Lock()
        self._fh = None
        self.debug_enabled = debug
        if path:
            try:
                parent = os.path.dirname(os.path.abspath(path))
                if parent:
                    os.makedirs(parent, exist_ok=True)
                self._fh = open(path, "a", encoding="utf-8", buffering=1)
            except OSError as exc:
                self._fh = None
                try:
                    sys.stderr.write(f"sidecar: cannot open log file {path!r}: {exc}\n")
                    sys.stderr.flush()
                except Exception:
                    pass

    def _emit(self, level, msg):
        now = time.time()
        stamp = time.strftime("%Y-%m-%d %H:%M:%S", time.localtime(now))
        line = f"{stamp}.{int(now * 1000) % 1000:03d} [{level}] [pid {os.getpid()}] {msg}"
        with self._lock:
            try:
                sys.stderr.write(line + "\n")
                sys.stderr.flush()
            except Exception:
                pass
            if self._fh is not None:
                try:
                    self._fh.write(line + "\n")
                    self._fh.flush()
                except Exception:
                    pass

    def info(self, msg):
        self._emit("INFO", msg)

    def warning(self, msg):
        self._emit("WARN", msg)

    def error(self, msg):
        self._emit("ERROR", msg)

    def debug(self, msg):
        if self.debug_enabled:
            self._emit("DEBUG", msg)

    def close(self):
        with self._lock:
            if self._fh is not None:
                try:
                    self._fh.close()
                except Exception:
                    pass
                self._fh = None


def _preview(text, limit=20):
    return "".join(ch if ch.isprintable() else " " for ch in text[:limit])


# ---------------------------------------------------------------------------
# Reading mode: parenthetical filter (pure function) + persistence helpers
# ---------------------------------------------------------------------------

def _tidy_filtered_text(text):
    """Whitespace clean-up applied only after at least one bracket pair was removed.

    Half-width spaces/tabs collapse to one space; spaces hugging newlines and at
    both ends are dropped. Newlines and all other characters are kept verbatim.
    """
    text = _SPACE_RUN_RE.sub(" ", text)
    text = _SPACE_AROUND_NEWLINE_RE.sub(r"\1", text)
    return text.strip(" \t")


def strip_parenthetical(text):
    """Return *text* with paired, properly closed bracket groups (and their content) removed.

    Supported pairs: () （） [] ［］ 【】 {} ｛｝ 〖〗. Nesting and mixed nesting are
    resolved with a stack: a closing bracket pairs with the nearest unmatched
    opener of the same type, so "（外层（内层））" and "(外[内]外)" disappear entirely.
    Unclosed openers and orphan closers are kept verbatim, including everything
    that follows them; they never swallow later text. Text without any matched
    pair is returned unchanged. When something was removed, runs of half-width
    spaces/tabs are collapsed to one space and spaces at line edges / string
    edges are trimmed; newlines and non-bracket text are never deleted.

    Pure, stateless and safe to import on its own (no engine dependencies).
    """
    if not isinstance(text, str) or not text:
        return text if isinstance(text, str) else ""
    stack = []          # (opener_char, index) still waiting for their closer
    spans = []          # matched [start, end_exclusive) intervals
    for idx, ch in enumerate(text):
        if ch in BRACKET_PAIRS:
            stack.append((ch, idx))
            continue
        opener = _CLOSE_TO_OPEN.get(ch)
        if opener is None:
            continue
        pos = len(stack) - 1
        while pos >= 0 and stack[pos][0] != opener:
            pos -= 1
        if pos < 0:
            continue    # orphan closer: stays literal
        spans.append((stack[pos][1], idx + 1))
        del stack[pos:]  # the matched opener plus any unclosed openers nested inside it
    if not spans:
        return text
    spans.sort()
    merged = []
    for start, end in spans:
        if merged and start <= merged[-1][1]:
            if end > merged[-1][1]:
                merged[-1][1] = end
        else:
            merged.append([start, end])
    pieces = []
    cursor = 0
    for start, end in merged:
        if start > cursor:
            pieces.append(text[cursor:start])
        if end > cursor:
            cursor = end
    if cursor < len(text):
        pieces.append(text[cursor:])
    return _tidy_filtered_text("".join(pieces))


def _has_readable_text(text):
    """True when *text* contains at least one Unicode letter or digit (not '_')."""
    return bool(text) and _READABLE_RE.search(text) is not None


def _reading_mode_path(voices_dir):
    return os.path.join(voices_dir, READING_MODE_FILE)


def load_reading_mode(path, log=None):
    """Read the persisted mode; missing/unreadable/invalid content falls back to 'include'."""
    try:
        with open(path, "r", encoding="utf-8-sig") as fh:
            raw = fh.read(64)
    except FileNotFoundError:
        return DEFAULT_READING_MODE
    except (OSError, UnicodeDecodeError) as exc:
        if log is not None:
            log.warning(f"reading mode: cannot read {path!r} ({exc!r}); falling back to {DEFAULT_READING_MODE!r}")
        return DEFAULT_READING_MODE
    value = raw.strip().lower()
    if value in READING_MODES:
        return value
    if log is not None:
        log.warning(f"reading mode: invalid content in {path!r} ({_preview(raw.strip(), 20)!r}); falling back to {DEFAULT_READING_MODE!r}")
    return DEFAULT_READING_MODE


def save_reading_mode(path, mode):
    """Atomically persist *mode* as plain text ('include\\n' / 'skip\\n'); raises OSError on failure."""
    if mode not in READING_MODES:
        raise ValueError(f"invalid reading mode {mode!r}")
    directory = os.path.dirname(os.path.abspath(path)) or "."
    fd, tmp = tempfile.mkstemp(prefix=".reading-mode.", suffix=".tmp", dir=directory)
    try:
        try:
            fh = os.fdopen(fd, "w", encoding="utf-8", newline="\n")
        except BaseException:
            os.close(fd)
            raise
        with fh:
            fh.write(mode + "\n")
            fh.flush()
            os.fsync(fh.fileno())
        os.replace(tmp, path)
    except BaseException:
        try:
            os.remove(tmp)
        except OSError:
            pass
        raise


def _model_autostart_path(voices_dir):
    return os.path.join(voices_dir, MODEL_AUTOSTART_FILE)


def load_model_autostart(path, log=None):
    try:
        with open(path, "r", encoding="utf-8-sig") as fh:
            raw = fh.read(64)
    except FileNotFoundError:
        return DEFAULT_MODEL_AUTOSTART
    except (OSError, UnicodeDecodeError) as exc:
        if log is not None:
            log.warning(f"model autostart: cannot read {path!r} ({exc!r}); falling back to False")
        return DEFAULT_MODEL_AUTOSTART
    value = raw.strip().lower()
    if value in ("true", "false"):
        return value == "true"
    if log is not None:
        log.warning(f"model autostart: invalid content in {path!r}; falling back to False")
    return DEFAULT_MODEL_AUTOSTART


def save_model_autostart(path, enabled):
    if not isinstance(enabled, bool):
        raise ValueError(f"invalid model autostart value {enabled!r}")
    directory = os.path.dirname(os.path.abspath(path)) or "."
    fd, tmp = tempfile.mkstemp(prefix=".model-autostart.", suffix=".tmp", dir=directory)
    try:
        try:
            fh = os.fdopen(fd, "w", encoding="utf-8", newline="\n")
        except BaseException:
            os.close(fd)
            raise
        with fh:
            fh.write(("true" if enabled else "false") + "\n")
            fh.flush()
            os.fsync(fh.fileno())
        os.replace(tmp, path)
    except BaseException:
        try:
            os.remove(tmp)
        except OSError:
            pass
        raise


# ---------------------------------------------------------------------------
# Shared state
# ---------------------------------------------------------------------------

class SynthTask:
    __slots__ = (
        "id", "text", "language", "voice", "zero_shot", "queue", "t_start", "cancel",
        "sent_samples", "sent_bytes", "decoder_task_id", "discard",
        "first_audio_t", "length_mismatch",
    )

    def __init__(self, task_id, text, language, voice, zero_shot=True, discard=False):
        self.id = task_id
        self.text = text
        self.language = language
        self.voice = voice
        self.zero_shot = zero_shot
        self.queue = queue.Queue()
        self.t_start = time.monotonic()
        self.cancel = threading.Event()
        self.sent_samples = 0
        self.sent_bytes = 0
        self.decoder_task_id = None
        self.discard = discard
        self.first_audio_t = None
        self.length_mismatch = None


class SidecarState:
    def __init__(self, args, log):
        self.args = args
        self.log = log
        self.np = None
        self.TTSConfig = None
        self.language_map = {}
        self.engine = None
        self.stream = None
        self.model_dir = None
        self.ref_audio = None
        self.ready = False
        self.broken = False
        self.engine_enabled = bool(getattr(args, "model_enabled", True))
        self.engine_loading = False
        self.engine_error = None
        self.ready_at = None
        self.started_at = time.time()
        self.synth_lock = threading.Lock()
        self.stop_event = threading.Event()
        self.stop_reason = None
        self.active_task = None
        self._seq_lock = threading.Lock()
        self._seq = 0
        # Voice library. Writers (synthesize voice switch, create, delete) hold
        # synth_lock; lock-free readers (GET /health, GET /voices) read
        # voices_view, which is replaced atomically with (active_id, profiles).
        self.voices_dir = None
        self.ffmpeg_path = None
        self.voices = {}
        self.active_voice = (getattr(args, "voice_name", "") or "").strip()
        # DSH's currently selected voice, synced by the Host provider. Custom clients
        # that omit "voice" follow this preference instead of the last-used voice.
        self.preferred_voice = None
        self.voices_view = (self.active_voice, ())
        # Reading mode ("include" / "skip"). Independent lock: mode reads/writes
        # never wait on synth_lock, so they work while synthesis is generating.
        self.reading_mode_lock = threading.Lock()
        self.reading_mode = DEFAULT_READING_MODE
        self.reading_mode_path = None
        self.model_autostart = DEFAULT_MODEL_AUTOSTART
        self.model_autostart_path = None
        self.model_autostart_lock = threading.Lock()

    def new_task_id(self):
        with self._seq_lock:
            self._seq += 1
            return self._seq

    def request_shutdown(self, reason):
        if self.stop_reason is None:
            self.stop_reason = reason
        self.stop_event.set()
        task = self.active_task
        if task is not None:
            task.cancel.set()


# ---------------------------------------------------------------------------
# Decoder wrapper / generation worker
# ---------------------------------------------------------------------------

def _install_decoder_wrapper(state):
    np = state.np
    orig_decode = state.engine.decoder.decode

    def _wrapped_decode(*args, **kwargs):
        task = state.active_task
        if task is None or kwargs.get("stream") is not True:
            return orig_decode(*args, **kwargs)
        if task.cancel.is_set() or state.stop_event.is_set():
            task.cancel.set()
            raise _ClientCancelled()
        if task.decoder_task_id is None:
            tid = kwargs.get("task_id")
            if tid is not None:
                task.decoder_task_id = tid
        result = orig_decode(*args, **kwargs)
        audio = getattr(result, "audio", None)
        if audio is None:
            return result
        arr = np.asarray(audio, dtype=np.float32).reshape(-1)
        count = int(arr.size)
        if kwargs.get("is_final"):
            # Final call returns banked intermediate audio + the tail.
            start = min(task.sent_samples, count)
            if count < task.sent_samples:
                task.length_mismatch = (task.sent_samples, count)
            piece = arr[start:]
            task.sent_samples = count
        else:
            piece = arr
            task.sent_samples += count
        if piece.size:
            safe = np.nan_to_num(piece, nan=0.0, posinf=1.0, neginf=-1.0)
            pcm = (np.clip(safe, -1.0, 1.0) * 32767.0).astype("<i2").tobytes()
            task.sent_bytes += len(pcm)
            if not task.discard:
                task.queue.put(("audio", pcm))
        return result

    state.engine.decoder.decode = _wrapped_decode


def _make_cfg(state):
    a = state.args
    return state.TTSConfig(
        do_sample=True,
        temperature=a.temperature,
        top_p=a.top_p,
        top_k=a.top_k,
        min_p=0.0,
        repeat_penalty=1.05,
        seed=a.seed,
        sub_do_sample=True,
        sub_temperature=a.sub_temperature,
        sub_top_p=a.sub_top_p,
        sub_top_k=a.sub_top_k,
        sub_seed=a.sub_seed,
        max_steps=a.max_steps,
        streaming=True,
    )


def _generate(state, task, cfg):
    """Run one stream.clone on the persistent stream inside the worker thread."""
    log = state.log
    state.active_task = task
    try:
        result = state.stream.clone(
            text=task.text, language=task.language, zero_shot=task.zero_shot, config=cfg
        )
        if result is None:
            if task.cancel.is_set() or state.stop_event.is_set():
                task.queue.put(("cancelled", "cancelled"))
            else:
                log.error(
                    f"synth#{task.id} stream.clone returned None (engine failure; "
                    f"details in {os.path.join(state.args.project_dir, 'log', 'latest.log')})"
                )
                task.queue.put(("error", "synthesis failed inside the TTS engine"))
        elif task.sent_bytes == 0 or getattr(result, "audio", None) is None:
            log.error(f"synth#{task.id} stream.clone returned no audio")
            task.queue.put(("error", "synthesis produced no audio"))
        else:
            codes = getattr(result, "codes", None)
            frames = int(len(codes)) if codes is not None else 0
            max_steps = int(getattr(cfg, "max_steps", 0) or 0)
            truncated = bool(max_steps and frames >= max_steps)
            if truncated:
                log.warning(
                    f"synth#{task.id} reached max_steps={max_steps} (frames={frames}); "
                    "the utterance may have been cut off"
                )
            if task.length_mismatch is not None:
                log.warning(
                    f"synth#{task.id} final audio shorter than already-sent audio: "
                    f"sent_samples={task.length_mismatch[0]} final_total={task.length_mismatch[1]}"
                )
            task.queue.put(("done", {"frames": frames, "truncated": truncated}))
    except _ClientCancelled:
        log.info(f"synth#{task.id} generation aborted at decoder boundary")
        task.queue.put(("cancelled", "cancelled"))
    except Exception as exc:  # noqa: BLE001 - report any engine failure to the requester
        log.error(f"synth#{task.id} generation worker crashed: {exc!r}\n{traceback.format_exc()}")
        task.queue.put(("error", f"generation failed: {type(exc).__name__}"))
    finally:
        if task.decoder_task_id is not None:
            try:
                state.engine.decoder.stop(task.decoder_task_id)
            except Exception as exc:  # noqa: BLE001
                log.warning(f"synth#{task.id} decoder.stop({task.decoder_task_id}) failed: {exc!r}")
        if state.active_task is task:
            state.active_task = None


def _run_warmup(state):
    profile = state.voices.get(state.active_voice) or {}
    ref_text = profile.get("refText") if profile else state.args.ref_text
    builtin_zero_shot = not bool((ref_text or "").strip())
    task = SynthTask(0, WARMUP_TEXT, state.args.language, profile.get("id") or state.args.voice_name,
                     zero_shot=builtin_zero_shot, discard=False)
    _generate(state, task, _make_cfg(state))
    terminal = None
    audio_bytes = 0
    while True:
        try:
            kind, payload = task.queue.get_nowait()
        except queue.Empty:
            break
        if kind == "audio":
            audio_bytes += len(payload)
        else:
            terminal = (kind, payload)
    if terminal is None or terminal[0] != "done":
        raise StartupError(f"warmup synthesis failed: {terminal!r}")
    if audio_bytes <= 0:
        raise StartupError("warmup synthesis produced no audio")
    state.log.info(
        f"warmup ok: pcm_bytes={audio_bytes} audio={audio_bytes / 2 / SAMPLE_RATE:.2f}s"
    )


def _unload_engine(state):
    """Drop every engine-side reference and free GPU/ONNX resources. Caller holds synth_lock."""
    log = state.log
    t0 = time.monotonic()
    stream = state.stream
    state.stream = None
    if stream is not None:
        for attr in ("talker", "predictor", "prompt_builder", "talker_ctx", "predictor_ctx",
                     "talker_batch", "predictor_batch", "voice", "decoder", "assets", "tokenizer", "engine"):
            try:
                setattr(stream, attr, None)
            except Exception:  # noqa: BLE001
                pass
    del stream
    engine = state.engine
    state.engine = None
    decoder = None
    if engine is not None:
        decoder = getattr(engine, "decoder", None)
        if decoder is not None:
            try:
                decoder.shutdown()
            except Exception as exc:  # noqa: BLE001
                log.warning(f"engine unload: decoder.shutdown failed: {exc!r}")
            inner = getattr(decoder, "_dec", None)
            if inner is not None:
                try:
                    inner.sess = None
                except Exception:  # noqa: BLE001
                    pass
                try:
                    decoder._dec = None
                except Exception:  # noqa: BLE001
                    pass
        for attr in ("codec_encoder", "speaker_encoder"):
            enc = getattr(engine, attr, None)
            if enc is not None:
                try:
                    enc.sess = None
                except Exception:  # noqa: BLE001
                    pass
        try:
            engine.shutdown()
        except Exception as exc:  # noqa: BLE001
            log.warning(f"engine unload: engine.shutdown failed: {exc!r}")
        for attr in ("talker_model", "predictor_model", "decoder", "codec_encoder",
                     "speaker_encoder", "assets", "tokenizer"):
            try:
                setattr(engine, attr, None)
            except Exception:  # noqa: BLE001
                pass
    del engine, decoder
    try:
        import gc
        gc.collect()
        gc.collect()
    except Exception:  # noqa: BLE001
        pass
    log.info(f"engine unloaded and references released in {time.monotonic() - t0:.2f}s")


def _enable_engine(state):
    """Construct the GGUF engine and active voice from scratch. Caller holds synth_lock."""
    args = state.args
    log = state.log
    state.engine_loading = True
    state.engine_error = None
    t0 = time.monotonic()
    try:
        engine = state.TTSEngine(
            model_dir=state.model_dir,
            onnx_provider=args.onnx_provider,
            llm_use_gpu=True,
            subprocess_decoder=False,
            verbose=False,
        )
        if not engine:
            raise RuntimeError("TTSEngine initialization failed; see log/latest.log")
        state.engine = engine
        log.info(f"engine loaded in {time.monotonic() - t0:.2f}s")
        t_stream = time.monotonic()
        stream = engine.create_stream(n_ctx=args.n_ctx)
        if stream is None:
            raise RuntimeError("engine.create_stream() returned None")
        state.stream = stream
        log.info(f"stream created in {time.monotonic() - t_stream:.2f}s")
        profile = state.voices.get(state.active_voice) or state.voices.get(args.voice_name) or {}
        ref_audio = profile.get("refAudio") or state.ref_audio
        ref_text = profile.get("refText") or ""
        t_voice = time.monotonic()
        ok = stream.set_voice(ref_audio, ref_text)
        if not ok or getattr(stream, "voice", None) is None:
            raise RuntimeError(f"set_voice failed for {ref_audio}")
        log.info(f"voice anchor ready in {time.monotonic() - t_voice:.2f}s")
        _install_decoder_wrapper(state)
        if args.warmup:
            t_warm = time.monotonic()
            _run_warmup(state)
            log.info(f"warmup finished in {time.monotonic() - t_warm:.2f}s")
        state.engine_enabled = True
        state.broken = False
        state.engine_error = None
        log.info(f"model enabled and ready in {time.monotonic() - t0:.2f}s")
        return True
    except Exception as exc:  # noqa: BLE001
        log.error(f"model enable failed: {exc!r}\n{traceback.format_exc()}")
        try:
            _unload_engine(state)
        except Exception as cleanup_exc:  # noqa: BLE001
            log.warning(f"model enable cleanup failed: {cleanup_exc!r}")
        state.engine_enabled = False
        state.engine_error = f"{type(exc).__name__}: {exc}"
        raise
    finally:
        state.engine_loading = False


# ---------------------------------------------------------------------------
# Voice library helpers (names, metadata, ffmpeg decoding, stream switching)
# ---------------------------------------------------------------------------

def _iso_utc_ms(ms):
    dt = datetime.datetime.fromtimestamp(ms / 1000.0, tz=datetime.timezone.utc)
    return dt.strftime("%Y-%m-%dT%H:%M:%S.") + f"{ms % 1000:03d}Z"


def _parse_iso_ms(text):
    try:
        s = str(text).strip()
        if s.endswith("Z"):
            s = s[:-1] + "+00:00"
        return int(datetime.datetime.fromisoformat(s).timestamp() * 1000)
    except Exception:  # noqa: BLE001
        return 0


def _next_created_ms(state):
    """Monotonic createdAt in epoch ms so new voices always sort after older ones."""
    now_ms = int(time.time() * 1000)
    latest = 0
    for prof in state.voices.values():
        if not prof.get("builtin"):
            latest = max(latest, _parse_iso_ms(prof.get("createdAt")))
    return now_ms if now_ms > latest else latest + 1


def _normalize_voice_name(raw, max_len=VOICE_NAME_MAX):
    """Readable, path-safe voice id: keep letters/digits/CJK/_/-, turn the rest into '-'."""
    if not isinstance(raw, str):
        return None
    s = unicodedata.normalize("NFKC", raw).strip()
    if not s:
        return None
    out = []
    for ch in s:
        if ch.isalnum() or ch in ("_", "-"):
            out.append(ch)
        else:
            out.append("-")
    s = re.sub(r"-{2,}", "-", "".join(out)).strip("-")
    if len(s) > max_len:
        s = s[:max_len].rstrip("-")
    if not s:
        return None
    if s.upper() in _WIN_RESERVED_NAMES:
        suffix = "-voice"
        s = (s[: max_len - len(suffix)].rstrip("-") + suffix).strip("-")
    return s or None


def _allocate_voice_id(state, name, max_len=VOICE_NAME_MAX):
    base = _normalize_voice_name(name, max_len)
    if base is None:
        return None
    builtin_low = state.args.voice_name.strip().lower()
    taken_low = {vid.lower() for vid in state.voices}

    def _taken(cid):
        if cid.lower() in taken_low or cid.lower() == builtin_low:
            return True
        return (os.path.exists(os.path.join(state.voices_dir, cid + ".wav"))
                or os.path.exists(os.path.join(state.voices_dir, cid + ".json")))

    if base.lower() == builtin_low:
        suffix = "-custom"
        base = (base[: max_len - len(suffix)].rstrip("-") + suffix).strip("-")
    candidate = base
    n = 2
    while _taken(candidate):
        suffix = f"-{n}"
        candidate = (base[: max_len - len(suffix)].rstrip("-") + suffix).strip("-")
        n += 1
    return candidate


def _sanitize_source_filename(raw):
    """Display-only original filename: basename only, no control characters, bounded length."""
    if not isinstance(raw, str):
        return ""
    base = re.split(r"[\\/]", raw)[-1]
    base = "".join(ch if ch.isprintable() else " " for ch in base).strip()
    base = re.sub(r"\s+", " ", base)
    return base[:200]


def _safe_ext(filename):
    """Extension whitelist: 1..16 lowercase alphanumerics, otherwise ''. No dots/paths."""
    if not filename or "." not in filename:
        return ""
    stem, _, ext = filename.rpartition(".")
    if not stem:
        return ""
    ext = ext.strip().lower()
    if re.fullmatch(r"[a-z0-9]{1,16}", ext) and ext in VOICE_SOURCE_EXTS:
        return ext
    return ""


def _public_voice(profile, detail=False):
    out = {"id": profile["id"], "name": profile["name"], "builtin": bool(profile.get("builtin"))}
    out["hasRefText"] = bool((profile.get("refText") or "").strip())
    out["language"] = profile.get("language") or ""
    if not profile.get("builtin"):
        out["createdAt"] = profile.get("createdAt")
        out["durationSec"] = profile.get("durationSec")
        out["sourceFilename"] = profile.get("sourceFilename") or ""
        out["sourceDurationSec"] = profile.get("sourceDurationSec")
    if detail:
        out["refText"] = profile.get("refText") or ""
    return out


def _refresh_voices_view(state):
    """Atomically publish a new immutable view; callers must hold synth_lock."""
    state.voices_view = (state.active_voice, tuple(_public_voice(p) for p in state.voices.values()))


def _init_voice_registry(state, builtin_profile):
    """Register the builtin voice first, then restore custom voices from --voices-dir.

    Builtin stays active after startup; custom profiles are only switched in when
    a synthesize request names them.
    """
    log = state.log
    state.voices = {builtin_profile["id"]: builtin_profile}
    state.active_voice = builtin_profile["id"]
    custom = []
    pinned = []
    try:
        names = sorted(os.listdir(state.voices_dir))
    except OSError as exc:
        raise StartupError(f"cannot list --voices-dir {state.voices_dir}: {exc}") from exc
    for fname in names:
        if not fname.lower().endswith(".json"):
            continue
        vid = fname[:-5]
        if not vid or vid.lower() == builtin_profile["id"].lower():
            log.warning(f"voices: ignoring {fname!r} (id reserved for the builtin voice)")
            continue
        wav_path = os.path.join(state.voices_dir, vid + ".wav")
        json_path = os.path.join(state.voices_dir, fname)
        if not os.path.isfile(wav_path):
            log.warning(f"voices: skipping {fname!r}: missing {vid}.wav")
            continue
        try:
            with open(json_path, "r", encoding="utf-8") as fh:
                meta = json.load(fh)
        except Exception as exc:  # noqa: BLE001
            log.warning(f"voices: skipping {fname!r}: unreadable metadata ({exc!r})")
            continue
        if not isinstance(meta, dict):
            log.warning(f"voices: skipping {fname!r}: not a voice record")
            continue
        # Voice profiles explicitly marked builtin are pinned defaults: always loaded,
        # listed among builtin voices, and protected from deletion like the base voice.
        is_pinned_default = meta.get("builtin") is True
        try:
            info = _wav_info(wav_path)
        except Exception as exc:  # noqa: BLE001
            log.warning(f"voices: skipping {vid!r}: unreadable wav ({exc!r})")
            continue
        if info["channels"] != 1 or info["sampwidth"] != 2 or info["framerate"] != SAMPLE_RATE or info["frames"] <= 0:
            log.warning(f"voices: skipping {vid!r}: wav is not 24 kHz mono s16le")
            continue
        ref_text = meta.get("refText") if isinstance(meta.get("refText"), str) else ""
        lang = meta.get("language") if isinstance(meta.get("language"), str) and meta.get("language").strip() else ""
        if not lang or lang.strip().lower() not in state.language_map:
            lang = state.args.language
        created = meta.get("createdAt") if isinstance(meta.get("createdAt"), str) else ""
        src_dur = meta.get("sourceDurationSec")
        if not isinstance(src_dur, (int, float)) or isinstance(src_dur, bool) or src_dur <= 0:
            src_dur = round(info["frames"] / SAMPLE_RATE, 3)
        name = meta.get("name") if isinstance(meta.get("name"), str) and meta.get("name").strip() else vid
        src_name = meta.get("sourceFilename") if isinstance(meta.get("sourceFilename"), str) else ""
        profile = {
            "id": vid, "name": name.strip() or vid, "builtin": is_pinned_default,
            "refAudio": wav_path, "wavPath": wav_path, "jsonPath": json_path,
            "refText": ref_text, "language": lang, "hasRefText": bool(ref_text.strip()),
            "durationSec": round(info["frames"] / SAMPLE_RATE, 3),
            "createdAt": created, "sourceFilename": src_name,
            "sourceDurationSec": round(float(src_dur), 3),
        }
        (pinned if is_pinned_default else custom).append(profile)
    pinned.sort(key=lambda p: (p.get("createdAt") or "", p["id"]))
    custom.sort(key=lambda p: (p.get("createdAt") or "", p["id"]))
    for prof in pinned + custom:
        state.voices[prof["id"]] = prof
    _refresh_voices_view(state)
    log.info(
        f"voices restored: builtin={builtin_profile['id']!r} pinned={[p['id'] for p in pinned]} "
        f"custom={[p['id'] for p in custom]} dir={state.voices_dir}"
    )


def _resolve_voice_id(state, requested):
    """Map a requested voice string to a known profile id (exact, then case-insensitive)."""
    if requested is None:
        preferred = getattr(state, "preferred_voice", None)
        if preferred and preferred in state.voices:
            return preferred
        return state.active_voice
    req = requested.strip()
    if not req:
        return None
    if req in state.voices:
        return req
    low = req.lower()
    matches = [vid for vid in state.voices if vid.lower() == low]
    return matches[0] if len(matches) == 1 else None


def _apply_stream_voice(state, profile):
    """Load a voice anchor into the persistent stream; returns (ok, seconds)."""
    t0 = time.monotonic()
    ok = False
    try:
        ok = state.stream.set_voice(profile["refAudio"], profile.get("refText") or "")
    except Exception:  # noqa: BLE001
        state.log.error(f"set_voice raised for voice {profile.get('id')!r}:\n{traceback.format_exc()}")
        ok = False
    ok = bool(ok) and getattr(state.stream, "voice", None) is not None
    return ok, time.monotonic() - t0


def _wav_info(path):
    with wave.open(path, "rb") as wf:
        return {
            "channels": wf.getnchannels(), "sampwidth": wf.getsampwidth(),
            "framerate": wf.getframerate(), "frames": wf.getnframes(), "comptype": wf.getcomptype(),
        }


def _trim_wav(path, max_frames):
    with wave.open(path, "rb") as wf:
        params = wf.getparams()
        data = wf.readframes(max_frames)
    tmp = path + ".trim"
    with wave.open(tmp, "wb") as out:
        out.setnchannels(params.nchannels)
        out.setsampwidth(params.sampwidth)
        out.setframerate(params.framerate)
        out.writeframes(data)
    os.replace(tmp, path)


def _resolve_ffmpeg(raw, project_dir):
    """Locate ffmpeg: explicit path, or <project>/vendor/ffmpeg/bin/ffmpeg.exe, or PATH."""
    cand = (raw or "").strip()
    if not cand:
        cand = os.path.join(project_dir, "vendor", "ffmpeg", "bin", "ffmpeg.exe")
    p = os.path.expanduser(cand)
    if os.path.isabs(p):
        if os.path.isfile(p):
            return os.path.normpath(os.path.abspath(p))
        return None
    first = os.path.join(project_dir, p)
    if os.path.isfile(first):
        return os.path.normpath(os.path.abspath(first))
    second = os.path.abspath(p)
    if os.path.isfile(second):
        return second
    return shutil.which(cand)


def _decode_audio_to_wav(ffmpeg, input_path, output_wav, timeout=120.0):
    """Decode any ffmpeg-readable audio/video to 24 kHz mono s16le WAV, first 15 s only.

    Uses an argument list (never a shell). Video streams are ignored via -vn and
    only the first audio stream is mapped. Returns a diagnostic dict.
    """
    cmd = [
        ffmpeg, "-hide_banner", "-nostdin", "-loglevel", "error", "-y",
        "-i", input_path,
        "-vn", "-map", "0:a:0", "-ac", "1", "-ar", str(SAMPLE_RATE),
        "-c:a", "pcm_s16le", "-t", "15", output_wav,
    ]
    creationflags = getattr(subprocess, "CREATE_NO_WINDOW", 0) if os.name == "nt" else 0
    t0 = time.monotonic()
    try:
        proc = subprocess.run(
            cmd, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE,
            timeout=timeout, creationflags=creationflags,
        )
    except FileNotFoundError:
        return {"ok": False, "kind": "ffmpeg_missing", "exit": None, "stderr": "", "secs": time.monotonic() - t0}
    except subprocess.TimeoutExpired:
        return {"ok": False, "kind": "timeout", "exit": None, "stderr": "", "secs": time.monotonic() - t0}
    except OSError as exc:
        return {"ok": False, "kind": "oserror", "exit": None, "stderr": repr(exc), "secs": time.monotonic() - t0}
    err = (proc.stderr or b"").decode("utf-8", "replace").strip()
    ok = proc.returncode == 0 and os.path.isfile(output_wav) and os.path.getsize(output_wav) > 44
    return {
        "ok": ok, "kind": "ok" if ok else "exit", "exit": proc.returncode,
        "stderr": err[-800:], "secs": time.monotonic() - t0,
    }


_DURATION_RE = re.compile(r"Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)")


def _probe_source_duration(ffmpeg, input_path, timeout=15.0):
    """Best-effort source duration from ffmpeg's banner (no ffprobe required)."""
    cmd = [ffmpeg, "-hide_banner", "-nostdin", "-i", input_path]
    creationflags = getattr(subprocess, "CREATE_NO_WINDOW", 0) if os.name == "nt" else 0
    try:
        proc = subprocess.run(
            cmd, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE,
            timeout=timeout, creationflags=creationflags,
        )
    except Exception:  # noqa: BLE001 - purely informational
        return None
    m = _DURATION_RE.search((proc.stderr or b"").decode("utf-8", "replace"))
    if not m:
        return None
    try:
        secs = int(m.group(1)) * 3600 + int(m.group(2)) * 60 + float(m.group(3))
    except ValueError:
        return None
    return secs if secs > 0 else None


def _cors_origin_allowed(origin, extra_origins=None):
    """Return the origin to echo when allowed, else None.

    Allowed by default: http(s) origins whose host is 127.0.0.1 / localhost / ::1
    on any port. --cors-origin adds exact origins. Never returns '*'.
    """
    if not origin or not isinstance(origin, str):
        return None
    if any(ord(ch) < 0x21 or ord(ch) > 0x7e for ch in origin):
        return None
    if extra_origins:
        for extra in extra_origins:
            if origin == extra:
                return origin
    try:
        u = urlsplit(origin)
        # DSH Desktop renders its Web UI from a privileged Electron custom scheme.
        # Only these two DSH-owned schemes are trusted in addition to loopback HTTP(S).
        if u.scheme in ("dsh-app", "dsh-desktop"):
            return origin
        if u.scheme not in ("http", "https"):
            return None
        if u.username is not None or u.password is not None:
            return None
        if u.path not in ("", "/") or u.query or u.fragment:
            return None
        host = (u.hostname or "").lower()
        if host not in ("127.0.0.1", "localhost", "::1"):
            return None
        _ = u.port  # raises ValueError for malformed ports
        return origin
    except ValueError:
        return None


# ---------------------------------------------------------------------------
# Parent watchdog
# ---------------------------------------------------------------------------

def _parent_identity(pid):
    """Capture the parent's identity; raise StartupError only if it is clearly gone.

    Hosts that run Node inside Electron (ELECTRON_RUN_AS_NODE) may hand out a
    process.pid that psutil cannot open from the child even though the OS
    handle is valid. In that case identity falls back to the OS-level probe.
    """
    try:
        import psutil
    except ImportError:
        psutil = None
    if psutil is not None:
        try:
            proc = psutil.Process(pid)
            return {"create_time": proc.create_time()}
        except psutil.NoSuchProcess:
            pass
        except psutil.AccessDenied:
            return {"create_time": None}
    try:
        alive = _pid_alive_os(pid)
    except Exception:  # noqa: BLE001
        alive = False
    if not alive:
        raise StartupError(f"--parent-pid {pid} is not a running process")
    return {"create_time": None}


def _pid_alive_os(pid):
    if os.name == "nt":
        import ctypes
        from ctypes import wintypes

        kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
        kernel32.OpenProcess.restype = wintypes.HANDLE
        kernel32.OpenProcess.argtypes = (wintypes.DWORD, wintypes.BOOL, wintypes.DWORD)
        kernel32.GetExitCodeProcess.restype = wintypes.BOOL
        kernel32.GetExitCodeProcess.argtypes = (wintypes.HANDLE, ctypes.POINTER(wintypes.DWORD))
        kernel32.CloseHandle.argtypes = (wintypes.HANDLE,)
        handle = kernel32.OpenProcess(0x1000, False, int(pid))  # PROCESS_QUERY_LIMITED_INFORMATION
        if not handle:
            return ctypes.get_last_error() == 5  # ERROR_ACCESS_DENIED means it exists
        try:
            code = wintypes.DWORD()
            if not kernel32.GetExitCodeProcess(handle, ctypes.byref(code)):
                return True
            return code.value == 259  # STILL_ACTIVE
        finally:
            kernel32.CloseHandle(handle)
    try:
        os.kill(int(pid), 0)
        return True
    except ProcessLookupError:
        return False
    except PermissionError:
        return True


def _pid_probe(pid, identity):
    """Return (alive, reason) for a pid; never raises."""
    expected = (identity or {}).get("create_time")
    reason = "psutil unavailable"
    try:
        import psutil
    except ImportError:
        psutil = None
    if psutil is not None:
        try:
            proc = psutil.Process(pid)
            actual = proc.create_time()
            if expected is not None and abs(actual - expected) > 1.0:
                return False, f"pid {pid} create_time changed ({expected:.3f} -> {actual:.3f}); pid reused"
            if not proc.is_running():
                return False, f"pid {pid} is_running() is false"
            status = proc.status()
            if status == psutil.STATUS_ZOMBIE:
                return False, f"pid {pid} is a zombie"
            return True, f"psutil status={status}"
        except psutil.NoSuchProcess:
            # psutil can miss a parent that the OS still reports as alive
            # (observed with Electron's ELECTRON_RUN_AS_NODE on Windows), so
            # confirm with the raw Win32/OS probe before declaring it dead.
            reason = f"psutil says pid {pid} does not exist"
        except psutil.AccessDenied:
            return True, f"pid {pid} access denied; assumed alive"
        except Exception as exc:  # noqa: BLE001 - fall through to OS level probe
            reason = f"psutil probe error {exc!r}"
    try:
        os_alive = _pid_alive_os(pid)
        return os_alive, f"{reason}; OS probe alive={os_alive}"
    except Exception as exc:  # noqa: BLE001 - never let the watchdog die on a probe error
        return True, f"{reason}; OS probe error {exc!r}; assumed alive"


def _pid_alive(pid, identity):
    return _pid_probe(pid, identity)[0]


def _parent_watchdog(state, ppid, identity, label="parent"):
    log = state.log
    while not state.stop_event.wait(2.0):
        try:
            alive, reason = _pid_probe(ppid, identity)
        except Exception as exc:  # noqa: BLE001
            log.warning(f"parent watchdog probe failed: {exc!r}")
            continue
        if alive:
            log.debug(f"{label} watchdog: pid {ppid} alive ({reason})")
            continue
        # Confirm once before terminating; a single transient probe glitch must
        # not take the sidecar down while its parent is still running.
        state.stop_event.wait(0.35)
        alive2, reason2 = _pid_probe(ppid, identity)
        if alive2:
            log.warning(f"{label} watchdog: transient false alarm for pid {ppid} ({reason}); confirmation says alive ({reason2})")
            continue
        log.warning(f"{label} process {ppid} is gone ({reason}; confirm: {reason2}); shutting down")
        state.request_shutdown(f"{label}_exit")
        return


def _install_signal_handlers(state):
    def _handler(signum, _frame):
        try:
            name = signal.Signals(signum).name
        except ValueError:
            name = str(signum)
        state.request_shutdown(f"signal:{name}")

    for sig_name in ("SIGINT", "SIGTERM", "SIGBREAK"):
        sig = getattr(signal, sig_name, None)
        if sig is None:
            continue
        try:
            signal.signal(sig, _handler)
        except (ValueError, OSError) as exc:
            state.log.warning(f"cannot install {sig_name} handler: {exc!r}")


# ---------------------------------------------------------------------------
# HTTP layer
# ---------------------------------------------------------------------------

def _peer_gone(conn):
    """True when the peer has closed or reset the connection.

    A readable socket whose MSG_PEEK returns b'' has delivered FIN. Clients
    that abort a request (fetch AbortController, socket.close) do exactly this,
    and normal HTTP/1.1 clients never half-close while waiting for a response.
    """
    try:
        readable, _, _ = select.select([conn], [], [], 0)
        if not readable:
            return False
        return len(conn.recv(1, socket.MSG_PEEK)) == 0
    except (ConnectionResetError, ConnectionAbortedError, BrokenPipeError, OSError, ValueError):
        return True


class SidecarHTTPServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True
    request_queue_size = 64

    def __init__(self, addr, handler, state):
        self.state = state
        super().__init__(addr, handler)


class SidecarHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server_version = "dsh-free-tts-sidecar/1.0.1"
    sys_version = ""
    timeout = 45

    @property
    def state(self):
        return self.server.state

    def setup(self):
        super().setup()
        try:
            self.connection.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
        except OSError:
            pass

    # Base class request logging is routed to our log at debug level.
    def log_message(self, fmt, *args):
        try:
            self.state.log.debug(f"http {self.address_string()} {fmt % args}")
        except Exception:  # noqa: BLE001
            pass

    def log_error(self, fmt, *args):
        try:
            self.state.log.debug(f"http error {self.address_string()} {fmt % args}")
        except Exception:  # noqa: BLE001
            pass

    # -- response helpers ---------------------------------------------------

    def _allowed_cors_origin(self):
        try:
            return _cors_origin_allowed(self.headers.get("Origin"), self.state.args.cors_origin)
        except Exception:  # noqa: BLE001
            return None

    def _send_cors_headers(self):
        """Emit CORS headers for an allowed Origin; returns the echoed origin."""
        origin = self._allowed_cors_origin()
        if origin:
            self.send_header("Access-Control-Allow-Origin", origin)
            self.send_header("Vary", "Origin")
        return origin

    def _send_json(self, status, payload, extra_headers=None, close=False):
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        if extra_headers:
            for key, value in extra_headers.items():
                self.send_header(key, value)
        self._send_cors_headers()
        if close:
            self.send_header("Connection", "close")
            self.close_connection = True
        self.end_headers()
        self.wfile.write(body)
        self.wfile.flush()

    def _error(self, status, code, message, extra_headers=None, close=True):
        self._send_json(
            status,
            {"ok": False, "error": code, "message": message},
            extra_headers=extra_headers,
            close=close,
        )

    # -- routing ------------------------------------------------------------

    def do_GET(self):
        try:
            path = urlsplit(self.path).path
            if path == "/health":
                self._handle_health()
            elif path in ("/voices", "/voices/"):
                self._handle_voices_list()
            elif path in ("/reading-mode", "/reading-mode/"):
                self._handle_reading_mode_get()
            elif path in ("/model-autostart", "/model-autostart/"):
                self._handle_model_autostart_get()
            elif path in ("/engine", "/engine/"):
                self._handle_engine_get()
            elif path == "/synthesize":
                self._error(405, "method_not_allowed", "use POST /synthesize", {"Allow": "POST"})
            elif path.startswith("/voices/"):
                self._error(405, "method_not_allowed", "use DELETE /voices/<id>", {"Allow": "DELETE"})
            else:
                self._error(404, "not_found", f"unknown path: {path[:80]}")
        except OSError:
            self.close_connection = True
        except Exception as exc:  # noqa: BLE001
            self.state.log.error(f"unhandled error in GET: {exc!r}\n{traceback.format_exc()}")
            self.close_connection = True
            try:
                self._error(500, "internal_error", "internal server error")
            except Exception:  # noqa: BLE001
                pass

    def _discard_body(self):
        """Drain a small request body so closing the connection does not RST the response."""
        try:
            if self.headers.get("Transfer-Encoding"):
                return
            raw_len = self.headers.get("Content-Length")
            if raw_len is None:
                return
            length = int(raw_len)
            if 0 < length <= MAX_BODY_BYTES:
                self.rfile.read(length)
        except Exception:  # noqa: BLE001
            pass

    def do_POST(self):
        path = None
        try:
            path = urlsplit(self.path).path
            if path == "/synthesize":
                self._stream_started = False
                self._handle_synthesize()
            elif path in ("/voices", "/voices/"):
                self._stream_started = False
                self._handle_voice_create()
            elif path in ("/reading-mode", "/reading-mode/"):
                self._handle_reading_mode_set()
            elif path in ("/model-autostart", "/model-autostart/"):
                self._handle_model_autostart_set()
            elif path in ("/preferred-voice", "/preferred-voice/"):
                self._handle_preferred_voice_set()
            elif path in ("/engine", "/engine/"):
                self._handle_engine_set()
            elif path == "/health":
                self._discard_body()
                self._error(405, "method_not_allowed", "use GET /health", {"Allow": "GET"})
            elif path.startswith("/voices/"):
                self._discard_body()
                self._error(405, "method_not_allowed", "use DELETE /voices/<id>", {"Allow": "DELETE"})
            else:
                self._discard_body()
                self._error(404, "not_found", f"unknown path: {(path or '')[:80]}")
        except OSError:
            self.close_connection = True
        except Exception as exc:  # noqa: BLE001 - never leave the request hanging
            self.state.log.error(f"unhandled error in POST {path}: {exc!r}\n{traceback.format_exc()}")
            self.close_connection = True
            if not getattr(self, "_stream_started", False):
                try:
                    self._error(500, "internal_error", "internal server error")
                except Exception:  # noqa: BLE001
                    pass

    def do_DELETE(self):
        path = None
        try:
            path = urlsplit(self.path).path
            if path.startswith("/voices/") and len(path) > len("/voices/"):
                self._handle_voice_delete(path[len("/voices/"):])
            elif path in ("/voices", "/voices/"):
                self._discard_body()
                self._error(405, "method_not_allowed", "use GET or POST /voices", {"Allow": "GET, POST"})
            elif path in ("/reading-mode", "/reading-mode/"):
                self._discard_body()
                self._error(405, "method_not_allowed", "use GET or POST /reading-mode", {"Allow": "GET, POST"})
            elif path in ("/model-autostart", "/model-autostart/"):
                self._discard_body()
                self._error(405, "method_not_allowed", "use GET or POST /model-autostart", {"Allow": "GET, POST"})
            elif path in ("/engine", "/engine/"):
                self._discard_body()
                self._error(405, "method_not_allowed", "use GET or POST /engine", {"Allow": "GET, POST"})
            elif path == "/health":
                self._discard_body()
                self._error(405, "method_not_allowed", "use GET /health", {"Allow": "GET"})
            elif path == "/synthesize":
                self._discard_body()
                self._error(405, "method_not_allowed", "use POST /synthesize", {"Allow": "POST"})
            else:
                self._discard_body()
                self._error(404, "not_found", f"unknown path: {(path or '')[:80]}")
        except OSError:
            self.close_connection = True
        except Exception as exc:  # noqa: BLE001
            self.state.log.error(f"unhandled error in DELETE {path}: {exc!r}\n{traceback.format_exc()}")
            self.close_connection = True
            try:
                self._error(500, "internal_error", "internal server error")
            except Exception:  # noqa: BLE001
                pass

    def do_OPTIONS(self):
        try:
            self._discard_body()
            origin = self._allowed_cors_origin()
            self.send_response(204)
            if origin:
                self.send_header("Access-Control-Allow-Origin", origin)
                self.send_header("Vary", "Origin")
                self.send_header("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS")
                self.send_header("Access-Control-Allow-Headers", "Content-Type, Accept")
                self.send_header("Access-Control-Max-Age", "600")
                # Chromium Private Network Access preflight for a privileged
                # desktop renderer scheme reaching a loopback HTTP service.
                if self.headers.get("Access-Control-Request-Private-Network", "").strip().lower() == "true":
                    self.send_header("Access-Control-Allow-Private-Network", "true")
            self.end_headers()
        except OSError:
            self.close_connection = True

    def _method_not_allowed(self):
        try:
            path = urlsplit(self.path).path
            if path == "/health":
                self._error(405, "method_not_allowed", "use GET /health", {"Allow": "GET"})
            elif path == "/synthesize":
                self._error(405, "method_not_allowed", "use POST /synthesize", {"Allow": "POST"})
            elif path in ("/voices", "/voices/"):
                self._error(405, "method_not_allowed", "use GET or POST /voices", {"Allow": "GET, POST"})
            elif path.startswith("/voices/"):
                self._error(405, "method_not_allowed", "use DELETE /voices/<id>", {"Allow": "DELETE"})
            elif path in ("/reading-mode", "/reading-mode/"):
                self._error(405, "method_not_allowed", "use GET or POST /reading-mode", {"Allow": "GET, POST"})
            elif path in ("/model-autostart", "/model-autostart/"):
                self._error(405, "method_not_allowed", "use GET or POST /model-autostart", {"Allow": "GET, POST"})
            elif path in ("/engine", "/engine/"):
                self._error(405, "method_not_allowed", "use GET or POST /engine", {"Allow": "GET, POST"})
            else:
                self._error(404, "not_found", f"unknown path: {path[:80]}")
        except OSError:
            self.close_connection = True

    do_PUT = do_PATCH = _method_not_allowed

    # -- handlers -----------------------------------------------------------

    def _handle_health(self):
        st = self.state
        active, voices = st.voices_view
        payload = {
            "ok": True,
            "ready": bool(st.ready and not st.broken),
            "engine": ENGINE_NAME,
            "modelEnabled": bool(st.engine_enabled and st.engine is not None and not st.broken),
            "engineLoading": bool(st.engine_loading),
            "engineError": st.engine_error,
            "voice": active,
            "voices": [v["id"] for v in voices],
            "voiceProfiles": [dict(v) for v in voices],
            "preferredVoice": getattr(st, "preferred_voice", None) or active,
            "readingMode": st.reading_mode,
            "sampleRate": SAMPLE_RATE,
            "busy": st.synth_lock.locked(),
            "model": str(st.model_dir),
            "pid": os.getpid(),
            "uptimeSec": round(time.time() - st.started_at, 1),
        }
        self._send_json(200, payload)

    def _handle_voices_list(self):
        st = self.state
        active, voices = st.voices_view
        self._send_json(200, {
            "ok": True,
            "activeVoice": active,
            "voices": [dict(v) for v in voices],
        })

    # -- reading mode ("include" = read bracketed text, "skip" = drop it) ----

    def _handle_reading_mode_get(self):
        # Lock-free read of an atomic attribute: never waits on synth_lock.
        self._send_json(200, {"ok": True, "mode": self.state.reading_mode})

    def _handle_reading_mode_set(self):
        st = self.state
        log = st.log
        if st.stop_event.is_set():
            self._error(503, "shutting_down", "server is shutting down")
            return
        if self.headers.get("Transfer-Encoding"):
            self._error(501, "not_implemented", "chunked request bodies are not supported; send Content-Length")
            return
        raw_len = self.headers.get("Content-Length")
        if raw_len is None:
            self._error(411, "length_required", "Content-Length is required")
            return
        try:
            length = int(raw_len)
        except ValueError:
            self._error(400, "invalid_content_length", "Content-Length must be an integer")
            return
        if length < 0:
            self._error(400, "invalid_content_length", "Content-Length must not be negative")
            return
        if length > READING_MODE_BODY_MAX:
            self._error(413, "payload_too_large", f"request body exceeds {READING_MODE_BODY_MAX} bytes")
            return
        if length == 0:
            self._error(400, "invalid_json", "request body is empty")
            return
        raw = self.rfile.read(length)
        if len(raw) < length:
            self._error(400, "invalid_json", "request body ended early")
            return
        ctype = self.headers.get("Content-Type")
        if ctype:
            media = ctype.split(";", 1)[0].strip().lower()
            if media != "application/json":
                self._error(415, "unsupported_media_type", "Content-Type must be application/json")
                return
        try:
            obj = json.loads(raw.decode("utf-8-sig"))
        except (UnicodeDecodeError, json.JSONDecodeError) as exc:
            self._error(400, "invalid_json", f"invalid JSON body: {str(exc)[:120]}")
            return
        if not isinstance(obj, dict):
            self._error(400, "invalid_json", 'JSON body must be an object like {"mode":"include"|"skip"}')
            return
        mode = obj.get("mode")
        if not isinstance(mode, str) or mode not in READING_MODES:
            self._error(400, "invalid_mode", 'mode 必须是 "include" 或 "skip"')
            return

        # Persist first, then publish in memory: a failed save leaves the mode untouched.
        path = st.reading_mode_path
        previous = st.reading_mode
        try:
            with st.reading_mode_lock:
                save_reading_mode(path, mode)
                st.reading_mode = mode
        except OSError as exc:
            log.error(f"reading mode save failed: path={path!r} mode={mode!r}: {exc!r}")
            self._error(500, "reading_mode_save_failed", f"朗读模式保存失败：{exc}")
            return
        except Exception as exc:  # noqa: BLE001
            log.error(f"reading mode save failed unexpectedly: {exc!r}\n{traceback.format_exc()}")
            self._error(500, "reading_mode_save_failed", "朗读模式保存失败")
            return
        if previous == mode:
            log.info(f"reading mode saved: {mode} (unchanged) path={path}")
        else:
            log.info(f"reading mode changed: {previous} -> {mode} path={path}")
        self._send_json(200, {"ok": True, "mode": mode})

    # -- model autostart preference ("/model-autostart") ----------------------

    def _handle_model_autostart_get(self):
        self._send_json(200, {"ok": True, "enabled": self.state.model_autostart})

    def _handle_model_autostart_set(self):
        st = self.state
        log = st.log
        if st.stop_event.is_set():
            self._error(503, "shutting_down", "server is shutting down")
            return
        if self.headers.get("Transfer-Encoding"):
            self._error(501, "not_implemented", "chunked request bodies are not supported; send Content-Length")
            return
        raw_len = self.headers.get("Content-Length")
        if raw_len is None:
            self._error(411, "length_required", "Content-Length is required")
            return
        try:
            length = int(raw_len)
        except ValueError:
            self._error(400, "invalid_content_length", "Content-Length must be an integer")
            return
        if length < 0:
            self._error(400, "invalid_content_length", "Content-Length must not be negative")
            return
        if length > READING_MODE_BODY_MAX:
            self._error(413, "payload_too_large", "request body too large")
            return
        if length == 0:
            self._error(400, "invalid_json", "request body is empty")
            return
        raw = self.rfile.read(length)
        if len(raw) < length:
            self._error(400, "invalid_json", "request body ended early")
            return
        ctype = self.headers.get("Content-Type")
        if ctype and ctype.split(";", 1)[0].strip().lower() != "application/json":
            self._error(415, "unsupported_media_type", "Content-Type must be application/json")
            return
        try:
            obj = json.loads(raw.decode("utf-8-sig"))
        except (UnicodeDecodeError, json.JSONDecodeError) as exc:
            self._error(400, "invalid_json", f"invalid JSON body: {str(exc)[:120]}")
            return
        if not isinstance(obj, dict) or not isinstance(obj.get("enabled"), bool):
            self._error(400, "invalid_request", 'body must be {"enabled": true|false}')
            return
        enabled = obj["enabled"]
        previous = st.model_autostart
        try:
            with st.model_autostart_lock:
                save_model_autostart(st.model_autostart_path, enabled)
                st.model_autostart = enabled
        except (OSError, ValueError) as exc:
            log.error(f"model autostart save failed: path={st.model_autostart_path!r} enabled={enabled}: {exc!r}")
            self._error(500, "model_autostart_save_failed", f"模型自启动设置保存失败：{exc}")
            return
        if previous != enabled:
            log.info(f"model autostart changed: {previous} -> {enabled} path={st.model_autostart_path}")
        self._send_json(200, {"ok": True, "enabled": enabled})

    # -- DSH selected-voice preference ----------------------------------------

    def _handle_preferred_voice_set(self):
        st = self.state
        if st.stop_event.is_set():
            self._error(503, "shutting_down", "server is shutting down")
            return
        if self.headers.get("Transfer-Encoding"):
            self._error(501, "not_implemented", "chunked request bodies are not supported; send Content-Length")
            return
        raw_len = self.headers.get("Content-Length")
        if raw_len is None:
            self._error(411, "length_required", "Content-Length is required")
            return
        try:
            length = int(raw_len)
        except ValueError:
            self._error(400, "invalid_content_length", "Content-Length must be an integer")
            return
        if length <= 0 or length > 4096:
            self._discard_body()
            self._error(400 if length <= 0 else 413, "invalid_request", "voice preference body must be 1..4096 bytes")
            return
        raw = self.rfile.read(length)
        if len(raw) < length:
            self._error(400, "invalid_json", "request body ended early")
            return
        try:
            obj = json.loads(raw.decode("utf-8-sig"))
        except (UnicodeDecodeError, json.JSONDecodeError):
            self._error(400, "invalid_json", "invalid JSON body")
            return
        voice = obj.get("voice") if isinstance(obj, dict) else None
        if not isinstance(voice, str) or not voice.strip():
            self._error(400, "invalid_voice", 'body must be {"voice":"<id>"}')
            return
        vid = _resolve_voice_id(st, voice)
        if not vid:
            self._error(400, "unknown_voice", f"unknown voice: {voice[:40]}")
            return
        previous = getattr(st, "preferred_voice", None)
        st.preferred_voice = vid
        if previous != vid:
            st.log.info(f"preferred voice synced from DSH: {previous!r} -> {vid!r}")
        self._send_json(200, {"ok": True, "preferredVoice": vid})

    # -- model power switch ("/engine") --------------------------------------

    def _handle_engine_get(self):
        st = self.state
        enabled = bool(st.engine_enabled and st.engine is not None and not st.broken)
        self._send_json(200, {
            "ok": True,
            "enabled": enabled,
            "loading": bool(st.engine_loading),
            "status": "loading" if st.engine_loading else ("ready" if enabled else ("broken" if st.broken else "disabled")),
            "error": st.engine_error,
        })

    def _handle_engine_set(self):
        st = self.state
        log = st.log
        if st.stop_event.is_set():
            self._error(503, "shutting_down", "server is shutting down")
            return
        if self.headers.get("Transfer-Encoding"):
            self._error(501, "not_implemented", "chunked request bodies are not supported; send Content-Length")
            return
        raw_len = self.headers.get("Content-Length")
        if raw_len is None:
            self._error(411, "length_required", "Content-Length is required")
            return
        try:
            length = int(raw_len)
        except ValueError:
            self._error(400, "invalid_content_length", "Content-Length must be an integer")
            return
        if length < 0:
            self._error(400, "invalid_content_length", "Content-Length must not be negative")
            return
        if length > READING_MODE_BODY_MAX:
            self._error(413, "payload_too_large", "request body too large")
            return
        if length == 0:
            self._error(400, "invalid_json", "request body is empty")
            return
        raw = self.rfile.read(length)
        if len(raw) < length:
            self._error(400, "invalid_json", "request body ended early")
            return
        ctype = self.headers.get("Content-Type")
        if ctype:
            media = ctype.split(";", 1)[0].strip().lower()
            if media != "application/json":
                self._error(415, "unsupported_media_type", "Content-Type must be application/json")
                return
        try:
            obj = json.loads(raw.decode("utf-8-sig"))
        except (UnicodeDecodeError, json.JSONDecodeError) as exc:
            self._error(400, "invalid_json", f"invalid JSON body: {str(exc)[:120]}")
            return
        if not isinstance(obj, dict) or not isinstance(obj.get("enabled"), bool):
            self._error(400, "invalid_request", 'body must be {"enabled": true|false}')
            return
        want = obj["enabled"]
        if st.engine_loading:
            self._error(409, "engine_loading", "模型正在加载，请稍候")
            return
        task = st.active_task
        if not want and task is not None:
            task.cancel.set()
        if not st.synth_lock.acquire(timeout=40.0):
            self._error(503, "engine_busy", "引擎正忙，请稍后再切换模型开关")
            return
        try:
            currently = bool(st.engine_enabled and st.engine is not None and not st.broken)
            if not want:
                if st.engine is not None:
                    _unload_engine(st)
                st.engine_enabled = False
                st.broken = False
                st.engine_error = None
                st.active_task = None
                log.info("model disabled by user; VRAM released, sidecar stays online")
                self._send_json(200, {"ok": True, "enabled": False, "status": "disabled"})
                return
            if currently:
                self._send_json(200, {"ok": True, "enabled": True, "status": "ready"})
                return
            try:
                _enable_engine(st)
            except Exception as exc:  # noqa: BLE001
                self._error(500, "engine_load_failed", f"模型开启失败：{type(exc).__name__}: {exc}")
                return
            self._send_json(200, {"ok": True, "enabled": True, "status": "ready"})
        finally:
            st.synth_lock.release()

    # -- voice library: create / delete --------------------------------------

    def _handle_voice_create(self):
        st = self.state
        log = st.log
        if st.broken:
            self._error(503, "engine_broken", "engine is in a failed state; restart the sidecar")
            return
        if not st.engine_enabled or st.engine is None:
            self._error(503, "model_disabled", "本地语音模型已关闭，请先右键喇叭开启模型")
            return
        if st.stop_event.is_set():
            self._error(503, "shutting_down", "server is shutting down")
            return

        qs = parse_qs(urlsplit(self.path).query, keep_blank_values=True)
        raw_name = (qs.get("name") or [""])[0]
        raw_filename = (qs.get("filename") or [""])[0]
        raw_ref_text = (qs.get("refText") or [""])[0]
        raw_language = (qs.get("language") or [""])[0]

        if self.headers.get("Transfer-Encoding"):
            self._error(501, "not_implemented", "chunked request bodies are not supported; send Content-Length")
            return
        raw_len = self.headers.get("Content-Length")
        if raw_len is None:
            self._error(411, "length_required", "Content-Length is required")
            return
        try:
            length = int(raw_len)
        except ValueError:
            self._error(400, "invalid_content_length", "Content-Length must be an integer")
            return
        if length < 0:
            self._error(400, "invalid_content_length", "Content-Length must not be negative")
            return

        def reject(status, code, message):
            # For small rejected uploads, consume the body first so the client
            # can read the JSON error instead of hitting a connection reset.
            if 0 < length <= 8 * 1024 * 1024:
                try:
                    remaining = length
                    while remaining > 0:
                        chunk = self.rfile.read(min(1 << 20, remaining))
                        if not chunk:
                            break
                        remaining -= len(chunk)
                except OSError:
                    pass
            self._error(status, code, message)

        if length > MAX_VOICE_UPLOAD_BYTES:
            self._error(413, "file_too_large",
                        f"上传文件过大：最大 {MAX_VOICE_UPLOAD_BYTES // (1024 * 1024)} MiB")
            return
        if length == 0:
            self._error(400, "empty_file", "上传内容为空，请选择音频或视频文件")
            return

        name = raw_name.strip()
        if not name:
            reject(400, "name_required", "音色名称不能为空（name）")
            return
        if _normalize_voice_name(name) is None:
            reject(400, "invalid_name", "音色名称无效：请使用中文、字母、数字、下划线或连字符（1–24 个字符）")
            return
        ref_text = (raw_ref_text or "").replace("\x00", "").strip()
        if len(ref_text) > VOICE_REF_TEXT_MAX:
            reject(400, "ref_text_too_long", f"参考文本过长：最多 {VOICE_REF_TEXT_MAX} 个字符")
            return
        language = (raw_language or "").strip() or st.args.language
        if language.lower() not in st.language_map:
            reject(400, "unsupported_language", "supported languages: " + ", ".join(sorted(st.language_map)))
            return
        language = language.strip()
        source_filename = _sanitize_source_filename(raw_filename)
        ext = _safe_ext(source_filename)

        t_start = time.monotonic()
        # Keep scratch files inside --voices-dir (same volume as the final files,
        # easy to audit) and always removed in the finally block below.
        tmpdir = tempfile.mkdtemp(prefix="tts_voice_", dir=st.voices_dir)
        input_path = os.path.join(tmpdir, "upload." + (ext or "bin"))
        decoded_path = os.path.join(tmpdir, "decoded.wav")
        try:
            # 1) Stream the raw upload to a private temp file (engine lock not held).
            remaining = length
            try:
                with open(input_path, "wb") as fh:
                    while remaining > 0:
                        chunk = self.rfile.read(min(1 << 20, remaining))
                        if not chunk:
                            break
                        fh.write(chunk)
                        remaining -= len(chunk)
            except OSError as exc:
                log.warning(f"voice create: upload read failed after {length - remaining} bytes: {exc!r}")
                self.close_connection = True
                return
            if remaining > 0:
                self._error(400, "incomplete_body", "request body ended early")
                return
            t_upload = time.monotonic()

            # 2) Decode with ffmpeg (outside the engine lock; works on private temp files).
            ffmpeg = st.ffmpeg_path
            if not ffmpeg:
                log.error("voice create failed: ffmpeg is not available")
                self._error(500, "ffmpeg_unavailable", "服务端未找到 ffmpeg，无法处理音频文件")
                return
            source_duration = _probe_source_duration(ffmpeg, input_path)
            dec = _decode_audio_to_wav(ffmpeg, input_path, decoded_path)
            if not dec["ok"]:
                log.error(
                    f"voice create: ffmpeg decode failed kind={dec['kind']} exit={dec['exit']} "
                    f"secs={dec['secs']:.2f} err={dec['stderr'][-400:]!r}"
                )
                if dec["kind"] == "ffmpeg_missing":
                    self._error(500, "ffmpeg_unavailable", "服务端未找到 ffmpeg，无法处理音频文件")
                else:
                    self._error(422, "decode_failed",
                                "无法解码音频：请上传包含人声的音频或视频文件（约 5–15 秒）")
                return
            t_decode = time.monotonic()

            # 3) Validate / normalise the decoded WAV to 24 kHz mono s16le, <= 15 s.
            try:
                info = _wav_info(decoded_path)
                format_ok = (info["channels"] == 1 and info["sampwidth"] == 2
                             and info["framerate"] == SAMPLE_RATE and info["comptype"] == "NONE")
                if format_ok and info["frames"] > VOICE_MAX_SAMPLES:
                    _trim_wav(decoded_path, VOICE_MAX_SAMPLES)
                    info = _wav_info(decoded_path)
            except Exception as exc:  # noqa: BLE001
                log.error(f"voice create: decoded wav unreadable: {exc!r}")
                self._error(422, "decode_failed", "无法解码音频：请上传包含人声的音频或视频文件（约 5–15 秒）")
                return
            if not format_ok or info["frames"] <= 0:
                log.error(f"voice create: unexpected decoded format {info}")
                self._error(422, "decode_failed", "解码结果格式异常，无法用于音色克隆")
                return
            duration = info["frames"] / SAMPLE_RATE
            if duration < VOICE_MIN_SEC - 1e-6:
                log.info(f"voice create rejected: too_short duration={duration:.3f}s "
                         f"name={_preview(name, 24)!r}")
                self._error(422, "too_short", "参考音频太短：请提供约 5–15 秒的人声")
                return
            if source_duration is None or source_duration <= 0:
                source_duration = duration
            source_duration = round(float(source_duration), 3)

            # 4) Take the engine slot for registration + trial voice extraction.
            while True:
                if st.stop_event.is_set():
                    self._error(503, "shutting_down", "server is shutting down")
                    return
                if st.synth_lock.acquire(timeout=0.1):
                    break
                if _peer_gone(self.connection):
                    log.info("voice create: client disconnected while queued; request dropped")
                    self.close_connection = True
                    return
            try:
                self._register_voice_profile(
                    decoded_path=decoded_path, name=name, ext=ext, source_filename=source_filename,
                    ref_text=ref_text, language=language, duration=duration,
                    source_duration=source_duration, upload_bytes=length,
                    t_start=t_start, t_upload=t_upload, t_decode=t_decode,
                )
            finally:
                st.synth_lock.release()
        finally:
            shutil.rmtree(tmpdir, ignore_errors=True)

    def _register_voice_profile(self, decoded_path, name, ext, source_filename, ref_text, language,
                                duration, source_duration, upload_bytes, t_start, t_upload, t_decode):
        """Persist a decoded voice and activate-test it. Caller holds st.synth_lock."""
        st = self.state
        log = st.log
        voice_id = _allocate_voice_id(st, name)
        if voice_id is None:
            self._error(400, "invalid_name", "音色名称无效：请使用中文、字母、数字、下划线或连字符（1–24 个字符）")
            return
        created_ms = _next_created_ms(st)
        created_at = _iso_utc_ms(created_ms)
        display_filename = source_filename or ("upload." + (ext or "bin"))
        meta = {
            "id": voice_id,
            "name": voice_id,
            "builtin": False,
            "createdAt": created_at,
            "durationSec": round(duration, 3),
            "sourceFilename": display_filename,
            "refText": ref_text,
            "language": language,
            "engine": ENGINE_NAME,
            "sourceDurationSec": source_duration,
        }
        wav_final = os.path.join(st.voices_dir, voice_id + ".wav")
        json_final = os.path.join(st.voices_dir, voice_id + ".json")
        tmp_wav = os.path.join(st.voices_dir, f".{voice_id}.{os.getpid()}.wav.tmp")
        tmp_json = os.path.join(st.voices_dir, f".{voice_id}.{os.getpid()}.json.tmp")
        try:
            shutil.copyfile(decoded_path, tmp_wav)
            with open(tmp_json, "w", encoding="utf-8") as fh:
                json.dump(meta, fh, ensure_ascii=False, indent=2)
                fh.write("\n")
            os.replace(tmp_wav, wav_final)
            os.replace(tmp_json, json_final)
        except OSError as exc:
            log.error(f"voice create: failed writing {voice_id!r} into {st.voices_dir}: {exc!r}")
            for pth in (tmp_wav, tmp_json, wav_final, json_final):
                try:
                    if os.path.exists(pth):
                        os.remove(pth)
                except OSError:
                    pass
            self._error(500, "voice_store_failed", "保存音色失败：服务端写入文件出错")
            return

        profile = {
            "id": voice_id, "name": voice_id, "builtin": False,
            "refAudio": wav_final, "wavPath": wav_final, "jsonPath": json_final,
            "refText": ref_text, "language": language, "hasRefText": bool(ref_text.strip()),
            "durationSec": round(duration, 3), "createdAt": created_at,
            "sourceFilename": display_filename, "sourceDurationSec": source_duration,
        }
        prev_active = st.active_voice
        prev_profile = st.voices.get(prev_active) or st.voices[st.args.voice_name]

        # 5) Trial extraction with the real engine path: set_voice(wav, refText or "").
        ok_new, dt_new = _apply_stream_voice(st, profile)
        if not ok_new:
            for pth in (wav_final, json_final):
                try:
                    if os.path.exists(pth):
                        os.remove(pth)
                except OSError as exc:
                    log.warning(f"voice create: cleanup of rejected voice file failed: {exc!r}")
            ok_back, dt_back = _apply_stream_voice(st, prev_profile)  # defensive: keep stream == active
            log.warning(
                f"voice create rejected by engine: id={voice_id!r} duration={duration:.3f}s "
                f"trial={dt_new:.2f}s restore_prev={ok_back} ({dt_back:.2f}s); files removed"
            )
            if not ok_back:
                log.error(f"voice create: could not re-apply previous voice {prev_active!r}")
            self._error(422, "reference_rejected",
                        "该音频无法用于音色克隆：未能提取有效的说话人特征，请换一段 5–15 秒清晰人声")
            return

        # 6) Register, then put the previously active voice back so other requests are undisturbed.
        st.voices[voice_id] = profile
        ok_restore, dt_restore = _apply_stream_voice(st, prev_profile)
        if ok_restore:
            active_now = prev_active
        else:
            log.error(f"voice create: restored {prev_active!r} failed after creating {voice_id!r}; "
                      f"keeping {voice_id!r} as the active voice")
            st.active_voice = voice_id
            active_now = voice_id
        _refresh_voices_view(st)
        total = time.monotonic() - t_start
        log.info(
            f"voice created id={voice_id!r} chars={len(name)} bytes={upload_bytes} fmt={ext or 'bin'} "
            f"duration={duration:.3f}s sourceDuration={source_duration}s upload={t_upload - t_start:.2f}s "
            f"decode={t_decode - t_upload:.2f}s trial={dt_new:.2f}s restore={dt_restore:.2f}s "
            f"total={total:.2f}s active={active_now!r}"
        )
        active, voices = st.voices_view
        self._send_json(201, {
            "ok": True,
            "voice": _public_voice(profile, detail=True),
            "voices": [dict(v) for v in voices],
            "activeVoice": active,
        })

    def _handle_voice_delete(self, raw_id):
        st = self.state
        log = st.log
        raw_len = self.headers.get("Content-Length")
        if raw_len is not None:
            try:
                if int(raw_len) > MAX_BODY_BYTES:
                    self._error(413, "payload_too_large", f"request body exceeds {MAX_BODY_BYTES} bytes")
                    return
            except ValueError:
                self._error(400, "invalid_content_length", "Content-Length must be an integer")
                return
        self._discard_body()
        if st.broken:
            self._error(503, "engine_broken", "engine is in a failed state; restart the sidecar")
            return
        if st.stop_event.is_set():
            self._error(503, "shutting_down", "server is shutting down")
            return
        try:
            vid = unquote(raw_id, encoding="utf-8", errors="strict")
        except UnicodeDecodeError:
            self._error(404, "voice_not_found", "未知音色")
            return
        # Never accept path-like ids; real lookups only use the in-memory registry.
        if (not vid or vid in (".", "..") or len(vid) > 200
                or any(ch in vid for ch in ("/", "\\", "\x00")) or any(ord(ch) < 0x20 for ch in vid)):
            self._error(404, "voice_not_found", "未知音色")
            return
        builtin_id = st.args.voice_name
        if vid == builtin_id:
            self._error(403, "builtin_voice", "内置音色不可删除")
            return
        _, snapshot = st.voices_view
        if vid not in {v["id"] for v in snapshot}:
            self._error(404, "voice_not_found", f"未知音色：{_preview(vid, 40)}")
            return

        while True:
            if st.stop_event.is_set():
                self._error(503, "shutting_down", "server is shutting down")
                return
            if st.synth_lock.acquire(timeout=0.1):
                break
            if _peer_gone(self.connection):
                log.info("voice delete: client disconnected while queued; request dropped")
                self.close_connection = True
                return
        try:
            profile = st.voices.get(vid)
            if profile is None:
                self._error(404, "voice_not_found", f"未知音色：{_preview(vid, 40)}")
                return
            if profile.get("builtin"):
                self._error(403, "builtin_voice", "内置音色不可删除")
                return
            switched = None
            if st.active_voice == vid:
                builtin_profile = st.voices[builtin_id]
                t_sw = time.monotonic()
                ok, dt_sw = _apply_stream_voice(st, builtin_profile)
                if not ok:
                    log.error(f"voice delete: switching back to builtin {builtin_id!r} failed; keeping {vid!r}")
                    self._error(500, "voice_switch_failed", "删除前切回内置音色失败，请重试")
                    return
                st.active_voice = builtin_id
                switched = time.monotonic() - t_sw
            st.voices.pop(vid, None)
            _refresh_voices_view(st)
            removed = []
            for pth in (profile.get("wavPath"), profile.get("jsonPath")):
                if not pth:
                    continue
                try:
                    if os.path.exists(pth):
                        os.remove(pth)
                        removed.append(os.path.basename(pth))
                except OSError as exc:
                    log.warning(f"voice delete: could not remove {pth!r}: {exc!r}")
            active, voices = st.voices_view
            log.info(
                f"voice deleted id={_preview(vid, 60)!r} removed={removed} "
                f"switched_to_builtin={'yes' if switched is not None else 'no'}"
                + (f" switch={switched:.2f}s" if switched is not None else "")
            )
            self._send_json(200, {
                "ok": True,
                "deleted": vid,
                "voices": [dict(v) for v in voices],
                "activeVoice": active,
            })
        finally:
            st.synth_lock.release()

    def _handle_synthesize(self):
        st = self.state
        log = st.log
        if st.broken:
            self._error(503, "engine_broken", "engine is in a failed state; restart the sidecar")
            return
        if st.stop_event.is_set():
            self._error(503, "shutting_down", "server is shutting down")
            return

        if self.headers.get("Transfer-Encoding"):
            self._error(501, "not_implemented", "chunked request bodies are not supported; send Content-Length")
            return
        raw_len = self.headers.get("Content-Length")
        if raw_len is None:
            self._error(411, "length_required", "Content-Length is required")
            return
        try:
            length = int(raw_len)
        except ValueError:
            self._error(400, "invalid_content_length", "Content-Length must be an integer")
            return
        if length < 0:
            self._error(400, "invalid_content_length", "Content-Length must not be negative")
            return
        if length > MAX_BODY_BYTES:
            self._error(413, "payload_too_large", f"request body exceeds {MAX_BODY_BYTES} bytes")
            return
        if length == 0:
            self._error(400, "invalid_json", "request body is empty")
            return

        # Read the whole (bounded) body before any further validation so that
        # an error response never races an unread request body on close.
        raw = self.rfile.read(length)
        if len(raw) < length:
            self._error(400, "incomplete_body", "request body ended early")
            return

        ctype = self.headers.get("Content-Type")
        if ctype:
            media = ctype.split(";", 1)[0].strip().lower()
            if media != "application/json":
                self._error(415, "unsupported_media_type", "Content-Type must be application/json")
                return
        try:
            obj = json.loads(raw.decode("utf-8-sig"))
        except (UnicodeDecodeError, json.JSONDecodeError) as exc:
            self._error(400, "invalid_json", f"invalid JSON body: {str(exc)[:160]}")
            return
        if not isinstance(obj, dict):
            self._error(400, "invalid_request", "JSON body must be an object")
            return

        text = obj.get("text")
        if not isinstance(text, str):
            self._error(400, "invalid_text", "'text' must be a string")
            return
        if not text.strip():
            self._error(400, "empty_text", "'text' must not be empty")
            return
        if len(text) > st.args.max_chars:
            self._error(
                413, "text_too_long",
                f"'text' has {len(text)} characters; the limit is {st.args.max_chars}",
            )
            return

        requested_voice = obj.get("voice")
        if requested_voice is not None:
            if not isinstance(requested_voice, str):
                self._error(400, "invalid_voice", "'voice' must be a string")
                return
            requested_voice = requested_voice.strip()
            if _resolve_voice_id(st, requested_voice) is None:
                available = ", ".join(v["id"] for v in st.voices_view[1])
                self._error(400, "voice_not_found", f"unknown voice; available: [{available}]")
                return

        language = obj.get("language")
        if language is None:
            language = st.args.language
        elif not isinstance(language, str):
            self._error(400, "unsupported_language", "'language' must be a string")
            return
        if language.strip().lower() not in st.language_map:
            self._error(
                400, "unsupported_language",
                "supported languages: " + ", ".join(sorted(st.language_map)),
            )
            return
        language = language.strip()

        # Reading mode ("skip"): drop paired bracketed text before it reaches the
        # engine. "include" leaves the validated text byte-for-byte untouched.
        # The mode is snapshotted here (independent of synth_lock); a voice that
        # is requested explicitly is still validated / switched below as usual.
        raw_chars = len(text)
        mode = st.reading_mode if st.reading_mode in READING_MODES else DEFAULT_READING_MODE
        if mode == "skip":
            text = strip_parenthetical(text)

        # Single synthesis slot: wait for the previous request, but stop waiting
        # if our own client has gone away or the process is shutting down.
        while True:
            if st.stop_event.is_set():
                self._error(503, "shutting_down", "server is shutting down")
                return
            if st.synth_lock.acquire(timeout=0.1):
                break
            if _peer_gone(self.connection):
                log.info(f"client disconnected while queued (chars={len(text)}); request dropped")
                self.close_connection = True
                return
        try:
            if not st.engine_enabled or st.engine is None or st.broken:
                self._error(503, "model_disabled", "本地语音模型已关闭，请右键喇叭重新开启模型")
                return
            self._run_synthesis(text, requested_voice, language, mode, raw_chars)
        finally:
            st.synth_lock.release()

    # -- streaming synthesis ------------------------------------------------

    def _run_synthesis(self, text, requested_voice, language, mode=DEFAULT_READING_MODE, raw_chars=None):
        st = self.state
        log = st.log
        if raw_chars is None:
            raw_chars = len(text)
        # Caller holds synth_lock, so the registry and the stream cannot change here.
        voice_id = _resolve_voice_id(st, requested_voice) if requested_voice is not None else st.active_voice
        if voice_id is None or voice_id not in st.voices:
            available = ", ".join(v["id"] for v in st.voices.values())
            self._error(400, "voice_not_found", f"unknown voice; available: [{available}]")
            return
        profile = st.voices[voice_id]
        switch_note = ""
        active_before = st.active_voice
        if voice_id != active_before:
            ok, sw_secs = _apply_stream_voice(st, profile)
            if not ok:
                log.error(f"voice switch failed: {active_before!r} -> {voice_id!r} ({sw_secs:.2f}s)")
                self._error(500, "voice_switch_failed", f"切换到音色 {voice_id} 失败，请重试或换一个音色")
                return
            st.active_voice = voice_id
            _refresh_voices_view(st)
            switch_note = f" switch={sw_secs:.2f}s"
            log.info(f"voice switched: {active_before!r} -> {voice_id!r} in {sw_secs:.2f}s")
        zero_shot = not bool((profile.get("refText") or "").strip())

        # "skip" mode may leave nothing pronounceable (only whitespace, punctuation
        # or symbols). Do not touch the engine: answer with a valid, empty chunked
        # 200 stream so the Provider treats this segment as success with zero frames.
        if mode == "skip" and not _has_readable_text(text):
            task_id = st.new_task_id()
            t_empty = time.monotonic()
            log.info(
                f"synth#{task_id} skip-empty mode=skip voice={voice_id} zero_shot={zero_shot} "
                f"raw_chars={raw_chars} chars={len(text)} lang={language} preview=''{switch_note}"
            )
            result = "sent"
            try:
                self.send_response(200)
                self.send_header("Content-Type", f"audio/L16; rate={SAMPLE_RATE}; channels=1")
                self.send_header("Transfer-Encoding", "chunked")
                self.send_header("Cache-Control", "no-store")
                self.send_header("Connection", "close")
                self._send_cors_headers()
                self.end_headers()
                self._stream_started = True
                self.close_connection = True
                self.wfile.write(b"0\r\n\r\n")
                self.wfile.flush()
            except OSError as exc:
                self.close_connection = True
                result = f"client_gone ({type(exc).__name__})"
            log.info(
                f"synth#{task_id} skip-empty end result={result} mode=skip voice={voice_id} "
                f"raw_chars={raw_chars} pcm_sent=0 chunks=0 total={time.monotonic() - t_empty:.3f}s"
            )
            return

        task_id = st.new_task_id()
        task = SynthTask(task_id, text, language, voice_id, zero_shot=zero_shot)
        worker = threading.Thread(
            target=_generate, args=(st, task, _make_cfg(st)),
            name=f"tts-gen-{task_id}", daemon=True,
        )
        # Start timing from the moment we own the synthesis slot.
        task.t_start = time.monotonic()
        log.info(
            f"synth#{task_id} start chars={len(text)} raw_chars={raw_chars} mode={mode} "
            f"voice={voice_id} zero_shot={zero_shot} "
            f"lang={language} preview={_preview(text, 20)!r}{switch_note}"
        )
        worker.start()

        conn = self.connection
        q = task.queue
        headers_sent = False
        pcm_sent = 0
        chunks = 0
        first_byte_t = None
        outcome = "done"
        detail = None
        terminal = None

        while True:
            try:
                kind, payload = q.get(timeout=0.1)
            except queue.Empty:
                if _peer_gone(conn):
                    task.cancel.set()
                    outcome = "client_gone"
                    detail = "peer closed"
                    break
                if st.stop_event.is_set():
                    task.cancel.set()
                    outcome = "shutdown"
                    detail = "server shutdown"
                    break
                continue

            if kind == "audio":
                data = payload
                if not data:
                    continue
                if not headers_sent:
                    try:
                        self.send_response(200)
                        self.send_header("Content-Type", f"audio/L16; rate={SAMPLE_RATE}; channels=1")
                        self.send_header("Transfer-Encoding", "chunked")
                        self.send_header("Cache-Control", "no-store")
                        self.send_header("Connection", "close")
                        self._send_cors_headers()
                        self.end_headers()
                    except OSError as exc:
                        task.cancel.set()
                        outcome = "client_gone"
                        detail = f"header write failed: {type(exc).__name__}"
                        break
                    self.close_connection = True
                    self._stream_started = True
                    headers_sent = True
                try:
                    self.wfile.write(b"%x\r\n" % len(data))
                    self.wfile.write(data)
                    self.wfile.write(b"\r\n")
                    self.wfile.flush()
                except OSError as exc:
                    task.cancel.set()
                    outcome = "client_gone"
                    detail = f"write failed: {type(exc).__name__}"
                    break
                if first_byte_t is None:
                    first_byte_t = time.monotonic()
                    task.first_audio_t = first_byte_t
                pcm_sent += len(data)
                chunks += 1
            elif kind == "done":
                outcome = "done"
                terminal = payload
                break
            elif kind == "cancelled":
                outcome = "cancelled"
                terminal = payload
                break
            elif kind == "error":
                outcome = "error"
                terminal = payload
                break

        # The worker clears decoder sessions in its finally block; wait for it
        # so the stream is safe to reuse before the lock is released.
        worker.join(timeout=30.0)
        if worker.is_alive():
            st.broken = True
            log.error(f"synth#{task_id} generator thread did not stop within 30s; marking engine broken")

        total = time.monotonic() - task.t_start
        audio_sec = pcm_sent / 2 / SAMPLE_RATE

        if outcome == "done":
            if not headers_sent:
                outcome = "empty"
                detail = "engine produced no audio"
                try:
                    self._error(500, "empty_audio", "synthesis produced no audio")
                except OSError:
                    pass
            else:
                try:
                    self.wfile.write(b"0\r\n\r\n")
                    self.wfile.flush()
                except OSError as exc:
                    outcome = "client_gone"
                    detail = f"terminal write failed: {type(exc).__name__}"
        elif outcome in ("client_gone", "cancelled", "shutdown"):
            # Client is gone: nothing can be delivered. If the stream already
            # started and we stopped for another reason, closing without the
            # terminal chunk tells the client the stream was cut short.
            if not headers_sent and outcome in ("cancelled", "shutdown"):
                try:
                    self._error(503, "cancelled", f"synthesis cancelled ({detail or outcome})")
                except OSError:
                    pass
        elif outcome == "error":
            if not headers_sent:
                try:
                    self._error(500, "synthesis_failed", str(terminal or "synthesis failed")[:200])
                except OSError:
                    pass
            else:
                # Deliberately no terminating chunk: the body is incomplete.
                log.error(f"synth#{task_id} failed after {pcm_sent} bytes were sent; closing truncated")
        self.close_connection = True

        first_rel = f"{(first_byte_t - task.t_start):.3f}s" if first_byte_t is not None else "n/a"
        rtf = f"{total / audio_sec:.3f}" if audio_sec > 0 else "n/a"
        log.info(
            f"synth#{task_id} end outcome={outcome} voice={voice_id} zero_shot={zero_shot} "
            f"mode={mode} raw_chars={raw_chars} chars={len(text)} chunks={chunks} "
            f"pcm_sent={pcm_sent} pcm_generated={task.sent_bytes} audio={audio_sec:.2f}s "
            f"first_audio={first_rel} total={total:.2f}s rtf={rtf}"
            + (f" switch={switch_note.strip().split('=')[-1]}" if switch_note else "")
            + (f" detail={detail!r}" if detail else "")
        )


# ---------------------------------------------------------------------------
# CLI / startup
# ---------------------------------------------------------------------------

def parse_args(argv=None):
    p = argparse.ArgumentParser(
        prog="tts_sidecar.py",
        description="Qwen3-TTS GGUF local read-aloud sidecar (loopback HTTP, chunked s16le PCM).",
    )
    p.add_argument("--project-dir", default=DEFAULT_PROJECT_DIR,
                   help="inference project dir containing the qwen3_tts_gguf package (default: eval repo)")
    p.add_argument("--model-dir", default="model-base",
                   help="model directory, relative to --project-dir or absolute (default: model-base)")
    p.add_argument("--ref-audio", default=DEFAULT_REF_AUDIO,
                   help="reference audio (wav/mp3/...) or voice anchor .json")
    p.add_argument("--ref-text", default="",
                   help="transcript of the reference audio; empty = zero-shot x-vector only (default)")
    p.add_argument("--voice-name", default="gemini", help="voice id exposed through the API (default: gemini)")
    p.add_argument("--voices-dir", default=DEFAULT_VOICES_DIR,
                   help="directory for custom voices (<id>.wav + <id>.json); created if missing "
                        "(default: dsh-tts-analysis\\gguf_voices)")
    p.add_argument("--ffmpeg", default="",
                   help="ffmpeg executable used to decode uploaded voices "
                        "(default: <project-dir>\\vendor\\ffmpeg\\bin\\ffmpeg.exe, else PATH)")
    p.add_argument("--cors-origin", action="append", default=None, metavar="ORIGIN",
                   help="extra exact Origin allowed for CORS (repeatable); loopback http(s) origins are always allowed")
    p.add_argument("--host", default="127.0.0.1", help="bind address (default: 127.0.0.1)")
    p.add_argument("--port", type=int, default=8898, help="listen port (default: 8898)")
    p.add_argument("--onnx-provider", default="CUDA", help="ONNX Runtime provider: CUDA/CPU/... (default: CUDA)")
    p.add_argument("--n-ctx", type=int, default=2048, help="talker context size (default: 2048)")
    p.add_argument("--language", default="Chinese", help="default language (default: Chinese)")
    p.add_argument("--temperature", type=float, default=0.9)
    p.add_argument("--top-p", type=float, default=1.0)
    p.add_argument("--top-k", type=int, default=50)
    p.add_argument("--sub-temperature", type=float, default=0.9)
    p.add_argument("--sub-top-p", type=float, default=1.0)
    p.add_argument("--sub-top-k", type=int, default=50)
    p.add_argument("--seed", type=int, default=42)
    p.add_argument("--sub-seed", type=int, default=45)
    p.add_argument("--max-steps", type=int, default=1024, help="max codec frames per request (default: 1024)")
    p.add_argument("--max-chars", type=int, default=2000, help="max characters accepted per request (default: 2000)")
    p.add_argument("--log-file", default=None, help="optional additional log file (appended)")
    p.add_argument("--parent-pid", type=int, default=None,
                   help="exit when this process disappears (checked every 2s)")
    p.add_argument("--owner-pid", type=int, default=None,
                   help="optional desktop owner process; exiting when either it or --parent-pid disappears")
    p.add_argument("--warmup", dest="warmup", action="store_true", default=True,
                   help="run one short synthesis before listening (default)")
    p.add_argument("--no-warmup", dest="warmup", action="store_false", help="skip warmup synthesis")
    p.add_argument("--model-enabled", dest="model_enabled", action="store_true", default=None,
                   help="override the saved model autostart preference for this run")
    p.add_argument("--no-model-enabled", dest="model_enabled", action="store_false",
                   help="override the saved model autostart preference with disabled for this run")
    p.add_argument("--allow-non-loopback", action="store_true", default=False,
                   help="explicitly allow binding a non-loopback address (the API has no authentication)")
    p.add_argument("--debug", action="store_true", default=False, help="verbose per-request HTTP logging")
    return p.parse_args(argv)


def _is_loopback_host(host):
    if host.strip().lower() == "localhost":
        return True
    try:
        return ipaddress.ip_address(host.strip()).is_loopback
    except ValueError:
        return False


def _resolve_ref(ref_audio, project_dir):
    path = os.path.expanduser(ref_audio)
    if not os.path.isabs(path):
        here = os.path.abspath(path)
        if os.path.exists(here):
            path = here
        else:
            path = os.path.join(project_dir, path)
    return os.path.normpath(os.path.abspath(path))


def _validate_args(args):
    if not (1 <= args.port <= 65535):
        raise StartupError(f"--port {args.port} is out of range 1..65535")
    if args.max_chars < 1:
        raise StartupError("--max-chars must be >= 1")
    if args.max_steps < 1:
        raise StartupError("--max-steps must be >= 1")
    if args.n_ctx < 256:
        raise StartupError("--n-ctx must be >= 256")
    if not _is_loopback_host(args.host) and not args.allow_non_loopback:
        raise StartupError(
            f"refusing to bind non-loopback host {args.host!r}: the API has no authentication. "
            "Pass --allow-non-loopback to override explicitly."
        )
    if args.parent_pid is not None and args.parent_pid == os.getpid():
        raise StartupError("--parent-pid must not be the sidecar's own pid")
    if args.owner_pid is not None and args.owner_pid == os.getpid():
        raise StartupError("--owner-pid must not be the sidecar's own pid")
    args.voice_name = (args.voice_name or "").strip()
    if not args.voice_name:
        raise StartupError("--voice-name must not be empty")
    if not (args.voices_dir or "").strip():
        raise StartupError("--voices-dir must not be empty")
    for origin in (args.cors_origin or []):
        if not isinstance(origin, str) or not origin or any(ord(ch) < 0x21 or ord(ch) > 0x7e for ch in origin):
            raise StartupError(
                f"--cors-origin must be a single exact origin without whitespace/control characters: {origin!r}"
            )


def _reconfigure_stdio():
    for stream in (sys.stdout, sys.stderr):
        try:
            if stream is not None and hasattr(stream, "reconfigure"):
                stream.reconfigure(encoding="utf-8", errors="replace")
        except Exception:  # noqa: BLE001
            pass


def main(argv=None):
    args = parse_args(argv)
    log = SidecarLog(args.log_file, debug=args.debug)
    state = SidecarState(args, log)
    exit_code = 1
    server = None
    serve_thread = None
    t_all = time.monotonic()
    try:
        _validate_args(args)

        project_dir = os.path.abspath(os.path.expanduser(args.project_dir))
        if not os.path.isdir(project_dir):
            raise StartupError(f"--project-dir does not exist or is not a directory: {project_dir}")
        model_dir = args.model_dir if os.path.isabs(args.model_dir) else os.path.join(project_dir, args.model_dir)
        model_dir = os.path.normpath(os.path.abspath(model_dir))
        if not os.path.isdir(model_dir):
            raise StartupError(f"model directory not found: {model_dir}")
        missing = [name for name in MODEL_FILES if not os.path.isfile(os.path.join(model_dir, name))]
        if missing:
            raise StartupError(f"model directory {model_dir} is missing required files: {missing}")

        ref_audio = _resolve_ref(args.ref_audio, project_dir)
        if not os.path.isfile(ref_audio):
            raise StartupError(f"reference audio not found: {ref_audio}")
        ext = os.path.splitext(ref_audio)[1].lower()
        if ext != ".json" and ext not in AUDIO_EXTS:
            raise StartupError(f"unsupported --ref-audio type {ext!r}; expected one of {sorted(AUDIO_EXTS)} or .json")

        voices_dir = os.path.abspath(os.path.expanduser(args.voices_dir))
        try:
            os.makedirs(voices_dir, exist_ok=True)
        except OSError as exc:
            raise StartupError(f"cannot create --voices-dir {voices_dir}: {exc}") from exc
        if not os.path.isdir(voices_dir):
            raise StartupError(f"--voices-dir is not a directory: {voices_dir}")
        probe_path = None
        try:
            fd, probe_path = tempfile.mkstemp(prefix=".write_probe_", dir=voices_dir)
            os.close(fd)
        except OSError as exc:
            raise StartupError(f"--voices-dir is not writable: {voices_dir} ({exc})") from exc
        finally:
            if probe_path:
                try:
                    os.remove(probe_path)
                except OSError:
                    pass
        ffmpeg_path = _resolve_ffmpeg(args.ffmpeg, project_dir)
        state.model_dir = model_dir
        state.ref_audio = ref_audio
        state.voices_dir = voices_dir
        state.ffmpeg_path = ffmpeg_path
        state.reading_mode_path = _reading_mode_path(voices_dir)
        state.reading_mode = load_reading_mode(state.reading_mode_path, log)
        log.info(f"reading mode loaded: {state.reading_mode!r} from {state.reading_mode_path}")
        state.model_autostart_path = _model_autostart_path(voices_dir)
        state.model_autostart = load_model_autostart(state.model_autostart_path, log)
        if args.model_enabled is None:
            args.model_enabled = state.model_autostart
        state.engine_enabled = args.model_enabled
        log.info(
            f"model autostart loaded: {state.model_autostart} from {state.model_autostart_path}; "
            f"startup model enabled={args.model_enabled}"
        )
        if not ffmpeg_path:
            log.warning(
                f"ffmpeg not found (--ffmpeg {args.ffmpeg!r}, project vendor dir and PATH checked); "
                "POST /voices will answer 500 ffmpeg_unavailable until ffmpeg is available"
            )

        # Must be set before onnxruntime / numpy native libraries load.
        os.environ.setdefault("KMP_DUPLICATE_LIB_OK", "TRUE")
        os.environ.setdefault("PYTHONIOENCODING", "utf-8")
        _reconfigure_stdio()

        os.chdir(project_dir)
        if project_dir not in sys.path:
            sys.path.insert(0, project_dir)

        log.info(
            f"sidecar starting pid={os.getpid()} host={args.host} port={args.port} "
            f"project_dir={project_dir} model_dir={model_dir} ref_audio={ref_audio} "
            f"voice={args.voice_name} provider={args.onnx_provider} n_ctx={args.n_ctx} "
            f"warmup={args.warmup} parent_pid={args.parent_pid} voices_dir={voices_dir} "
            f"ffmpeg={ffmpeg_path} cors_extra={args.cors_origin or []} reading_mode={state.reading_mode}"
        )

        try:
            import numpy as np
            from qwen3_tts_gguf.inference import TTSEngine, TTSConfig
            from qwen3_tts_gguf.inference.schema.constants import LANGUAGE_MAP
        except Exception as exc:  # noqa: BLE001
            raise StartupError(f"cannot import the inference package from {project_dir}: {exc!r}") from exc

        state.np = np
        state.TTSEngine = TTSEngine
        state.TTSConfig = TTSConfig
        state.language_map = dict(LANGUAGE_MAP)
        if args.language.strip().lower() not in state.language_map:
            raise StartupError(
                f"--language {args.language!r} is not supported; choose from {sorted(state.language_map)}"
            )

        builtin_profile = {
            "id": args.voice_name, "name": "Gemini" if args.voice_name.lower() == "gemini" else args.voice_name,
            "builtin": True,
            "refAudio": ref_audio, "refText": args.ref_text or "", "language": args.language,
            "hasRefText": bool((args.ref_text or "").strip()),
            "durationSec": None, "createdAt": None,
        }
        _init_voice_registry(state, builtin_profile)

        if args.model_enabled:
            t_engine = time.monotonic()
            try:
                engine = TTSEngine(
                    model_dir=model_dir,
                    onnx_provider=args.onnx_provider,
                    llm_use_gpu=True,
                    subprocess_decoder=False,
                    verbose=False,
                )
            except Exception as exc:  # noqa: BLE001
                log.error("engine construction raised:\n" + traceback.format_exc())
                raise StartupError(f"TTSEngine construction failed: {exc!r}") from exc
            if not engine:
                raise StartupError(
                    "TTSEngine initialization failed (engine.ready is False); "
                    f"see {os.path.join(project_dir, 'log', 'latest.log')}"
                )
            state.engine = engine
            log.info(f"engine loaded in {time.monotonic() - t_engine:.2f}s")

            t_stream = time.monotonic()
            stream = engine.create_stream(n_ctx=args.n_ctx)
            if stream is None:
                raise StartupError("engine.create_stream() returned None")
            state.stream = stream
            log.info(f"stream created in {time.monotonic() - t_stream:.2f}s")

            t_voice = time.monotonic()
            try:
                ok = stream.set_voice(ref_audio, args.ref_text)
            except Exception as exc:  # noqa: BLE001
                log.error("set_voice raised:\n" + traceback.format_exc())
                raise StartupError(f"set_voice raised for {ref_audio}: {exc!r}") from exc
            if not ok or getattr(stream, "voice", None) is None:
                raise StartupError(
                    f"set_voice failed for {ref_audio} "
                    f"(see {os.path.join(project_dir, 'log', 'latest.log')})"
                )
            log.info(f"voice anchor ready in {time.monotonic() - t_voice:.2f}s")

            _install_decoder_wrapper(state)

            if args.warmup:
                t_warm = time.monotonic()
                _run_warmup(state)
                log.info(f"warmup finished in {time.monotonic() - t_warm:.2f}s")
            else:
                log.info("warmup skipped (--no-warmup)")
        else:
            log.info("model disabled at startup; sidecar HTTP service remains online")

        parent_identity = None
        if args.parent_pid is not None:
            parent_identity = _parent_identity(args.parent_pid)
        owner_identity = None
        if args.owner_pid is not None and args.owner_pid != args.parent_pid:
            try:
                owner_identity = _parent_identity(args.owner_pid)
            except StartupError:
                log.warning(f"owner watchdog disabled: pid {args.owner_pid} is not running")
                owner_identity = None

        try:
            server = SidecarHTTPServer((args.host, args.port), SidecarHandler, state)
        except OSError as exc:
            raise StartupError(f"cannot bind http://{args.host}:{args.port}: {exc}") from exc
        server.state = state

        _install_signal_handlers(state)

        state.ready = True
        state.ready_at = time.time()
        serve_thread = threading.Thread(
            target=server.serve_forever, kwargs={"poll_interval": 0.25},
            name="tts-http", daemon=True,
        )
        serve_thread.start()
        if args.parent_pid is not None:
            threading.Thread(
                target=_parent_watchdog, args=(state, args.parent_pid, parent_identity, "parent"),
                name="tts-parent-watchdog", daemon=True,
            ).start()
        if owner_identity is not None:
            threading.Thread(
                target=_parent_watchdog, args=(state, args.owner_pid, owner_identity, "owner"),
                name="tts-owner-watchdog", daemon=True,
            ).start()
        log.info(
            f"listening on http://{args.host}:{args.port} "
            f"(pid={os.getpid()}, startup={time.monotonic() - t_all:.2f}s)"
        )

        while not state.stop_event.wait(0.5):
            pass
        log.info(f"shutdown requested: {state.stop_reason}")

        server.shutdown()
        server.server_close()
        serve_thread.join(timeout=5.0)

        task = state.active_task
        if task is not None:
            task.cancel.set()
        if state.synth_lock.acquire(timeout=8.0):
            state.synth_lock.release()
        else:
            log.warning("synthesis still running 8s after shutdown request; exiting anyway")
        exit_code = 0
    except StartupError as exc:
        log.error(f"STARTUP FAILED: {exc}")
        exit_code = 1
    except KeyboardInterrupt:
        log.info("interrupted")
        exit_code = 0
    except Exception as exc:  # noqa: BLE001
        log.error(f"FATAL: {exc!r}\n{traceback.format_exc()}")
        exit_code = 1
    finally:
        state.ready = False
        if server is not None:
            try:
                if serve_thread is not None and serve_thread.is_alive():
                    server.shutdown()
                server.server_close()
            except Exception:  # noqa: BLE001
                pass
        if state.engine is not None or state.stream is not None:
            try:
                _unload_engine(state)
            except Exception as exc:  # noqa: BLE001
                log.warning(f"engine unload during shutdown failed: {exc!r}")
        log.info(f"sidecar exiting code={exit_code}")
        log.close()
    return exit_code


if __name__ == "__main__":
    sys.exit(main())
