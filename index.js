/**
 * dsh-free-tts: local Qwen3-TTS GGUF speech synthesis provider for DSH read-aloud.
 * Registers into ctx.textToSpeech, manages a loopback-only Python sidecar,
 * and relays its raw 24 kHz s16le PCM stream to the read-aloud controller.
 */
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { SpeechSynthesisError } from '@deepseek-ai/dsh-text-to-speech'

const HERE = path.dirname(fileURLToPath(import.meta.url))
export const name = 'dsh-free-tts'
export const inject = ['textToSpeech']

const SAMPLE_RATE = 24_000
const LOG_PREFIX = '[dsh-free-tts]'

const ENV_PATHS = {
  projectDir: 'DSH_FREE_TTS_PROJECT_DIR',
  modelDir: 'DSH_FREE_TTS_MODEL_DIR',
  pythonPath: 'DSH_FREE_TTS_PYTHON',
  refAudio: 'DSH_FREE_TTS_REF_AUDIO',
  refText: 'DSH_FREE_TTS_REF_TEXT',
  voicesDir: 'DSH_FREE_TTS_VOICES_DIR',
  ffmpeg: 'DSH_FREE_TTS_FFMPEG',
  logFile: 'DSH_FREE_TTS_LOG_FILE',
}

const DEFAULTS = {
  providerId: 'deepseek-tts',
  voice: 'gemini',
  language: 'Chinese',
  host: '127.0.0.1',
  port: 8898,
  projectDir: '',
  modelDir: 'model-base',
  pythonPath: '',
  sidecarScript: path.join(HERE, 'sidecar', 'tts_sidecar.py'),
  refAudio: '',
  refText: '',
  voicesDir: '',
  ffmpeg: '',
  logFile: '',
  onnxProvider: 'CUDA',
  nCtx: 2048,
  temperature: 0.9,
  topP: 1.0,
  topK: 50,
  subTemperature: 0.9,
  subTopP: 1.0,
  subTopK: 50,
  seed: 42,
  subSeed: 45,
  maxSteps: 1024,
  maxCharacters: 600,
  autoStart: true,
  modelEnabled: null,
  warmup: true,
  startupTimeoutMs: 60_000,
  restartDelayMs: 3_000,
  healthIntervalMs: 1_000,
}

function log(...args) {
  console.log(LOG_PREFIX, ...args)
}

function warn(...args) {
  console.warn(LOG_PREFIX, ...args)
}

function readLocalOverrides() {
  const candidates = [
    process.env.DSH_FREE_TTS_LOCAL_CONFIG,
    path.join(HERE, 'dsh-free-tts.local.json'),
    path.join(process.cwd(), 'dsh-free-tts.local.json'),
    path.join(process.cwd(), 'dsh-free-tts', 'dsh-free-tts.local.json'),
    process.env.DSH_HOME ? path.join(process.env.DSH_HOME, 'dsh-free-tts.local.json') : '',
    process.env.APPDATA ? path.join(process.env.APPDATA, 'dsh-desktop', 'harness', 'dsh-free-tts.local.json') : '',
    path.join(os.homedir(), 'AppData', 'Roaming', 'dsh-desktop', 'harness', 'dsh-free-tts.local.json'),
  ].filter(Boolean)
  for (const candidate of candidates) {
    try {
      if (!fs.existsSync(candidate)) continue
      const parsed = JSON.parse(fs.readFileSync(candidate, 'utf8'))
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed
    } catch (error) {
      warn(`ignoring unreadable local config ${candidate}: ${error?.message || error}`)
    }
  }
  return {}
}

function resolveConfig(raw) {
  const local = readLocalOverrides()
  const fromEnv = {}
  for (const [key, envName] of Object.entries(ENV_PATHS)) {
    const value = process.env[envName]
    if (typeof value === 'string' && value.length > 0) fromEnv[key] = value
  }
  const cfg = { ...DEFAULTS, ...local, ...fromEnv, ...(raw && typeof raw === 'object' ? raw : {}) }
  const bundledRuntime = path.join(HERE, 'runtime')
  if (!cfg.projectDir && fs.existsSync(path.join(bundledRuntime, 'qwen3_tts_gguf'))) cfg.projectDir = bundledRuntime
  if (!cfg.pythonPath && cfg.projectDir === bundledRuntime) cfg.pythonPath = path.join(bundledRuntime, '.venv', 'Scripts', 'python.exe')
  if (!cfg.refAudio) {
    const bundledRef = path.join(HERE, 'assets', 'voices', 'gemini.wav')
    if (fs.existsSync(bundledRef)) cfg.refAudio = bundledRef
  }
  if (!cfg.voicesDir && cfg.projectDir === bundledRuntime) cfg.voicesDir = path.join(bundledRuntime, 'voices')
  if (!cfg.sidecarScript) cfg.sidecarScript = path.join(HERE, 'sidecar', 'tts_sidecar.py')
  else if (!path.isAbsolute(cfg.sidecarScript)) cfg.sidecarScript = path.resolve(HERE, cfg.sidecarScript)
  if (!cfg.host || (cfg.host !== '127.0.0.1' && cfg.host !== 'localhost' && cfg.host !== '::1')) {
    throw new Error(`dsh-free-tts: host must be loopback, got ${cfg.host}`)
  }
  return cfg
}

export function apply(ctx, rawConfig) {
  const cfg = resolveConfig(rawConfig)
  const baseUrl = `http://${cfg.host}:${cfg.port}`
  const state = {
    stopped: false,
    child: null,
    lastSpawnAttempt: 0,
    lastSpawnPid: null,
    consecutiveSpawnFailures: 0,
    pausedUntil: 0,
    ready: false,
    lastError: '',
    timer: null,
    ticking: false,
    voices: [cfg.voice],
    syncedVoice: '',
    syncingVoice: '',
    sidecarPid: null,
    voiceSyncSeq: 0,
  }
  let availabilityState = { phase: 'failed', message: '正在启动本地 Qwen3-TTS GGUF 语音引擎…' }
  const listeners = new Set()

  const availability = {
    snapshot: () => ({ ...availabilityState }),
    subscribe(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  }

  function notifyRegistry() {
    for (const listener of listeners) {
      try { listener() } catch (error) { warn('availability listener failed:', error?.message || error) }
    }
  }

  function setAvailability(next) {
    const changed = next.phase !== availabilityState.phase
      || (next.phase === 'failed' && next.message !== availabilityState.message)
    if (!changed) return
    availabilityState = next
    notifyRegistry()
  }

  function updateVoices(health) {
    const incoming = Array.isArray(health?.voices)
      ? health.voices.filter((voice) => typeof voice === 'string' && voice.length > 0)
      : []
    if (incoming.length === 0) return
    const current = state.voices
    if (incoming.length === current.length && incoming.every((voice, index) => voice === current[index])) return
    state.voices = [...new Set(incoming)]
    log(`voices updated: ${state.voices.join(', ')}`)
    // TextToSpeech.snapshot() spreads provider.info on each observer wake-up, so notifying the
    // registry makes the official voice selector reflect custom voices without re-registering.
    notifyRegistry()
  }

  function healthyPayload(payload) {
    return payload && payload.ok === true && payload.ready === true && payload.engine === 'qwen3-tts-gguf-plus'
  }

  async function syncSelectedVoice(snapshot) {
    let selected = ''
    try {
      const source = snapshot || ctx.textToSpeech.snapshot()
      const provider = Array.isArray(source?.providers)
        ? source.providers.find((item) => item && item.id === cfg.providerId)
        : null
      if (provider && typeof provider.voice === 'string') selected = provider.voice
    } catch (_error) { return }
    if (!selected || selected === state.syncedVoice || selected === state.syncingVoice) return
    const seq = ++state.voiceSyncSeq
    const previousSyncedVoice = state.syncedVoice
    state.syncingVoice = selected
    try {
      const response = await fetch(`${baseUrl}/preferred-voice`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ voice: selected }),
        signal: AbortSignal.timeout(1_500),
      })
      if (!response.ok) return
      const payload = await response.json()
      if (seq === state.voiceSyncSeq && payload && typeof payload.preferredVoice === 'string') {
        state.syncedVoice = payload.preferredVoice
        if (state.syncedVoice !== previousSyncedVoice) {
          log(`DSH selected voice synced to sidecar: ${state.syncedVoice}`)
        }
      }
    } catch (_error) { /* sidecar not ready yet; next snapshot/tick retries */ } finally {
      if (state.syncingVoice === selected) state.syncingVoice = ''
    }
  }

  async function probeHealth(timeoutMs = 1_200) {
    try {
      const response = await fetch(`${baseUrl}/health`, {
        signal: AbortSignal.timeout(timeoutMs),
        headers: { accept: 'application/json' },
      })
      if (!response.ok) {
        try { await response.body?.cancel() } catch (_e) { /* ignore */ }
        return null
      }
      const payload = await response.json()
      return healthyPayload(payload) ? payload : null
    } catch (_error) {
      return null
    }
  }

  function pipeLines(stream, level) {
    if (!stream) return
    stream.setEncoding('utf8')
    let buffer = ''
    const emit = (line) => {
      const text = line.trimEnd()
      if (!text) return
      if (level === 'stderr') warn('sidecar:', text)
      else log('sidecar:', text)
    }
    stream.on('data', (data) => {
      buffer += data
      for (;;) {
        const index = buffer.indexOf('\n')
        if (index < 0) break
        emit(buffer.slice(0, index))
        buffer = buffer.slice(index + 1)
      }
      if (buffer.length > 16_384) { emit(buffer); buffer = '' }
    })
    stream.on('end', () => { if (buffer) emit(buffer) })
    stream.on('error', () => {})
  }

  function missingPathReason() {
    const checks = [
      ['pythonPath', cfg.pythonPath, 'Python 解释器'],
      ['sidecarScript', cfg.sidecarScript, 'sidecar 脚本'],
      ['projectDir', cfg.projectDir, 'GGUF 项目目录'],
      ['refAudio', cfg.refAudio, 'gemini 参考音频'],
    ]
    for (const [key, value, label] of checks) {
      if (!value) return `${key} 未配置（${label}）`
      if (!fs.existsSync(value)) return `${label}不存在：${value}`
    }
    const modelDir = path.isAbsolute(cfg.modelDir) ? cfg.modelDir : path.join(cfg.projectDir, cfg.modelDir)
    if (!fs.existsSync(modelDir)) return `模型目录不存在：${modelDir}`
    return ''
  }

  function spawnSidecar() {
    if (state.stopped || state.child) return
    if (!cfg.autoStart) {
      setAvailability({ phase: 'failed', message: `本地语音引擎未运行（${baseUrl}），且 autoStart=false` })
      return
    }
    const missing = missingPathReason()
    if (missing) {
      warn(`sidecar not started: ${missing}`)
      setAvailability({ phase: 'failed', message: `本地语音引擎无法启动：${missing}` })
      return
    }
    const args = [
      '-u', '-X', 'utf8', cfg.sidecarScript,
      '--project-dir', cfg.projectDir,
      '--model-dir', cfg.modelDir,
      '--ref-audio', cfg.refAudio,
      '--ref-text', cfg.refText || '',
      '--voice-name', cfg.voice,
      '--host', cfg.host,
      '--port', String(cfg.port),
      '--onnx-provider', cfg.onnxProvider,
      '--n-ctx', String(cfg.nCtx),
      '--language', cfg.language,
      '--temperature', String(cfg.temperature),
      '--top-p', String(cfg.topP),
      '--top-k', String(cfg.topK),
      '--sub-temperature', String(cfg.subTemperature),
      '--sub-top-p', String(cfg.subTopP),
      '--sub-top-k', String(cfg.subTopK),
      '--seed', String(cfg.seed),
      '--sub-seed', String(cfg.subSeed),
      '--max-steps', String(cfg.maxSteps),
      '--parent-pid', String(process.pid),
    ]
    if (Number.isInteger(process.ppid) && process.ppid > 0 && process.ppid !== process.pid) {
      args.push('--owner-pid', String(process.ppid))
    }
    if (cfg.voicesDir) args.push('--voices-dir', cfg.voicesDir)
    if (cfg.ffmpeg) args.push('--ffmpeg', cfg.ffmpeg)
    if (cfg.logFile) args.push('--log-file', cfg.logFile)
    args.push(cfg.warmup ? '--warmup' : '--no-warmup')
    if (typeof cfg.modelEnabled === 'boolean') {
      args.push(cfg.modelEnabled ? '--model-enabled' : '--no-model-enabled')
    }

    state.lastSpawnAttempt = Date.now()
    setAvailability({ phase: 'failed', message: '正在启动本地 Qwen3-TTS GGUF 语音引擎…' })
    log(`starting sidecar on ${baseUrl}`)
    let proc
    try {
      proc = spawn(cfg.pythonPath, args, {
        cwd: cfg.projectDir,
        env: {
          ...process.env,
          KMP_DUPLICATE_LIB_OK: 'TRUE',
          PYTHONIOENCODING: 'utf-8',
          PYTHONDONTWRITEBYTECODE: '1',
          HF_HUB_OFFLINE: '1',
          TRANSFORMERS_OFFLINE: '1',
        },
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
    } catch (error) {
      state.consecutiveSpawnFailures += 1
      state.lastError = error?.message || String(error)
      setAvailability({ phase: 'failed', message: `本地语音引擎启动失败：${state.lastError}` })
      warn('spawn failed:', state.lastError)
      return
    }
    state.child = proc
    state.lastSpawnPid = proc.pid ?? null
    pipeLines(proc.stdout, 'stdout')
    pipeLines(proc.stderr, 'stderr')
    proc.on('error', (error) => {
      if (state.child === proc) state.child = null
      state.lastError = error?.message || String(error)
      if (!state.stopped) {
        state.consecutiveSpawnFailures += 1
        if (state.consecutiveSpawnFailures >= 3) state.pausedUntil = Date.now() + 30_000
        setAvailability({ phase: 'failed', message: `本地语音引擎进程错误：${state.lastError}` })
        warn('sidecar process error:', state.lastError)
      }
    })
    proc.on('exit', (code, signal) => {
      if (state.child === proc) state.child = null
      if (state.stopped) return
      const livedMs = Date.now() - state.lastSpawnAttempt
      if (!state.ready || livedMs < 15_000) {
        state.consecutiveSpawnFailures += 1
        if (state.consecutiveSpawnFailures >= 3) state.pausedUntil = Date.now() + 30_000
      }
      state.lastError = `sidecar exited (code=${code}, signal=${signal})`
      setAvailability({ phase: 'failed', message: '本地语音引擎未就绪，正在重试…' })
      warn(state.lastError)
    })
  }

  async function tick() {
    if (state.stopped || state.ticking) return
    state.ticking = true
    try {
      const health = await probeHealth()
      if (state.stopped) return
      if (health) {
        // The same loopback sidecar may be shared by another DSH host. Its
        // preferredVoice is not an acknowledgement of this host's selection:
        // only re-apply once after a replacement sidecar starts, and never let a
        // health poll overwrite syncedVoice (that caused a sync/log every tick).
        const sidecarPid = Number.isInteger(health.pid) ? health.pid : null
        if (state.sidecarPid !== null && sidecarPid !== null && sidecarPid !== state.sidecarPid) {
          state.voiceSyncSeq += 1
          state.syncedVoice = ''
          state.syncingVoice = ''
        }
        if (sidecarPid !== null) state.sidecarPid = sidecarPid
        state.ready = true
        state.consecutiveSpawnFailures = 0
        state.pausedUntil = 0
        state.lastError = ''
        updateVoices(health)
        void syncSelectedVoice()
        setAvailability({ phase: 'ready' })
        return
      }
      state.ready = false
      if (state.child) {
        const runningMs = Date.now() - state.lastSpawnAttempt
        if (runningMs > cfg.startupTimeoutMs) {
          warn(`sidecar did not become ready within ${cfg.startupTimeoutMs} ms; killing pid ${state.lastSpawnPid}`)
          state.lastError = 'startup timeout'
          try { state.child.kill() } catch (_error) { /* ignore */ }
        } else {
          setAvailability({ phase: 'failed', message: '正在加载本地 Qwen3-TTS GGUF 模型…' })
        }
        return
      }
      if (Date.now() < state.pausedUntil) {
        setAvailability({ phase: 'failed', message: `本地语音引擎多次启动失败，稍后重试：${state.lastError || '未知错误'}` })
        return
      }
      if (Date.now() - state.lastSpawnAttempt < cfg.restartDelayMs) return
      spawnSidecar()
    } finally {
      state.ticking = false
    }
  }

  function stop() {
    if (state.stopped) return
    state.stopped = true
    if (state.timer) clearInterval(state.timer)
    state.timer = null
    const child = state.child
    state.child = null
    if (child && state.lastSpawnPid) {
      try { child.kill() } catch (_error) { /* ignore */ }
    }
  }

  async function* synthesize(input, signal) {
    if (signal.aborted) return
    const ready = await probeHealth()
    if (!ready) {
      setAvailability({ phase: 'failed', message: '本地语音引擎正在启动或暂不可用' })
      throw new SpeechSynthesisError('service-unavailable', 'Local Qwen3-TTS GGUF sidecar is not ready')
    }
    let response
    try {
      response = await fetch(`${baseUrl}/synthesize`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/octet-stream' },
        body: JSON.stringify({ text: input.text, voice: input.voice, language: cfg.language }),
        signal,
      })
    } catch (error) {
      if (signal.aborted) return
      const message = error?.cause?.message || error?.message || String(error)
      setAvailability({ phase: 'failed', message: `无法连接本地语音引擎：${message}` })
      throw new SpeechSynthesisError('service-unavailable', `Local Qwen3-TTS GGUF request failed: ${message}`, { cause: error })
    }
    if (!response.ok || !response.body) {
      let detail = ''
      try { detail = (await response.text()).slice(0, 500) } catch (_error) { /* ignore */ }
      if (response.status === 400 || response.status === 413) {
        throw new SpeechSynthesisError('text-rejected', `Local synthesis rejected text (HTTP ${response.status}) ${detail}`.trim())
      }
      if (response.status === 503) {
        throw new SpeechSynthesisError('service-unavailable', `Local synthesis busy/unavailable (HTTP 503) ${detail}`.trim())
      }
      throw new SpeechSynthesisError('service-error', `Local synthesis failed (HTTP ${response.status}) ${detail}`.trim())
    }
    const reader = response.body.getReader()
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        if (signal.aborted) return
        if (value && value.byteLength > 0) yield value
      }
    } catch (error) {
      if (signal.aborted) return
      throw new SpeechSynthesisError('service-error', `Local synthesis stream ended early: ${error?.message || error}`, { cause: error })
    } finally {
      try { await reader.cancel() } catch (_error) { /* ignore */ }
    }
  }

  const info = {
    id: cfg.providerId,
    name: 'Qwen3-TTS GGUF（本地）',
    location: 'host-local',
    audio: { encoding: 'pcm-s16le', sampleRate: SAMPLE_RATE },
    maxCharacters: cfg.maxCharacters,
    get voices() { return [...state.voices] },
  }

  ctx.effect(() => {
    const disposeProvider = ctx.textToSpeech.register({ info, availability, synthesize })
    log(`registered provider id=${cfg.providerId} voice=${cfg.voice} at ${baseUrl} autoStart=${cfg.autoStart}`)
    const voiceObserver = new AbortController()
    void (async () => {
      try {
        for await (const snapshot of ctx.textToSpeech.follow(voiceObserver.signal)) {
          await syncSelectedVoice(snapshot)
        }
      } catch (error) {
        if (!voiceObserver.signal.aborted) warn('selected-voice observer stopped:', error?.message || error)
      }
    })()
    void tick()
    state.timer = setInterval(() => { void tick() }, cfg.healthIntervalMs)
    return async () => {
      voiceObserver.abort()
      stop()
      try { await disposeProvider() } catch (error) { warn('provider dispose failed:', error?.message || error) }
    }
  }, 'dsh-free-tts: provider + sidecar')
}
