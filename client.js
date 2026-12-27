/**
 * dsh-free-tts: local read-aloud client for DeepSeek Harness.
 *
 * - Local Qwen3-TTS GGUF playback through the loopback sidecar, independent of cloud TTS.
 * - Manual and continuous reading, pause/resume, reading all or final prose, bracketed-text
 *   include/skip, custom cloned voices from 5-15 s audio/video, pitch-preserving speed control.
 * - Right-click menu on speaker buttons: model power switch with confirmation, reading mode,
 *   prose scope, continuous mode and 0.5x-2.0x speed slider.
 * - Input-composer status chip is display-only; only real clicks on speaker buttons toggle.
 *
 * Plain browser script loaded by window.__ModuleLoader__. No imports, JSX or build step.
 */
window.__ModuleLoader__.load({
  id: 'dsh-free-tts',
  factory(require) {
    const VOICE_API_BASE = 'http://127.0.0.1:8898'
    const SINGLE_CLICK_DELAY_MS = 230
    const DOUBLE_CLICK_MS = 300
    const PAUSED_LABEL = '已暂停：单击继续，双击结束'
    const PAUSED_HINT = '朗读已暂停 · 单击继续 · 双击结束'
    const UPLOAD_LIMIT_BYTES = 150 * 1024 * 1024
    const VOICE_SWITCH_TIMEOUT_MS = 4000
    const VOICE_SWITCH_INTERVAL_MS = 120
    const NETWORK_ERROR_MESSAGE = '无法连接本地语音服务，请确认朗读功能可用。'
    const STYLE_ID = 'qwen-tts-client-enhancements-style'
    const TRIGGER_SELECTOR = 'button[data-qwen-voice-manager="trigger"]'
    const MODAL_SCOPE_SELECTOR = '[data-qwen-voice-modal]'
    const FILE_ACCEPT = 'audio/*,video/*,.wav,.mp3,.flac,.m4a,.aac,.ogg,.opus,.mp4,.mov,.mkv,.webm,.avi'
    const EMPTY_FILE_META = '尚未选择文件（建议约 5–15 秒，文件不超过 150 MB）'
    const LOG_PREFIX = '[dsh-free-tts:client]'
    const READING_MODE_API_PATH = '/reading-mode'
    const READING_MODE_TIMEOUT_MS = 5000
    const READING_MODE_NOTICE_MS = 2000
    const READING_MENU_MARGIN = 8
    const READING_MENU_FALLBACK_WIDTH = 304
    const READING_MENU_FALLBACK_HEIGHT = 160

    // Module-level cache for instant menu feedback; refreshed from the sidecar
    // on every right-click. Reset when the client effect is disposed.
    let currentReadingMode = 'include'
    let readingModeCacheVersion = 0

    /* ------------------------------------------------------------------ */
    /* Pure helpers and testable controllers.                              */
    /* ------------------------------------------------------------------ */

    function isActivePhase(phase) {
      return phase === 'loading' || phase === 'playing'
    }

    function isElementAttached(element) {
      if (!element) return false
      if (element.isConnected === true) return true
      const owner = element.ownerDocument
      return Boolean(owner && typeof owner.contains === 'function' && owner.contains(element))
    }

    function normalizeAutoSpeed(value) {
      const n = Number(value)
      if (!Number.isFinite(n)) return 1
      return Math.min(2, Math.max(0.5, Math.round(n * 10) / 10))
    }

    // Pitch-preserving time-scale modification (WSOLA). The input is played at its
    // original sample rate; only overlapping analysis windows are skipped/repeated
    // with waveform-similarity alignment, so formants and pitch stay unchanged.
    function wsolaStretchPcm(input, speed) {
      const rate = normalizeAutoSpeed(speed)
      const raw = input instanceof Float32Array ? input : Float32Array.from(input || [])
      if (rate === 1 || raw.length === 0) return raw.slice()
      const N = 1024
      const Hs = N >> 1
      // Keep the similarity search strictly shorter than the distance to the
      // previous frame's natural continuation; otherwise WSOLA collapses back
      // to 1x speed and the tail of the allocated output turns into silence.
      const S = Math.max(8, Math.min(256, Math.floor(Math.abs(Hs - rate * Hs) * 0.45)))
      const pad = 5 * N
      const src = new Float32Array(raw.length + pad)
      src.set(raw)
      const targetLen = Math.max(1, Math.round(raw.length / rate))
      const acc = new Float32Array(targetLen + N + Hs)
      const norm = new Float32Array(acc.length)
      const win = new Float32Array(N)
      for (let i = 0; i < N; i++) win[i] = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / N)
      const maxStart = src.length - N
      const clamp = (v) => v < 0 ? 0 : (v > maxStart ? maxStart : v)
      let prev = -1
      let outPos = 0
      let frame = 0
      while (outPos < targetLen) {
        let best = 0
        if (frame === 0) {
          best = 0
        } else {
          const center = clamp(Math.round(prev + rate * Hs))
          const natural = Math.min(prev + Hs, Math.max(0, src.length - Hs))
          const scoreAt = (cand) => {
            let sum = 0
            for (let i = 0; i < Hs; i += 2) sum += src[cand + i] * src[natural + i]
            return sum
          }
          best = center
          let bestScore = scoreAt(center)
          for (let off = -S; off <= S; off += 4) {
            if (off === 0) continue
            const cand = clamp(center + off)
            const sc = scoreAt(cand)
            if (sc > bestScore) { bestScore = sc; best = cand }
          }
          const coarse = best
          for (let off = -3; off <= 3; off++) {
            if (off === 0) continue
            const cand = clamp(coarse + off)
            const sc = scoreAt(cand)
            if (sc > bestScore) { bestScore = sc; best = cand }
          }
        }
        for (let i = 0; i < N; i++) {
          const idx = outPos + i
          if (idx >= acc.length) break
          const w = win[i]
          acc[idx] += src[best + i] * w
          norm[idx] += w
        }
        prev = best
        outPos += Hs
        frame += 1
        if (outPos + N > acc.length && outPos >= targetLen) break
      }
      const out = new Float32Array(targetLen)
      for (let i = 0; i < targetLen; i++) {
        const w = norm[i]
        out[i] = w > 1e-5 ? Math.max(-1, Math.min(1, acc[i] / w)) : 0
      }
      return out
    }

    function normalizeReadingMode(value, fallback) {
      if (value === 'include' || value === 'skip') return value
      return fallback === 'skip' || fallback === 'include' ? fallback : 'include'
    }

    /** Pure display model for the right-click reading-mode menu. */
    function buildReadingModeMenu(mode) {
      const selected = normalizeReadingMode(mode)
      return {
        title: '朗读模式',
        ariaLabel: '朗读模式',
        selectedMode: selected,
        options: [
          {
            mode: 'include',
            label: '读括号内文字',
            description: '括号内外都朗读（默认）',
            checked: selected === 'include',
            check: selected === 'include' ? '✓' : '',
          },
          {
            mode: 'skip',
            label: '不读括号内文字',
            description: '跳过 （…）、(…)、【…】 等括号里的内容',
            checked: selected === 'skip',
            check: selected === 'skip' ? '✓' : '',
          },
        ],
      }
    }

    function readingModeSwitchedNotice(mode) {
      const selected = normalizeReadingMode(mode)
      return selected === 'skip'
        ? '已切换：不读括号内文字（后续朗读段落生效）'
        : '已切换：读括号内文字（后续朗读段落生效）'
    }

    /** Clamp a fixed-position menu's top-left corner inside the viewport. */
    function clampReadingMenuPosition(input) {
      const opts = input || {}
      const numberOr = (value, fallback) => (Number.isFinite(Number(value)) ? Number(value) : fallback)
      const margin = Math.max(0, numberOr(opts.margin, READING_MENU_MARGIN))
      const viewportWidth = Math.max(0, numberOr(opts.viewportWidth, 0))
      const viewportHeight = Math.max(0, numberOr(opts.viewportHeight, 0))
      const width = Math.max(0, numberOr(opts.width, 0))
      const height = Math.max(0, numberOr(opts.height, 0))
      const x = numberOr(opts.x, 0)
      const y = numberOr(opts.y, 0)
      const maxLeft = Math.max(margin, viewportWidth - width - margin)
      const maxTop = Math.max(margin, viewportHeight - height - margin)
      return {
        left: Math.max(margin, Math.min(x, maxLeft)),
        top: Math.max(margin, Math.min(y, maxTop)),
      }
    }

    function nextReadingMenuIndex(currentIndex, key, count) {
      const total = Number.isInteger(count) && count > 0 ? count : 2
      const index = Number.isInteger(currentIndex) && currentIndex >= 0 && currentIndex < total
        ? currentIndex
        : 0
      if (key === 'ArrowDown') return (index + 1) % total
      if (key === 'ArrowUp') return (index - 1 + total) % total
      if (key === 'Home') return 0
      if (key === 'End') return total - 1
      return index
    }

    /**
     * Classify clicks on a read-aloud button whose phase is loading/playing.
     * A single click is committed after singleDelayMs. A second click on the
     * same button within doubleClickMs (including shortly after the single
     * action already fired) becomes a double-click and never runs onSingle for
     * that second click.
     */
    function createClickArbiter(options) {
      const opts = options || {}
      const now = typeof opts.now === 'function' ? opts.now : () => Date.now()
      const schedule = typeof opts.schedule === 'function'
        ? opts.schedule
        : (callback, delay) => setTimeout(callback, delay)
      const cancelTimer = typeof opts.cancel === 'function'
        ? opts.cancel
        : (timer) => clearTimeout(timer)
      const singleDelay = Number.isFinite(opts.singleDelayMs) ? opts.singleDelayMs : SINGLE_CLICK_DELAY_MS
      const doubleDelay = Number.isFinite(opts.doubleClickMs) ? opts.doubleClickMs : DOUBLE_CLICK_MS
      const onSingle = typeof opts.onSingle === 'function' ? opts.onSingle : () => {}
      const onDouble = typeof opts.onDouble === 'function' ? opts.onDouble : () => {}

      let pending = null
      let last = null
      let serial = 0
      let disposed = false

      function handle(button) {
        if (disposed) return 'cancelled'
        const at = now()
        if (pending && pending.button === button && at - pending.at <= doubleDelay) {
          const timer = pending.timer
          pending = null
          last = null
          cancelTimer(timer)
          onDouble(button)
          return 'double'
        }
        if (!pending && last && last.button === button && at - last.at <= doubleDelay) {
          last = null
          onDouble(button)
          return 'double'
        }
        if (pending) {
          cancelTimer(pending.timer)
          pending = null
        }
        serial += 1
        const id = serial
        last = { button, at }
        const record = { id, button, at, timer: null }
        record.timer = schedule(() => {
          if (disposed || !pending || pending.id !== id) return
          pending = null
          onSingle(button)
        }, singleDelay)
        pending = record
        return 'pending'
      }

      function cancelPending() {
        if (!pending) return
        cancelTimer(pending.timer)
        pending = null
      }

      function reset() {
        cancelPending()
        last = null
      }

      function dispose() {
        disposed = true
        reset()
      }

      return {
        handle,
        cancel: reset,
        cancelPending,
        dispose,
        isPending: () => pending !== null,
        pendingButton: () => (pending ? pending.button : null),
      }
    }

    /**
     * Replace window.AudioContext / webkitAudioContext with construct proxies.
     * Static properties and prototype identity stay intact; instanceof works
     * against both the proxy and the original constructor. Construction is
     * never swallowed: only tracking errors are reported separately.
     */
    function patchAudioConstructor(win, onConstructed, onError) {
      const restorers = []
      let replacement = null
      let proxy = null
      for (const key of ['AudioContext', 'webkitAudioContext']) {
        let original
        try { original = win[key] } catch (_error) { continue }
        if (typeof original !== 'function') continue
        let ownDescriptor = null
        try { ownDescriptor = Object.getOwnPropertyDescriptor(win, key) || null } catch (_error) { /* ignore */ }

        try {
          replacement = null
          proxy = new Proxy(original, {
            construct(target, args, newTarget) {
              const actualNewTarget = newTarget === proxy ? target : newTarget
              const instance = Reflect.construct(target, args, actualNewTarget)
              try {
                onConstructed(instance)
              } catch (error) {
                if (typeof onError === 'function') onError(error)
              }
              return instance
            },
          })
          replacement = proxy
        } catch (error) {
          if (typeof onError === 'function') onError(error)
          continue
        }

        let installed = false
        try {
          win[key] = proxy
          installed = win[key] === proxy
        } catch (_error) { /* fall through to defineProperty */ }
        if (!installed) {
          try {
            Object.defineProperty(win, key, {
              value: proxy,
              configurable: true,
              writable: true,
              enumerable: ownDescriptor ? ownDescriptor.enumerable !== false : true,
            })
            installed = win[key] === proxy
          } catch (_error) { /* ignore */ }
        }
        if (!installed) {
          if (typeof onError === 'function') onError(new Error(`Unable to wrap ${key}`))
          continue
        }

        const installedProxy = proxy
        restorers.push(() => {
          try {
            if (win[key] !== installedProxy) return
            if (ownDescriptor) Object.defineProperty(win, key, ownDescriptor)
            else {
              delete win[key]
              if (win[key] !== original) win[key] = original
            }
          } catch (error) {
            try { win[key] = original } catch (_ignored) { /* ignore */ }
            if (typeof onError === 'function') onError(error)
          }
        })
      }
      return {
        restore() {
          while (restorers.length > 0) {
            const restore = restorers.pop()
            try { restore() } catch (_error) { /* ignore */ }
          }
        },
      }
    }

    function hasVoiceHint(select) {
      const text = [select.id, select.name]
      if (typeof select.getAttribute === 'function') {
        text.push(select.getAttribute('aria-label'))
        const labelledBy = select.getAttribute('aria-labelledby')
        if (labelledBy) {
          const doc = select.ownerDocument
          for (const id of labelledBy.split(/\s+/)) {
            if (!id || !doc || typeof doc.getElementById !== 'function') continue
            const label = doc.getElementById(id)
            if (label && label.textContent) text.push(label.textContent)
          }
        }
      }
      if (/(voice|音色|音声)/i.test(text.filter(Boolean).join(' '))) return true
      const parent = select.parentElement
      if (parent && typeof parent.querySelectorAll === 'function') {
        for (const label of Array.from(parent.querySelectorAll('label'))) {
          if (/(voice|音色|音声)/i.test(label.textContent || '')) return true
        }
      }
      if (parent && String(parent.tagName || '').toUpperCase() === 'LABEL') {
        return /(voice|音色|音声)/i.test(parent.textContent || '')
      }
      return false
    }

    /**
     * Find the official voice selector(s). The strict rule is intentionally
     * local: a select whose own parent contains a read-aloud button. Only when
     * no strict match exists do we try a conservative ancestor fallback that
     * also requires a Voice/音色 hint and a small, single-select container.
     */
    function findVoiceSelects(root) {
      if (!root || typeof root.querySelectorAll !== 'function') return []
      const selects = Array.from(root.querySelectorAll('select')).filter((select) => {
        if (typeof select.closest !== 'function') return true
        return !select.closest(MODAL_SCOPE_SELECTOR)
      })
      const strict = selects.filter((select) => {
        const parent = select.parentElement
        return Boolean(parent && typeof parent.querySelector === 'function'
          && parent.querySelector('button[data-read-aloud]'))
      })
      if (strict.length > 0) return strict

      return selects.filter((select) => {
        if (!hasVoiceHint(select)) return false
        let scope = select.parentElement
        for (let depth = 0; scope && depth < 3; depth += 1, scope = scope.parentElement) {
          if (scope === root || scope === root.documentElement) break
          if (typeof scope.querySelectorAll === 'function' && scope.querySelectorAll('select').length > 1) break
          if (typeof scope.querySelector === 'function' && scope.querySelector('button[data-read-aloud]')) return true
        }
        return false
      })
    }

    function findOfficialSelectWithVoice(root, id) {
      for (const select of findVoiceSelects(root)) {
        const options = select.options || (typeof select.querySelectorAll === 'function'
          ? select.querySelectorAll('option')
          : [])
        for (let index = 0; index < options.length; index += 1) {
          if (options[index] && options[index].value === id) return select
        }
      }
      return null
    }

    /** Change the React-controlled select through the native prototype setter. */
    function setOfficialSelectValue(select, id, win) {
      const host = win || (typeof window !== 'undefined' ? window : null)
      const SelectCtor = host && host.HTMLSelectElement
        ? host.HTMLSelectElement
        : (typeof HTMLSelectElement !== 'undefined' ? HTMLSelectElement : null)
      let setter = null
      if (SelectCtor && SelectCtor.prototype) {
        const descriptor = Object.getOwnPropertyDescriptor(SelectCtor.prototype, 'value')
        if (descriptor && typeof descriptor.set === 'function') setter = descriptor.set
      }
      if (setter) setter.call(select, id)
      else select.value = id
      const EventCtor = host && host.Event ? host.Event : Event
      select.dispatchEvent(new EventCtor('change', { bubbles: true }))
    }

    /**
     * Poll for a newly created voice option, then switch the official select.
     * Returns a synchronous cancel function; onDone receives true only after a
     * successful native value setter + change dispatch, false on timeout or a
     * setter failure. Cancelled polls never call onDone.
     */
    function createOfficialVoiceSwitchPoller(options) {
      const opts = options || {}
      const doc = opts.document
      const win = opts.window
      const id = opts.id
      const timeoutMs = Number.isFinite(opts.timeoutMs) ? opts.timeoutMs : VOICE_SWITCH_TIMEOUT_MS
      const intervalMs = Number.isFinite(opts.intervalMs) ? opts.intervalMs : VOICE_SWITCH_INTERVAL_MS
      const schedule = typeof opts.schedule === 'function' ? opts.schedule : (fn, delay) => setTimeout(fn, delay)
      const cancelTimer = typeof opts.cancel === 'function' ? opts.cancel : (timer) => clearTimeout(timer)
      const now = typeof opts.now === 'function' ? opts.now : () => Date.now()
      const onDone = typeof opts.onDone === 'function' ? opts.onDone : () => {}
      const startedAt = now()
      let timer = null
      let cancelled = false

      function stopTimer() {
        if (timer !== null) {
          cancelTimer(timer)
          timer = null
        }
      }

      function finish(switched) {
        if (cancelled) return
        cancelled = true
        stopTimer()
        try { onDone(switched) } catch (error) {
          try { console.warn(LOG_PREFIX, 'voice switch callback failed:', error && error.message ? error.message : error) } catch (_ignored) { /* ignore */ }
        }
      }

      function tick() {
        timer = null
        if (cancelled) return
        const select = findOfficialSelectWithVoice(doc, id)
        if (select) {
          let switched = false
          try {
            setOfficialSelectValue(select, id, win)
            switched = true
          } catch (error) {
            try { console.warn(LOG_PREFIX, 'failed to select new voice:', error && error.message ? error.message : error) } catch (_ignored) { /* ignore */ }
          }
          finish(switched)
          return
        }
        if (now() - startedAt >= timeoutMs) {
          finish(false)
          return
        }
        timer = schedule(tick, intervalMs)
      }

      timer = schedule(tick, intervalMs)
      return function cancelVoiceSwitchPoll() {
        if (cancelled) return
        cancelled = true
        stopTimer()
      }
    }

    class VoiceApiError extends Error {
      constructor(message, details) {
        super(message)
        this.name = 'VoiceApiError'
        this.isVoiceApiError = true
        this.status = details && details.status !== undefined ? details.status : null
        this.code = details && details.code !== undefined ? details.code : null
      }
    }

    function isAbortError(error) {
      return Boolean(error && (error.name === 'AbortError' || error.code === 20))
    }

    async function requestVoiceApi(url, options, fetchImpl) {
      if (typeof fetchImpl !== 'function') throw new VoiceApiError(NETWORK_ERROR_MESSAGE)
      let response
      try {
        response = await fetchImpl(url, options)
      } catch (error) {
        if (isAbortError(error)) throw error
        throw new VoiceApiError(NETWORK_ERROR_MESSAGE, { cause: error && error.message ? error.message : null })
      }
      let text = ''
      let parsed = null
      try {
        if (response && typeof response.text === 'function') text = await response.text()
        else if (response && typeof response.json === 'function') parsed = await response.json()
      } catch (error) {
        if (isAbortError(error)) throw error
      }
      if (!parsed && text) {
        try { parsed = JSON.parse(text) } catch (_error) { parsed = null }
      }
      const status = response && Number.isFinite(response.status) ? response.status : 0
      if (!response || !response.ok) {
        const message = parsed && typeof parsed.message === 'string' && parsed.message.trim()
          ? parsed.message.trim()
          : `请求失败（HTTP ${status || '未知'}）`
        throw new VoiceApiError(message, {
          status,
          code: parsed && typeof parsed.error === 'string' ? parsed.error : null,
        })
      }
      if (!parsed || typeof parsed !== 'object' || parsed.ok !== true) {
        throw new VoiceApiError('本地语音服务返回了异常响应，请稍后重试。', { status })
      }
      return parsed
    }

    function buildVoiceCreateUrl(params) {
      const input = params || {}
      const base = String(input.baseUrl || VOICE_API_BASE).replace(/\/+$/, '')
      const name = input.name === undefined || input.name === null ? '' : String(input.name)
      const filename = input.filename ? String(input.filename) : 'audio'
      const reference = typeof input.refText === 'string' ? input.refText.trim() : ''
      const language = input.language ? String(input.language) : 'Chinese'
      const query = [
        `name=${encodeURIComponent(name)}`,
        `filename=${encodeURIComponent(filename)}`,
      ]
      if (reference) query.push(`refText=${encodeURIComponent(reference)}`)
      query.push(`language=${encodeURIComponent(language)}`)
      return `${base}/voices?${query.join('&')}`
    }

    function formatBytes(value) {
      const n = Number(value)
      if (!Number.isFinite(n) || n <= 0) return '0 B'
      if (n < 1024) return `${Math.round(n)} B`
      const kb = n / 1024
      if (kb < 1024) return `${Math.round(kb * 10) / 10} KB`
      return `${Math.round((kb / 1024) * 10) / 10} MB`
    }

    function formatDuration(value) {
      const n = Number(value)
      if (!Number.isFinite(n) || n <= 0) return ''
      const rounded = Math.round(n * 10) / 10
      if (rounded < 60) return `${rounded} 秒`
      const minutes = Math.floor(rounded / 60)
      const seconds = Math.round((rounded - minutes * 60) * 10) / 10
      return `${minutes} 分 ${seconds} 秒`
    }

    function formatCreatedDate(value) {
      const n = Number(value)
      if (!Number.isFinite(n) || n <= 0) return ''
      const date = new Date(n < 1e12 ? n * 1000 : n)
      if (Number.isNaN(date.getTime())) return ''
      try {
        return date.toLocaleDateString('zh-CN', { year: 'numeric', month: '2-digit', day: '2-digit' })
      } catch (_error) {
        return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
      }
    }

    function normalizeVoiceList(input) {
      if (!Array.isArray(input)) return []
      const voices = []
      for (const raw of input) {
        if (!raw || typeof raw.id !== 'string' || !raw.id) continue
        voices.push({
          id: raw.id,
          name: typeof raw.name === 'string' && raw.name ? raw.name : raw.id,
          builtin: raw.builtin === true,
          createdAt: raw.createdAt,
          durationSec: raw.durationSec,
          hasRefText: raw.hasRefText === true,
        })
      }
      return voices
    }

    function warnClient() {
      try { console.warn.apply(console, [LOG_PREFIX].concat(Array.from(arguments))) } catch (_error) { /* ignore */ }
    }

    /* ------------------------------------------------------------------ */
    /* Styles: theme-adaptive, using currentColor and host/system tokens.  */
    /* ------------------------------------------------------------------ */

    const CSS = `
button[data-qwen-tts-paused="true"] {
  outline: 1.5px solid currentColor !important;
  outline-offset: 2px !important;
  background-color: color-mix(in srgb, currentColor 10%, transparent) !important;
}
button[data-qwen-tts-paused="true"] i {
  animation-play-state: paused !important;
}
.qwen-tts-voice-manager {
  box-sizing: border-box;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: none;
  min-height: 28px;
  margin: 0;
  padding: 0 10px;
  border: 1px solid color-mix(in srgb, currentColor 28%, transparent);
  border-radius: 8px;
  background: transparent;
  color: inherit;
  font-family: inherit;
  font-size: 12px;
  font-weight: 500;
  line-height: 1.25;
  white-space: nowrap;
  cursor: pointer;
  opacity: 0.92;
  transition: background-color 120ms ease, border-color 120ms ease, opacity 120ms ease;
}
.qwen-tts-voice-manager:hover {
  background: color-mix(in srgb, currentColor 9%, transparent);
  border-color: color-mix(in srgb, currentColor 48%, transparent);
  opacity: 1;
}
.qwen-tts-voice-manager:active {
  background: color-mix(in srgb, currentColor 15%, transparent);
}
.qwen-tts-voice-manager:focus-visible,
.qwen-tts-voice-modal-overlay button:focus-visible,
.qwen-tts-voice-modal-overlay input:focus-visible,
.qwen-tts-voice-modal-overlay textarea:focus-visible {
  outline: 2px solid currentColor;
  outline-offset: 2px;
}
.qwen-tts-floating-badge {
  position: static;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  box-sizing: border-box;
  height: 22px;
  max-width: min(420px, 46vw);
  padding: 0 10px;
  border: 1px solid rgba(77, 141, 255, 0.34);
  border-radius: 999px;
  background: rgba(77, 141, 255, 0.13);
  color: var(--dsw-alias-label-primary, CanvasText);
  box-shadow: none;
  font-family: var(--dsw-font-sans, system-ui, -apple-system, "Segoe UI", "Microsoft YaHei", sans-serif);
  font-size: 12px;
  font-weight: 500;
  line-height: 1.2;
  text-align: center;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  pointer-events: none;
  user-select: none;
}
.qwen-tts-floating-badge[data-kind="notice"] {
  border-color: rgba(229, 72, 77, 0.5);
  background: rgba(229, 72, 77, 0.12);
}
.qwen-tts-floating-badge[data-kind="notice"][data-notice="success"] {
  border-color: rgba(34, 160, 107, 0.52);
  background: rgba(34, 160, 107, 0.12);
}
.qwen-tts-voice-modal-overlay {
  position: fixed;
  inset: 0;
  z-index: 2147483500;
  box-sizing: border-box;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 20px;
  background: rgba(0, 0, 0, 0.48);
  color: var(--dsw-alias-label-primary, CanvasText);
  font-family: var(--dsw-font-sans, system-ui, -apple-system, "Segoe UI", "Microsoft YaHei", sans-serif);
  font-size: 14px;
  font-weight: 400;
  line-height: 1.5;
  text-align: left;
  overscroll-behavior: contain;
}
.qwen-tts-voice-modal-overlay .qwen-tts-modal,
.qwen-tts-voice-modal-overlay .qwen-tts-modal * {
  box-sizing: border-box;
}
.qwen-tts-voice-modal-overlay .qwen-tts-modal {
  width: min(680px, 100%);
  max-height: min(90vh, 860px);
  display: flex;
  flex-direction: column;
  overflow: hidden;
  border: 1px solid var(--dsw-alias-border-l2, color-mix(in srgb, currentColor 20%, transparent));
  border-radius: 16px;
  background: var(--dsw-alias-bg-layer-1, var(--dsw-alias-bg-base, #1e1f22));
  color: var(--dsw-alias-label-primary, CanvasText);
  box-shadow: 0 24px 80px rgba(0, 0, 0, 0.34);
  outline: none;
}
.qwen-tts-modal-header {
  display: flex;
  align-items: flex-start;
  gap: 16px;
  flex: none;
  padding: 20px 22px 14px;
  border-bottom: 1px solid color-mix(in srgb, currentColor 12%, transparent);
}
.qwen-tts-modal-heading {
  flex: 1 1 auto;
  min-width: 0;
}
.qwen-tts-modal-title {
  margin: 0;
  padding: 0;
  color: inherit;
  font-family: inherit;
  font-size: 18px;
  font-weight: 600;
  line-height: 1.35;
  letter-spacing: normal;
}
.qwen-tts-modal-subtitle {
  margin: 5px 0 0;
  color: color-mix(in srgb, currentColor 68%, transparent);
  font-size: 12px;
  line-height: 1.5;
}
.qwen-tts-modal-close {
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 30px;
  height: 30px;
  margin: 0;
  padding: 0;
  border: 1px solid transparent;
  border-radius: 8px;
  background: transparent;
  color: inherit;
  font-family: inherit;
  font-size: 22px;
  font-weight: 400;
  line-height: 1;
  cursor: pointer;
}
.qwen-tts-modal-close:hover {
  background: color-mix(in srgb, currentColor 10%, transparent);
}
.qwen-tts-modal-body {
  flex: 1 1 auto;
  min-height: 0;
  overflow-y: auto;
  overscroll-behavior: contain;
  padding: 16px 22px 22px;
}
.qwen-tts-intro {
  margin: 0 0 10px;
  color: inherit;
  font-size: 13px;
  line-height: 1.65;
}
.qwen-tts-tip {
  margin: 0 0 16px;
  padding: 9px 11px;
  border-radius: 8px;
  background: color-mix(in srgb, currentColor 6%, transparent);
  color: color-mix(in srgb, currentColor 78%, transparent);
  font-size: 12px;
  line-height: 1.65;
}
.qwen-tts-form {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 7px;
  margin: 0 0 18px;
}
.qwen-tts-label {
  margin-top: 6px;
  padding: 0;
  color: inherit;
  font-size: 13px;
  font-weight: 600;
  line-height: 1.5;
}
.qwen-tts-required {
  margin-left: 3px;
  color: #e5484d;
}
.qwen-tts-voice-modal-overlay .qwen-tts-input,
.qwen-tts-voice-modal-overlay .qwen-tts-textarea {
  display: block;
  width: 100%;
  margin: 0;
  padding: 8px 10px;
  border: 1px solid color-mix(in srgb, currentColor 24%, transparent);
  border-radius: 8px;
  background: color-mix(in srgb, currentColor 4%, transparent);
  color: inherit;
  box-shadow: none;
  font-family: inherit;
  font-size: 13px;
  font-weight: 400;
  line-height: 1.5;
  text-align: left;
}
.qwen-tts-voice-modal-overlay .qwen-tts-textarea {
  min-height: 72px;
  resize: vertical;
}
.qwen-tts-voice-modal-overlay .qwen-tts-input::placeholder,
.qwen-tts-voice-modal-overlay .qwen-tts-textarea::placeholder {
  color: color-mix(in srgb, currentColor 48%, transparent);
  opacity: 1;
}
.qwen-tts-voice-modal-overlay .qwen-tts-input:disabled,
.qwen-tts-voice-modal-overlay .qwen-tts-textarea:disabled,
.qwen-tts-voice-modal-overlay .qwen-tts-file-input:disabled {
  opacity: 0.62;
  cursor: default;
}
.qwen-tts-hint {
  color: color-mix(in srgb, currentColor 68%, transparent);
  font-size: 12px;
  line-height: 1.55;
}
.qwen-tts-file-box {
  display: block;
  padding: 10px 11px;
  border: 1px dashed color-mix(in srgb, currentColor 32%, transparent);
  border-radius: 10px;
  background: color-mix(in srgb, currentColor 4%, transparent);
  transition: border-color 120ms ease, background-color 120ms ease;
}
.qwen-tts-file-box.is-dragover {
  border-color: currentColor;
  background: color-mix(in srgb, currentColor 9%, transparent);
}
.qwen-tts-voice-modal-overlay .qwen-tts-file-input {
  display: block;
  width: 100%;
  margin: 0;
  color: inherit;
  font-family: inherit;
  font-size: 12px;
  line-height: 1.5;
}
.qwen-tts-voice-modal-overlay .qwen-tts-file-input::file-selector-button {
  margin-right: 10px;
  padding: 5px 10px;
  border: 1px solid color-mix(in srgb, currentColor 28%, transparent);
  border-radius: 7px;
  background: transparent;
  color: inherit;
  font-family: inherit;
  font-size: 12px;
  cursor: pointer;
}
.qwen-tts-file-meta {
  margin-top: 8px;
  color: color-mix(in srgb, currentColor 76%, transparent);
  font-size: 12px;
  line-height: 1.55;
  overflow-wrap: anywhere;
}
.qwen-tts-message {
  margin: 4px 0 0;
  padding: 9px 11px;
  border-left: 3px solid color-mix(in srgb, currentColor 35%, transparent);
  border-radius: 8px;
  background: color-mix(in srgb, currentColor 6%, transparent);
  color: inherit;
  font-size: 13px;
  line-height: 1.55;
  overflow-wrap: anywhere;
}
.qwen-tts-message[hidden] {
  display: none;
}
.qwen-tts-message[data-kind="error"] {
  border-left-color: #e5484d;
}
.qwen-tts-message[data-kind="success"] {
  border-left-color: #22a06b;
}
.qwen-tts-form-actions {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  flex-wrap: wrap;
  gap: 8px;
  margin-top: 10px;
}
.qwen-tts-voice-modal-overlay .qwen-tts-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-height: 34px;
  margin: 0;
  padding: 0 14px;
  border: 1px solid color-mix(in srgb, currentColor 28%, transparent);
  border-radius: 8px;
  background: transparent;
  color: inherit;
  font-family: inherit;
  font-size: 13px;
  font-weight: 500;
  line-height: 1.2;
  white-space: nowrap;
  cursor: pointer;
  transition: background-color 120ms ease, opacity 120ms ease;
}
.qwen-tts-voice-modal-overlay .qwen-tts-btn:hover:not(:disabled) {
  background: color-mix(in srgb, currentColor 9%, transparent);
}
.qwen-tts-voice-modal-overlay .qwen-tts-btn:disabled {
  opacity: 0.55;
  cursor: default;
}
.qwen-tts-voice-modal-overlay .qwen-tts-btn-primary {
  border-color: var(--dsw-alias-label-primary, CanvasText);
  background: var(--dsw-alias-label-primary, CanvasText);
  color: var(--dsw-alias-bg-base, #111214);
  font-weight: 600;
}
.qwen-tts-voice-modal-overlay .qwen-tts-btn-primary:hover:not(:disabled) {
  background: var(--dsw-alias-label-primary, CanvasText);
  opacity: 0.86;
}
.qwen-tts-library {
  margin-top: 2px;
  padding-top: 15px;
  border-top: 1px solid color-mix(in srgb, currentColor 12%, transparent);
}
.qwen-tts-library-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  margin-bottom: 8px;
}
.qwen-tts-library-title {
  margin: 0;
  padding: 0;
  color: inherit;
  font-family: inherit;
  font-size: 14px;
  font-weight: 600;
  line-height: 1.4;
}
.qwen-tts-voice-modal-overlay .qwen-tts-refresh {
  min-height: 28px;
  padding: 0 10px;
  font-size: 12px;
}
.qwen-tts-voice-list {
  display: flex;
  flex-direction: column;
  gap: 7px;
}
.qwen-tts-voice-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 9px 11px;
  border: 1px solid color-mix(in srgb, currentColor 12%, transparent);
  border-radius: 10px;
  background: color-mix(in srgb, currentColor 3%, transparent);
}
.qwen-tts-voice-info {
  flex: 1 1 auto;
  min-width: 0;
}
.qwen-tts-voice-name-line {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}
.qwen-tts-voice-name {
  font-size: 13px;
  font-weight: 600;
  line-height: 1.5;
  overflow-wrap: anywhere;
}
.qwen-tts-tag {
  display: inline-flex;
  align-items: center;
  padding: 1px 6px;
  border: 1px solid color-mix(in srgb, currentColor 20%, transparent);
  border-radius: 999px;
  color: color-mix(in srgb, currentColor 76%, transparent);
  font-size: 11px;
  font-weight: 400;
  line-height: 1.45;
  white-space: nowrap;
}
.qwen-tts-tag[data-kind="custom"] {
  border-color: color-mix(in srgb, #22a06b 52%, transparent);
}
.qwen-tts-tag[data-kind="active"] {
  border-color: color-mix(in srgb, currentColor 45%, transparent);
  font-weight: 600;
}
.qwen-tts-voice-meta {
  margin-top: 3px;
  color: color-mix(in srgb, currentColor 65%, transparent);
  font-size: 12px;
  line-height: 1.5;
  overflow-wrap: anywhere;
}
.qwen-tts-voice-empty {
  padding: 12px 4px;
  color: color-mix(in srgb, currentColor 68%, transparent);
  font-size: 13px;
  line-height: 1.6;
  overflow-wrap: anywhere;
}
.qwen-tts-voice-empty[data-kind="error"] {
  padding-left: 10px;
  border-left: 3px solid #e5484d;
  color: inherit;
}
.qwen-tts-voice-modal-overlay .qwen-tts-delete {
  flex: none;
  min-height: 28px;
  padding: 0 10px;
  border-color: color-mix(in srgb, #e5484d 48%, transparent);
  font-size: 12px;
}
.qwen-tts-voice-modal-overlay .qwen-tts-delete:hover:not(:disabled) {
  background: color-mix(in srgb, #e5484d 12%, transparent);
}
.qwen-tts-voice-modal-overlay .qwen-tts-delete.is-confirming {
  border-color: #e5484d;
  background: color-mix(in srgb, #e5484d 18%, transparent);
  font-weight: 600;
}
.qwen-tts-reading-menu {
  position: fixed;
  z-index: 2147483600;
  box-sizing: border-box;
  width: min(304px, calc(100vw - 16px));
  max-height: calc(100vh - 16px);
  overflow-y: auto;
  margin: 0;
  padding: 6px;
  border: 1px solid var(--dsw-alias-border-l2, color-mix(in srgb, currentColor 20%, transparent));
  border-radius: 12px;
  background: var(--dsw-alias-bg-layer-1, var(--dsw-alias-bg-base, #1e1f22));
  color: var(--dsw-alias-label-primary, CanvasText);
  box-shadow: 0 14px 36px rgba(0, 0, 0, 0.34), 0 2px 8px rgba(0, 0, 0, 0.2);
  font-family: var(--dsw-font-sans, system-ui, -apple-system, "Segoe UI", "Microsoft YaHei", sans-serif);
  font-size: 13px;
  font-weight: 400;
  line-height: 1.45;
  text-align: left;
  opacity: 1;
  isolation: isolate;
  overscroll-behavior: contain;
}
.qwen-tts-reading-menu,
.qwen-tts-reading-menu *,
.qwen-tts-reading-menu *::before,
.qwen-tts-reading-menu *::after {
  box-sizing: border-box;
}
.qwen-tts-reading-menu-title {
  padding: 5px 9px 4px;
  color: var(--dsw-alias-label-tertiary, color-mix(in srgb, currentColor 62%, transparent));
  font-size: 11px;
  font-weight: 600;
  line-height: 1.5;
  letter-spacing: 0.04em;
  user-select: none;
}
.qwen-tts-voice-modal-overlay .qwen-tts-reading-option,
.qwen-tts-reading-menu .qwen-tts-reading-option {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  width: 100%;
  margin: 0;
  padding: 8px 9px;
  border: 0;
  border-radius: 8px;
  background: transparent;
  color: inherit;
  font-family: inherit;
  font-size: 13px;
  font-weight: 400;
  line-height: 1.45;
  text-align: left;
  white-space: normal;
  cursor: pointer;
  outline: none;
  appearance: none;
  -webkit-appearance: none;
  transition: background-color 120ms ease;
}
.qwen-tts-reading-menu .qwen-tts-reading-option:hover:not(:disabled) {
  background: var(--dsw-alias-bg-layer-2, color-mix(in srgb, currentColor 9%, transparent));
}
.qwen-tts-reading-menu .qwen-tts-reading-option[aria-checked="true"] {
  background: var(--dsw-alias-bg-layer-2, color-mix(in srgb, currentColor 10%, transparent));
}
.qwen-tts-reading-menu .qwen-tts-reading-option:focus-visible {
  outline: 2px solid var(--dsw-alias-state-business-primary, currentColor);
  outline-offset: -2px;
}
.qwen-tts-reading-menu .qwen-tts-reading-option:disabled {
  opacity: 0.58;
  cursor: default;
}
.qwen-tts-reading-check {
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 16px;
  min-height: 20px;
  color: inherit;
  font-size: 13px;
  font-weight: 700;
  line-height: 1.5;
}
.qwen-tts-reading-copy {
  display: flex;
  flex: 1 1 auto;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}
.qwen-tts-reading-label {
  color: inherit;
  font-size: 13px;
  font-weight: 600;
  line-height: 1.45;
  overflow-wrap: anywhere;
}
.qwen-tts-reading-desc {
  color: var(--dsw-alias-label-secondary, color-mix(in srgb, currentColor 68%, transparent));
  font-size: 11.5px;
  font-weight: 400;
  line-height: 1.45;
  overflow-wrap: anywhere;
}
.qwen-tts-reading-status {
  margin: 5px 3px 1px;
  padding: 7px 7px 4px;
  border-top: 1px solid color-mix(in srgb, currentColor 12%, transparent);
  color: var(--dsw-alias-label-secondary, color-mix(in srgb, currentColor 72%, transparent));
  font-size: 11.5px;
  line-height: 1.5;
  overflow-wrap: anywhere;
  user-select: none;
}
.qwen-tts-reading-status[hidden] {
  display: none;
}
.qwen-tts-reading-status[data-kind="error"] {
  color: var(--dsw-alias-label-primary, CanvasText);
  border-top-color: color-mix(in srgb, #e5484d 55%, transparent);
}
@media (max-width: 520px) {
  .qwen-tts-voice-modal-overlay {
    padding: 10px;
  }
  .qwen-tts-modal-header {
    padding: 16px 16px 12px;
  }
  .qwen-tts-modal-body {
    padding: 14px 16px 18px;
  }
  .qwen-tts-voice-row {
    align-items: flex-start;
    flex-direction: column;
  }
  .qwen-tts-form-actions {
    justify-content: stretch;
  }
  .qwen-tts-form-actions .qwen-tts-btn {
    flex: 1 1 auto;
  }
}
@media (prefers-reduced-motion: reduce) {
  .qwen-tts-voice-manager,
  .qwen-tts-file-box,
  .qwen-tts-voice-modal-overlay .qwen-tts-btn,
  .qwen-tts-reading-option {
    transition: none;
  }
}
`

    /* ------------------------------------------------------------------ */
    /* Plugin entry.                                                       */
    /* ------------------------------------------------------------------ */

    function apply(ctx) {
      if (!ctx || typeof ctx.effect !== 'function') return
      ctx.effect(() => {
        if (typeof window === 'undefined' || typeof document === 'undefined') return undefined
        const win = window
        const doc = document
        let disposed = false
        let styleEl = null
        let observer = null
        let badgeEl = null
        let notice = null
        let noticeTimer = null
        let syncQueued = false
        let audioPatch = { restore() {} }

        let paused = false
        let resuming = false
        let pausedButton = null
        let pausedContext = null
        let pausedAttrs = null
        let pauseEpoch = 0
        let bypassStop = false
        let gesture = null

        const contextRecords = []
        let activeModal = null
        let activeReadingMenu = null
        let readingModeGetSerial = 0
        let latestReadingModeGet = null

        const fetchImpl = typeof win.fetch === 'function'
          ? win.fetch.bind(win)
          : (typeof fetch === 'function' ? fetch : null)

        function makeAbortController() {
          const Ctor = win.AbortController || (typeof AbortController !== 'undefined' ? AbortController : null)
          if (!Ctor) return null
          try { return new Ctor() } catch (_error) { return null }
        }

        /* -------------------------- status badge -------------------------- */

        function placeBadgeInComposer() {
          if (!badgeEl) return false
          const dock = doc.querySelector('[data-composer-dock]')
          if (!dock || !dock.isConnected) {
            if (badgeEl.style.display !== 'none') badgeEl.style.display = 'none'
            return false
          }
          if (badgeEl.parentElement !== dock) dock.appendChild(badgeEl)
          if (badgeEl.style.display !== 'inline-flex') badgeEl.style.display = 'inline-flex'
          return true
        }

        function renderStatus() {
          if (disposed) return
          if (!notice && !paused) {
            if (badgeEl) {
              badgeEl.remove()
              badgeEl = null
            }
            return
          }
          if (!badgeEl) {
            badgeEl = doc.createElement('div')
            badgeEl.id = 'qwen-tts-status-badge'
            badgeEl.className = 'qwen-tts-floating-badge'
            badgeEl.setAttribute('data-qwen-tts-badge', 'status')
            badgeEl.setAttribute('role', 'status')
            badgeEl.setAttribute('aria-live', 'polite')
            badgeEl.setAttribute('aria-atomic', 'true')
          }
          placeBadgeInComposer()
          if (notice) {
            badgeEl.setAttribute('data-kind', 'notice')
            badgeEl.setAttribute('data-notice', notice.kind || 'error')
            badgeEl.textContent = notice.text
          } else {
            badgeEl.setAttribute('data-kind', 'paused')
            badgeEl.removeAttribute('data-notice')
            badgeEl.textContent = PAUSED_HINT
          }
        }

        function clearNoticeSilent() {
          if (noticeTimer !== null) {
            clearTimeout(noticeTimer)
            noticeTimer = null
          }
          notice = null
        }

        function showNotice(text, timeoutMs, kind) {
          clearNoticeSilent()
          notice = { text, kind: kind || 'error' }
          renderStatus()
          const delay = Number.isFinite(timeoutMs) ? timeoutMs : 4200
          if (delay > 0) {
            noticeTimer = setTimeout(() => {
              noticeTimer = null
              notice = null
              if (!disposed) renderStatus()
            }, delay)
          }
        }

        /* ------------------------- paused visuals ------------------------- */

        function captureButtonAttrs(button) {
          return {
            hasAria: button.hasAttribute('aria-label'),
            aria: button.getAttribute('aria-label'),
            hasTitle: button.hasAttribute('title'),
            title: button.getAttribute('title'),
          }
        }

        function decoratePausedButton(button) {
          if (!button || !paused || pausedButton !== button) return
          if (button.getAttribute('data-qwen-tts-paused') !== 'true') {
            button.setAttribute('data-qwen-tts-paused', 'true')
          }
          if (button.getAttribute('aria-label') !== PAUSED_LABEL) {
            button.setAttribute('aria-label', PAUSED_LABEL)
          }
          if (button.getAttribute('title') !== PAUSED_LABEL) {
            button.setAttribute('title', PAUSED_LABEL)
          }
        }

        function restorePausedButtonAttrs() {
          const button = pausedButton
          const saved = pausedAttrs
          pausedAttrs = null
          if (!button) return
          try {
            if (button.getAttribute('data-qwen-tts-paused') === 'true') {
              button.removeAttribute('data-qwen-tts-paused')
            }
            if (!saved) return
            if (button.getAttribute('aria-label') === PAUSED_LABEL) {
              if (saved.hasAria) button.setAttribute('aria-label', saved.aria)
              else button.removeAttribute('aria-label')
            }
            if (button.getAttribute('title') === PAUSED_LABEL) {
              if (saved.hasTitle) button.setAttribute('title', saved.title)
              else button.removeAttribute('title')
            }
          } catch (error) {
            warnClient('failed to restore button attributes:', error && error.message ? error.message : error)
          }
        }

        function resetPauseState() {
          pauseEpoch += 1
          paused = false
          resuming = false
          restorePausedButtonAttrs()
          pausedButton = null
          pausedContext = null
          if (gesture) gesture.cancel()
          clearNoticeSilent()
          if (!disposed) renderStatus()
        }

        // Only one reader may own playback/status. Synthetically stop the official
        // Reader (including a paused/suspended one) before using the custom reader.
        function stopOfficialReaderForAuto() {
          const active = Array.from(doc.querySelectorAll('button[data-read-aloud="loading"], button[data-read-aloud="playing"]'))
            .find((candidate) => isElementAttached(candidate))
          resetPauseState()
          if (!active || typeof active.click !== 'function') return
          bypassStop = true
          try { active.click() } catch (_error) { /* ignore */ } finally { bypassStop = false }
        }

        /* ----------------------- captured audio contexts ------------------ */

        function removeContextRecord(context) {
          const index = contextRecords.findIndex((record) => record.context === context)
          if (index < 0) return null
          const record = contextRecords.splice(index, 1)[0]
          try {
            if (typeof context.removeEventListener === 'function') {
              context.removeEventListener('statechange', record.onStateChange)
            }
          } catch (_error) { /* ignore */ }
          return record
        }

        function handleContextClosed(context) {
          removeContextRecord(context)
          if ((paused && pausedContext === context) || (resuming && pausedContext === context)) {
            resetPauseState()
          }
        }

        function trackContext(context) {
          if (disposed || !context || typeof context !== 'object') return
          if (contextRecords.some((record) => record.context === context)) return
          const record = { context, onStateChange: null }
          record.onStateChange = () => {
            if (context.state === 'closed') handleContextClosed(context)
          }
          contextRecords.push(record)
          try {
            if (typeof context.addEventListener === 'function') {
              context.addEventListener('statechange', record.onStateChange)
            }
          } catch (_error) { /* ignore */ }
          if (context.state === 'closed') handleContextClosed(context)
        }

        function getLatestContext() {
          for (let index = contextRecords.length - 1; index >= 0; index -= 1) {
            const context = contextRecords[index].context
            if (context && context.state !== 'closed') return context
          }
          return null
        }

        function isContextUsable(context) {
          return Boolean(context && context.state !== 'closed')
        }

        /* -------------------------- pause / resume ------------------------ */

        function handleSuspendFailure(error, token) {
          if (disposed || pauseEpoch !== token) return
          warnClient('failed to suspend read-aloud audio:', error && error.message ? error.message : error)
          resetPauseState()
          showNotice('暂停失败，请重试；双击可结束朗读。')
        }

        function pauseReading(button) {
          const context = getLatestContext()
          if (!context || typeof context.suspend !== 'function') {
            resetPauseState()
            showNotice('无法暂停朗读：未找到可用的音频上下文，请重试或双击结束。')
            return
          }
          pauseEpoch += 1
          const token = pauseEpoch
          paused = true
          resuming = false
          pausedButton = button
          pausedContext = context
          pausedAttrs = captureButtonAttrs(button)
          clearNoticeSilent()
          decoratePausedButton(button)
          renderStatus()
          let pendingSuspend
          try {
            pendingSuspend = context.suspend()
          } catch (error) {
            handleSuspendFailure(error, token)
            return
          }
          Promise.resolve(pendingSuspend).catch((error) => handleSuspendFailure(error, token))
        }

        function finishResume(token) {
          if (disposed || pauseEpoch !== token || !paused) return
          pauseEpoch += 1
          paused = false
          resuming = false
          restorePausedButtonAttrs()
          pausedButton = null
          pausedContext = null
          clearNoticeSilent()
          renderStatus()
        }

        function handleResumeFailure(error, token) {
          if (disposed || pauseEpoch !== token) return
          resuming = false
          warnClient('failed to resume read-aloud audio:', error && error.message ? error.message : error)
          if (!paused || !pausedContext || !isContextUsable(pausedContext)) {
            resetPauseState()
            showNotice('朗读音频已结束或不可用，请重试。')
            return
          }
          showNotice('继续播放失败，请重试；双击可结束朗读。')
        }

        function resumeFromPause(button) {
          if (resuming) return
          const context = pausedContext
          if (!context || !isContextUsable(context) || typeof context.resume !== 'function') {
            resetPauseState()
            showNotice('朗读音频已结束或不可用，已恢复按钮状态。')
            return
          }
          resuming = true
          const token = pauseEpoch
          let pendingResume
          try {
            pendingResume = context.resume()
          } catch (error) {
            handleResumeFailure(error, token)
            return
          }
          Promise.resolve(pendingResume).then(
            () => finishResume(token),
            (error) => handleResumeFailure(error, token),
          )
        }

        function performSingleClick(button) {
          if (disposed) return
          const phase = button && typeof button.getAttribute === 'function'
            ? button.getAttribute('data-read-aloud')
            : null
          if (!button || !isElementAttached(button) || !isActivePhase(phase)) {
            resetPauseState()
            return
          }
          if (paused) {
            if (resuming) return
            resumeFromPause(button)
            return
          }
          pauseReading(button)
        }

        function endReadingByDoubleClick(button) {
          if (disposed) return
          const phase = button && typeof button.getAttribute === 'function'
            ? button.getAttribute('data-read-aloud')
            : null
          const attached = isElementAttached(button)
          resetPauseState()
          if (!attached || !isActivePhase(phase)) return
          bypassStop = true
          try {
            if (typeof button.click === 'function') {
              button.click()
            } else {
              const MouseCtor = win.MouseEvent || (typeof MouseEvent !== 'undefined' ? MouseEvent : null)
              if (!MouseCtor) throw new Error('MouseEvent is unavailable')
              button.dispatchEvent(new MouseCtor('click', { bubbles: true, cancelable: true, view: win }))
            }
          } catch (error) {
            warnClient('failed to end read-aloud:', error && error.message ? error.message : error)
            showNotice('结束朗读失败，请再试一次。')
          } finally {
            bypassStop = false
          }
        }

        gesture = createClickArbiter({
          singleDelayMs: SINGLE_CLICK_DELAY_MS,
          doubleClickMs: DOUBLE_CLICK_MS,
          onSingle: performSingleClick,
          onDouble: endReadingByDoubleClick,
        })

        function onClickCapture(event) {
          if (disposed || !event) return
          if (activeReadingMenu && !activeReadingMenu.closed) {
            const clicked = event.target
            if (!(clicked && activeReadingMenu.el.contains(clicked))) {
              closeReadingModeMenu({ restoreFocus: true })
            }
          }
          if (event.__qwenInternal === true) return
          const target = event.target
          const button = target && typeof target.closest === 'function'
            ? target.closest('button[data-read-aloud]')
            : null
          if (!button) return
          if (bypassStop) {
            bypassStop = false
            return
          }
          const phase = button.getAttribute('data-read-aloud')
          if (!isActivePhase(phase)) {
            // idle (or an already-removed button): always let the official handler run.
            resetPauseState()
            return
          }
          // A paused session belongs to one button. A click on any other button
          // resets local state and passes through so the official controller can
          // resolve the switch/stop itself.
          if (paused && pausedButton && pausedButton !== button) {
            resetPauseState()
            return
          }
          // Self-heal if we missed a reset: a closed/missing context cannot pause.
          if (paused && (!pausedContext || !isContextUsable(pausedContext))) {
            resetPauseState()
          }
          if (typeof event.preventDefault === 'function') event.preventDefault()
          if (typeof event.stopPropagation === 'function') event.stopPropagation()
          if (typeof event.stopImmediatePropagation === 'function') event.stopImmediatePropagation()
          if (!gesture) return
          try {
            gesture.handle(button)
          } catch (error) {
            warnClient('click gesture handler failed:', error && error.message ? error.message : error)
            resetPauseState()
          }
        }

        /* -------------------- right-click reading mode -------------------- */

        function setReadingMenuStatus(m, kind, text) {
          if (!m || m.closed) return
          if (!text) {
            m.statusEl.hidden = true
            m.statusEl.textContent = ''
            m.statusEl.removeAttribute('data-kind')
            m.statusKind = null
          } else {
            m.statusEl.hidden = false
            m.statusEl.setAttribute('data-kind', kind || 'info')
            m.statusEl.textContent = text
            m.statusKind = kind || 'info'
          }
          positionReadingMenu(m)
        }

        function updateReadingMenuSelection(m, mode) {
          if (!m || m.closed) return
          const selected = normalizeReadingMode(mode)
          for (const option of m.options) {
            const checked = option.mode === selected
            option.button.setAttribute('aria-checked', checked ? 'true' : 'false')
            option.button.className = checked
              ? 'qwen-tts-reading-option is-selected'
              : 'qwen-tts-reading-option'
            option.check.textContent = checked ? '✓' : ''
          }
        }

        function focusReadingMenuOption(m, mode) {
          if (!m || m.closed || activeReadingMenu !== m) return
          const option = m.options.find((item) => item.mode === mode) || m.options[0]
          if (!option) return
          try { option.button.focus({ preventScroll: true }) } catch (_error) {
            try { option.button.focus() } catch (_ignored) { /* ignore */ }
          }
        }

        function positionReadingMenu(m) {
          if (!m || m.closed) return
          let rect = null
          try { rect = m.el.getBoundingClientRect() } catch (_error) { rect = null }
          const width = rect && Number.isFinite(rect.width) && rect.width > 0
            ? rect.width
            : READING_MENU_FALLBACK_WIDTH
          const height = rect && Number.isFinite(rect.height) && rect.height > 0
            ? rect.height
            : READING_MENU_FALLBACK_HEIGHT
          const root = doc.documentElement
          const innerWidth = Number(win.innerWidth)
          const innerHeight = Number(win.innerHeight)
          const clientWidth = root ? Number(root.clientWidth) : 0
          const clientHeight = root ? Number(root.clientHeight) : 0
          const viewportWidth = innerWidth > 0 ? innerWidth : (clientWidth > 0 ? clientWidth : 1024)
          const viewportHeight = innerHeight > 0 ? innerHeight : (clientHeight > 0 ? clientHeight : 768)
          const pos = clampReadingMenuPosition({
            x: m.anchorX,
            y: m.anchorY,
            width,
            height,
            viewportWidth,
            viewportHeight,
            margin: READING_MENU_MARGIN,
          })
          m.el.style.left = `${Math.round(pos.left)}px`
          m.el.style.top = `${Math.round(pos.top)}px`
          m.el.style.visibility = 'visible'
        }

        function cancelLatestReadingModeGet() {
          const pending = latestReadingModeGet
          latestReadingModeGet = null
          if (!pending) return
          if (pending.timer !== null) {
            clearTimeout(pending.timer)
            pending.timer = null
          }
          if (pending.controller) {
            try { pending.controller.abort() } catch (_error) { /* ignore */ }
          }
        }

        function refreshReadingMode(m) {
          if (!m || m.closed || activeReadingMenu !== m || disposed) return
          cancelLatestReadingModeGet()
          const seq = ++readingModeGetSerial
          const controller = makeAbortController()
          const cacheVersionAtStart = readingModeCacheVersion
          const request = { controller, timer: null }
          request.timer = setTimeout(() => {
            request.timer = null
            if (latestReadingModeGet !== request) return
            if (controller) {
              try { controller.abort() } catch (_error) { /* ignore */ }
            }
          }, READING_MODE_TIMEOUT_MS)
          latestReadingModeGet = request

          const settleRequest = () => {
            if (request.timer !== null) {
              clearTimeout(request.timer)
              request.timer = null
            }
            if (latestReadingModeGet === request) latestReadingModeGet = null
          }

          requestVoiceApi(`${VOICE_API_BASE}${READING_MODE_API_PATH}`, {
            method: 'GET',
            headers: { accept: 'application/json' },
            signal: controller ? controller.signal : undefined,
          }, fetchImpl).then((data) => {
            settleRequest()
            if (disposed || seq !== readingModeGetSerial) return
            if (cacheVersionAtStart !== readingModeCacheVersion) return
            const previousMode = currentReadingMode
            const nextMode = normalizeReadingMode(data && data.mode, previousMode)
            currentReadingMode = nextMode
            // A response may legitimately arrive after the menu closed: keep
            // the cache fresh but never reopen or mutate a detached menu.
            if (m.closed || activeReadingMenu !== m || m.saving) return
            const focused = doc.activeElement
            const focusedMode = focused && typeof focused.getAttribute === 'function'
              ? focused.getAttribute('data-qwen-reading-mode')
              : null
            const followSelection = focusedMode === previousMode && nextMode !== previousMode
            updateReadingMenuSelection(m, nextMode)
            if (followSelection) focusReadingMenuOption(m, nextMode)
          }, (_error) => {
            settleRequest()
            if (disposed || seq !== readingModeGetSerial) return
            if (m.closed || activeReadingMenu !== m || m.saving) return
            // Keep the cached selection; GET failure never blocks trying an option.
            setReadingMenuStatus(m, 'error', '无法读取当前模式，本地语音服务未连接')
          })
        }

        function closeReadingModeMenu(options) {
          const m = activeReadingMenu
          if (!m) return
          const restoreFocus = !options || options.restoreFocus !== false
          activeReadingMenu = null
          m.closed = true
          try { win.removeEventListener('pointerdown', m.onWindowPointerDown, true) } catch (_error) { /* ignore */ }
          try { win.removeEventListener('click', m.onWindowClick, true) } catch (_error) { /* ignore */ }
          try { win.removeEventListener('blur', m.onWindowBlur) } catch (_error) { /* ignore */ }
          try { win.removeEventListener('resize', m.onWindowResize) } catch (_error) { /* ignore */ }
          try { win.removeEventListener('scroll', m.onWindowScroll, true) } catch (_error) { /* ignore */ }
          try { win.removeEventListener('keydown', m.onMenuKeyDown, true) } catch (_error) { /* ignore */ }
          if (m.saveTimeoutTimer !== null) {
            clearTimeout(m.saveTimeoutTimer)
            m.saveTimeoutTimer = null
          }
          if (m.saveController) {
            try { m.saveController.abort() } catch (_error) { /* ignore */ }
            m.saveController = null
          }
          // A pending GET is intentionally left alive on normal close so its
          // response can still refresh the cache; cleanup cancels it explicitly.
          if (m.el && m.el.parentNode) m.el.parentNode.removeChild(m.el)
          const opener = m.opener
          m.opener = null
          if (restoreFocus && opener && isElementAttached(opener) && typeof opener.focus === 'function') {
            try { opener.focus({ preventScroll: true }) } catch (_error) {
              try { opener.focus() } catch (_ignored) { /* ignore */ }
            }
          }
        }

        async function chooseReadingMode(m, requestedMode) {
          if (disposed || !m || m.closed || activeReadingMenu !== m || m.saving) return
          if (requestedMode !== 'include' && requestedMode !== 'skip') return
          if (requestedMode === currentReadingMode) {
            closeReadingModeMenu({ restoreFocus: true })
            return
          }

          // A change supersedes any in-flight cache refresh.
          cancelLatestReadingModeGet()
          readingModeGetSerial += 1
          m.saving = true
          for (const option of m.options) option.button.disabled = true
          setReadingMenuStatus(m, 'info', '正在保存…')

          const controller = makeAbortController()
          let timedOut = false
          const timerId = setTimeout(() => {
            if (m.saveTimeoutTimer === timerId) m.saveTimeoutTimer = null
            if (m.closed || activeReadingMenu !== m) return
            timedOut = true
            if (controller) {
              try { controller.abort() } catch (_error) { /* ignore */ }
            }
          }, READING_MODE_TIMEOUT_MS)
          m.saveController = controller
          m.saveTimeoutTimer = timerId
          let data = null
          let failure = null
          try {
            data = await requestVoiceApi(`${VOICE_API_BASE}${READING_MODE_API_PATH}`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', accept: 'application/json' },
              body: JSON.stringify({ mode: requestedMode }),
              signal: controller ? controller.signal : undefined,
            }, fetchImpl)
          } catch (error) {
            failure = error
          } finally {
            if (m.saveTimeoutTimer === timerId) m.saveTimeoutTimer = null
            clearTimeout(timerId)
            if (m.saveController === controller) m.saveController = null
          }

          const responseMode = data && (data.mode === 'include' || data.mode === 'skip')
            ? data.mode
            : null
          if (!failure && !responseMode) {
            failure = new VoiceApiError('本地语音服务返回了无法识别的朗读模式，请重试。')
          }
          if (!failure && responseMode) {
            currentReadingMode = responseMode
            readingModeCacheVersion += 1
          }
          if (m.closed || activeReadingMenu !== m) return
          if (failure) {
            m.saving = false
            for (const option of m.options) option.button.disabled = false
            let message
            if (timedOut) message = '保存失败：请求超时，请重试。'
            else if (failure && failure.isVoiceApiError) {
              message = failure.message.startsWith('保存失败')
                ? failure.message
                : `保存失败：${failure.message}`
            } else message = '保存失败，请重试。'
            setReadingMenuStatus(m, 'error', message)
            focusReadingMenuOption(m, requestedMode)
            return
          }
          m.saving = false
          for (const option of m.options) option.button.disabled = false
          closeReadingModeMenu({ restoreFocus: true })
          showNotice(readingModeSwitchedNotice(responseMode), READING_MODE_NOTICE_MS, 'success')
        }

        function openReadingModeMenu(button, event) {
          if (disposed) return
          if (activeReadingMenu) closeReadingModeMenu({ restoreFocus: false })
          const model = buildReadingModeMenu(currentReadingMode)

          const menuEl = doc.createElement('div')
          menuEl.id = 'qwen-tts-reading-menu'
          menuEl.className = 'qwen-tts-reading-menu'
          menuEl.setAttribute('role', 'menu')
          menuEl.setAttribute('aria-label', model.ariaLabel)
          menuEl.setAttribute('aria-orientation', 'vertical')
          menuEl.setAttribute('data-qwen-reading-mode-menu', 'true')
          menuEl.style.visibility = 'hidden'
          menuEl.style.left = '0px'
          menuEl.style.top = '0px'

          appendModelToggle(menuEl)

          const titleEl = doc.createElement('div')
          titleEl.className = 'qwen-tts-reading-menu-title'
          titleEl.textContent = model.title
          titleEl.setAttribute('aria-hidden', 'true')
          menuEl.appendChild(titleEl)

          const options = []
          for (const item of model.options) {
            const optionEl = doc.createElement('button')
            optionEl.type = 'button'
            optionEl.className = item.checked
              ? 'qwen-tts-reading-option is-selected'
              : 'qwen-tts-reading-option'
            optionEl.setAttribute('role', 'menuitemradio')
            optionEl.setAttribute('aria-checked', item.checked ? 'true' : 'false')
            optionEl.setAttribute('data-qwen-reading-mode', item.mode)
            const checkEl = doc.createElement('span')
            checkEl.className = 'qwen-tts-reading-check'
            checkEl.setAttribute('aria-hidden', 'true')
            checkEl.textContent = item.check
            const copyEl = doc.createElement('span')
            copyEl.className = 'qwen-tts-reading-copy'
            const labelEl = doc.createElement('span')
            labelEl.className = 'qwen-tts-reading-label'
            labelEl.textContent = item.label
            const descEl = doc.createElement('span')
            descEl.className = 'qwen-tts-reading-desc'
            descEl.textContent = item.description
            copyEl.appendChild(labelEl)
            copyEl.appendChild(descEl)
            optionEl.appendChild(checkEl)
            optionEl.appendChild(copyEl)
            optionEl.addEventListener('click', (clickEvent) => {
              if (typeof clickEvent.preventDefault === 'function') clickEvent.preventDefault()
              if (typeof clickEvent.stopPropagation === 'function') clickEvent.stopPropagation()
              void chooseReadingMode(activeReadingMenu, item.mode)
            })
            menuEl.appendChild(optionEl)
            options.push({ mode: item.mode, label: item.label, button: optionEl, check: checkEl })
          }

          appendAutoReadingSwitches(menuEl)

          const statusEl = doc.createElement('div')
          statusEl.className = 'qwen-tts-reading-status'
          statusEl.setAttribute('role', 'status')
          statusEl.setAttribute('aria-live', 'polite')
          statusEl.setAttribute('aria-atomic', 'true')
          statusEl.setAttribute('data-qwen-reading-status', 'true')
          statusEl.hidden = true
          menuEl.appendChild(statusEl)

          // Keep pointer/click/contextmenu/key events inside the menu from
          // reaching application handlers; the window capture handler above
          // still sees them first for outside-click and keyboard decisions.
          menuEl.addEventListener('pointerdown', (menuEvent) => {
            if (typeof menuEvent.stopPropagation === 'function') menuEvent.stopPropagation()
          })
          menuEl.addEventListener('mousedown', (menuEvent) => {
            if (typeof menuEvent.stopPropagation === 'function') menuEvent.stopPropagation()
          })
          menuEl.addEventListener('click', (menuEvent) => {
            if (typeof menuEvent.stopPropagation === 'function') menuEvent.stopPropagation()
          })
          menuEl.addEventListener('contextmenu', (menuEvent) => {
            if (typeof menuEvent.preventDefault === 'function') menuEvent.preventDefault()
            if (typeof menuEvent.stopPropagation === 'function') menuEvent.stopPropagation()
            if (typeof menuEvent.stopImmediatePropagation === 'function') menuEvent.stopImmediatePropagation()
          })
          menuEl.addEventListener('keydown', (menuEvent) => {
            if (typeof menuEvent.stopPropagation === 'function') menuEvent.stopPropagation()
          })

          const rect = typeof button.getBoundingClientRect === 'function'
            ? button.getBoundingClientRect()
            : null
          let anchorX = event && Number.isFinite(Number(event.clientX)) ? Number(event.clientX) : 0
          let anchorY = event && Number.isFinite(Number(event.clientY)) ? Number(event.clientY) : 0
          if ((anchorX === 0 && anchorY === 0) || anchorX < 0 || anchorY < 0) {
            anchorX = rect ? rect.left + rect.width / 2 : 16
            anchorY = rect ? rect.bottom : 16
          }

          const m = {
            el: menuEl,
            options,
            statusEl,
            statusKind: null,
            opener: button,
            anchorX,
            anchorY,
            closed: false,
            saving: false,
            saveController: null,
            saveTimeoutTimer: null,
          }

          m.onWindowPointerDown = (pointerEvent) => {
            if (m.closed || activeReadingMenu !== m) return
            const target = pointerEvent && pointerEvent.target
            if (target && m.el.contains(target)) return
            closeReadingModeMenu({ restoreFocus: true })
          }
          m.onWindowClick = (clickEvent) => {
            if (m.closed || activeReadingMenu !== m) return
            const target = clickEvent && clickEvent.target
            if (target && m.el.contains(target)) return
            closeReadingModeMenu({ restoreFocus: true })
          }
          m.onWindowBlur = () => {
            if (m.closed || activeReadingMenu !== m) return
            closeReadingModeMenu({ restoreFocus: true })
          }
          m.onWindowResize = () => {
            if (m.closed || activeReadingMenu !== m) return
            closeReadingModeMenu({ restoreFocus: true })
          }
          m.onWindowScroll = (scrollEvent) => {
            if (m.closed || activeReadingMenu !== m) return
            const target = scrollEvent && scrollEvent.target
            if (target && m.el.contains(target)) return
            closeReadingModeMenu({ restoreFocus: true })
          }
          m.onMenuKeyDown = (keyEvent) => {
            if (m.closed || activeReadingMenu !== m) return
            const key = keyEvent.key
            if (key === 'Escape') {
              if (typeof keyEvent.preventDefault === 'function') keyEvent.preventDefault()
              if (typeof keyEvent.stopPropagation === 'function') keyEvent.stopPropagation()
              if (typeof keyEvent.stopImmediatePropagation === 'function') keyEvent.stopImmediatePropagation()
              closeReadingModeMenu({ restoreFocus: true })
              return
            }
            if (key === 'Tab') {
              closeReadingModeMenu({ restoreFocus: false })
              return
            }
            const target = keyEvent.target
            // Let the speed range input handle its own arrows/Home/End natively.
            if (target && typeof target.matches === 'function' && target.matches('[data-qwen-speed-slider]')) return
            const targetOption = target && typeof target.closest === 'function'
              ? target.closest('[data-qwen-reading-mode]')
              : null
            const active = doc.activeElement
            const activeOption = active && typeof active.closest === 'function'
              ? active.closest('[data-qwen-reading-mode]')
              : null
            const inside = Boolean((target && m.el.contains(target)) || (active && m.el.contains(active)))
            if (!inside) return
            if (key === 'ArrowDown' || key === 'ArrowUp' || key === 'Home' || key === 'End') {
              if (typeof keyEvent.preventDefault === 'function') keyEvent.preventDefault()
              if (typeof keyEvent.stopPropagation === 'function') keyEvent.stopPropagation()
              if (typeof keyEvent.stopImmediatePropagation === 'function') keyEvent.stopImmediatePropagation()
              if (m.saving) return
              const focused = targetOption || activeOption
              const currentIndex = focused
                ? m.options.findIndex((option) => option.button === focused)
                : Math.max(0, m.options.findIndex((option) => option.button === active))
              const next = m.options[nextReadingMenuIndex(currentIndex, key, m.options.length)]
              if (next) {
                try { next.button.focus({ preventScroll: true }) } catch (_error) {
                  try { next.button.focus() } catch (_ignored) { /* ignore */ }
                }
              }
              return
            }
            if (key === 'Enter' || key === ' ' || key === 'Spacebar') {
              const focused = targetOption || activeOption
              const option = focused
                ? m.options.find((item) => item.button === focused)
                : m.options.find((item) => item.button === active)
              if (!option) return
              if (typeof keyEvent.preventDefault === 'function') keyEvent.preventDefault()
              if (typeof keyEvent.stopPropagation === 'function') keyEvent.stopPropagation()
              if (typeof keyEvent.stopImmediatePropagation === 'function') keyEvent.stopImmediatePropagation()
              void chooseReadingMode(m, option.mode)
            }
          }

          activeReadingMenu = m
          ;(doc.body || doc.documentElement).appendChild(menuEl)
          win.addEventListener('pointerdown', m.onWindowPointerDown, true)
          win.addEventListener('click', m.onWindowClick, true)
          win.addEventListener('blur', m.onWindowBlur)
          win.addEventListener('resize', m.onWindowResize)
          win.addEventListener('scroll', m.onWindowScroll, true)
          win.addEventListener('keydown', m.onMenuKeyDown, true)
          positionReadingMenu(m)
          focusReadingMenuOption(m, currentReadingMode)
          refreshReadingMode(m)
        }

        function onContextMenuCapture(event) {
          if (disposed || !event) return
          const target = event.target
          const button = target && typeof target.closest === 'function'
            ? target.closest('button[data-read-aloud]')
            : null
          if (!button) return
          if (typeof event.preventDefault === 'function') event.preventDefault()
          if (typeof event.stopPropagation === 'function') event.stopPropagation()
          if (typeof event.stopImmediatePropagation === 'function') event.stopImmediatePropagation()
          try {
            openReadingModeMenu(button, event)
          } catch (error) {
            warnClient('failed to open reading mode menu:', error && error.message ? error.message : error)
            closeReadingModeMenu({ restoreFocus: false })
          }
        }

        /* ---------------------- DOM mutation reconciliation ---------------- */

        function reconcileReadAloudState() {
          if (disposed) return
          if (paused) {
            if (!pausedButton || !isElementAttached(pausedButton)
              || !isActivePhase(pausedButton.getAttribute('data-read-aloud'))
              || !pausedContext || !isContextUsable(pausedContext)) {
              resetPauseState()
              return
            }
            // React rerenders may overwrite aria-label/title or strip our data attr.
            decoratePausedButton(pausedButton)
            return
          }
          if (gesture && gesture.isPending()) {
            const button = gesture.pendingButton()
            if (!button || !isElementAttached(button)
              || !isActivePhase(button.getAttribute('data-read-aloud'))) {
              gesture.cancel()
            }
          }
        }

        /* ----------------------- custom voice trigger(s) ------------------- */

        function createVoiceTrigger(select, group) {
          const button = doc.createElement('button')
          button.type = 'button'
          button.className = 'qwen-tts-voice-manager'
          button.setAttribute('data-qwen-voice-manager', 'trigger')
          button.setAttribute('aria-label', '管理自定义音色')
          button.title = '自定义音色 · 本地音色制作'
          button.textContent = '＋ 自定义音色'
          button.addEventListener('click', (event) => {
            if (typeof event.preventDefault === 'function') event.preventDefault()
            if (typeof event.stopPropagation === 'function') event.stopPropagation()
            openVoiceModal()
          })
          try {
            const preview = group.querySelector && group.querySelector('button[data-read-aloud]')
            const rect = preview && typeof preview.getBoundingClientRect === 'function'
              ? preview.getBoundingClientRect()
              : (typeof select.getBoundingClientRect === 'function' ? select.getBoundingClientRect() : null)
            const height = rect && Number.isFinite(rect.height) ? rect.height : 0
            if (height >= 20 && height <= 56) {
              button.style.height = `${height}px`
              button.style.minHeight = `${height}px`
            }
          } catch (_error) { /* sizing is best effort */ }
          return button
        }

        function syncVoiceButtons() {
          if (disposed) return
          const selects = findVoiceSelects(doc)
          const groups = new Set()
          for (const select of selects) {
            if (select.parentElement) groups.add(select.parentElement)
          }
          if (typeof doc.querySelectorAll === 'function') {
            for (const trigger of Array.from(doc.querySelectorAll(TRIGGER_SELECTOR))) {
              if (trigger.closest && trigger.closest(MODAL_SCOPE_SELECTOR)) continue
              if (!trigger.parentElement || !groups.has(trigger.parentElement)) {
                try { trigger.remove() } catch (_error) { /* ignore */ }
              }
            }
          }
          const handled = new Set()
          for (const select of selects) {
            const group = select.parentElement
            if (!group || handled.has(group)) continue
            handled.add(group)
            if (typeof group.querySelector === 'function' && group.querySelector(TRIGGER_SELECTOR)) continue
            try {
              // Append after React-managed children so reconciliation indices of
              // the official label/select/preview nodes do not shift.
              group.appendChild(createVoiceTrigger(select, group))
            } catch (error) {
              warnClient('failed to inject custom voice trigger:', error && error.message ? error.message : error)
            }
          }
        }

        function queueSync() {
          if (disposed || syncQueued) return
          syncQueued = true
          Promise.resolve().then(() => {
            syncQueued = false
            if (disposed) return
            try { reconcileReadAloudState() } catch (error) {
              warnClient('read-aloud reconciliation failed:', error && error.message ? error.message : error)
            }
            try { syncVoiceButtons() } catch (error) {
              warnClient('voice trigger sync failed:', error && error.message ? error.message : error)
            }
          })
        }

        /* ----------------------- custom voice modal ------------------------ */

        function clearModalMessage(m) {
          if (!m || m.closed) return
          m.message.hidden = true
          m.message.textContent = ''
          m.message.removeAttribute('data-kind')
          m.message.setAttribute('role', 'status')
        }

        function setModalMessage(m, kind, text) {
          if (!m || m.closed || activeModal !== m) return
          m.message.hidden = false
          m.message.textContent = text
          m.message.setAttribute('data-kind', kind)
          m.message.setAttribute('role', kind === 'error' ? 'alert' : 'status')
          try { m.message.scrollIntoView({ block: 'nearest' }) } catch (_error) { /* ignore */ }
        }

        function updateFileMeta(m, file) {
          if (file) {
            const sizeText = formatBytes(file.size)
            const tooBig = Number(file.size) > UPLOAD_LIMIT_BYTES
            m.fileMeta.textContent = `已选择：${file.name || '未命名文件'}（${sizeText}）${tooBig ? ' · 超过 150 MB 上限，请更换文件' : ''}`
          } else {
            m.fileMeta.textContent = EMPTY_FILE_META
          }
        }

        function selectModalFile(m, file) {
          if (m.closed) return
          m.selectedFile = file || null
          updateFileMeta(m, m.selectedFile)
          clearModalMessage(m)
        }

        function clearElapsed(m) {
          if (m.elapsedTimer !== null) {
            clearInterval(m.elapsedTimer)
            m.elapsedTimer = null
          }
        }

        function updateElapsedMessage(m) {
          if (!m || m.closed || activeModal !== m || !m.submitting) return
          const seconds = Math.max(0, Math.floor((Date.now() - m.startedAt) / 1000))
          setModalMessage(m, 'info', `上传并提取音色中… 已用时 ${seconds} 秒。首次载入声音模型时可能需要稍久，请勿关闭窗口。`)
        }

        function setModalSubmitting(m, submitting) {
          m.submitting = submitting
          m.submitBtn.disabled = submitting
          m.nameInput.disabled = submitting
          m.fileInput.disabled = submitting
          m.refArea.disabled = submitting
          m.submitBtn.textContent = submitting ? '上传并提取音色中…' : '开始训练音色'
          clearElapsed(m)
          if (submitting) {
            m.startedAt = Date.now()
            updateElapsedMessage(m)
            m.elapsedTimer = setInterval(() => updateElapsedMessage(m), 1000)
          }
        }

        function resetDeleteConfirm(m) {
          if (!m) return
          if (m.pendingDeleteTimer !== null) {
            clearTimeout(m.pendingDeleteTimer)
            m.pendingDeleteTimer = null
          }
          const pending = m.pendingDelete
          m.pendingDelete = null
          if (pending && pending.btn) {
            try {
              pending.btn.disabled = false
              pending.btn.className = 'qwen-tts-btn qwen-tts-delete'
              pending.btn.textContent = '删除'
              pending.btn.setAttribute('aria-label', `删除自定义音色 ${pending.name}`)
              pending.btn.title = ''
            } catch (_error) { /* ignore */ }
          }
        }

        function cancelPendingSwitch(m) {
          if (!m || !m.cancelSwitch) return
          const cancel = m.cancelSwitch
          m.cancelSwitch = null
          try { cancel() } catch (_error) { /* ignore */ }
        }

        function closeVoiceModal() {
          const m = activeModal
          if (!m) return
          activeModal = null
          m.closed = true
          cancelPendingSwitch(m)
          resetDeleteConfirm(m)
          clearElapsed(m)
          for (const controller of Array.from(m.controllers)) {
            try { controller.abort() } catch (_error) { /* ignore */ }
          }
          m.controllers.clear()
          m.listController = null
          m.submitController = null
          if (m.onDocKeyDown) {
            try { doc.removeEventListener('keydown', m.onDocKeyDown, true) } catch (_error) { /* ignore */ }
          }
          if (m.overlay && m.overlay.parentNode) m.overlay.parentNode.removeChild(m.overlay)
          const previous = m.previousFocus
          m.previousFocus = null
          if (previous && previous !== doc.body && isElementAttached(previous)
            && typeof previous.focus === 'function') {
            try { previous.focus({ preventScroll: true }) } catch (_error) { /* ignore */ }
          }
        }

        function make(tag, className, text) {
          const el = doc.createElement(tag)
          if (className) el.className = className
          if (text !== undefined) el.textContent = text
          return el
        }

        function attachModalEvents(m) {
          m.overlay.addEventListener('click', (event) => {
            if (typeof event.stopPropagation === 'function') event.stopPropagation()
            if (event.target === m.overlay) closeVoiceModal()
          })
          m.overlay.addEventListener('pointerdown', (event) => {
            if (typeof event.stopPropagation === 'function') event.stopPropagation()
          })
          m.overlay.addEventListener('mousedown', (event) => {
            if (typeof event.stopPropagation === 'function') event.stopPropagation()
          })
          m.overlay.addEventListener('keydown', (event) => {
            if (typeof event.stopPropagation === 'function') event.stopPropagation()
          })
          m.overlay.addEventListener('wheel', (event) => {
            const body = m.body
            const inside = body && typeof body.contains === 'function' && body.contains(event.target)
            if (!inside && typeof event.preventDefault === 'function') event.preventDefault()
          }, { passive: false })

          m.closeX.addEventListener('click', (event) => {
            if (typeof event.stopPropagation === 'function') event.stopPropagation()
            closeVoiceModal()
          })
          m.cancelBtn.addEventListener('click', (event) => {
            if (typeof event.stopPropagation === 'function') event.stopPropagation()
            closeVoiceModal()
          })
          m.refreshBtn.addEventListener('click', (event) => {
            if (typeof event.stopPropagation === 'function') event.stopPropagation()
            if (!m.refreshBtn.disabled) void loadVoices(m)
          })

          m.nameInput.addEventListener('input', () => {
            if (!m.message.hidden) clearModalMessage(m)
          })
          m.refArea.addEventListener('input', () => {
            if (!m.message.hidden) clearModalMessage(m)
          })
          m.fileInput.addEventListener('change', () => {
            const files = m.fileInput.files
            selectModalFile(m, files && files.length > 0 ? files[0] : null)
          })
          m.fileBox.addEventListener('dragover', (event) => {
            if (typeof event.preventDefault === 'function') event.preventDefault()
            if (typeof event.stopPropagation === 'function') event.stopPropagation()
            m.fileBox.className = 'qwen-tts-file-box is-dragover'
          })
          m.fileBox.addEventListener('dragleave', (event) => {
            if (typeof event.stopPropagation === 'function') event.stopPropagation()
            m.fileBox.className = 'qwen-tts-file-box'
          })
          m.fileBox.addEventListener('drop', (event) => {
            if (typeof event.preventDefault === 'function') event.preventDefault()
            if (typeof event.stopPropagation === 'function') event.stopPropagation()
            m.fileBox.className = 'qwen-tts-file-box'
            const files = event.dataTransfer && event.dataTransfer.files
            if (files && files.length > 0) selectModalFile(m, files[0])
          })

          m.form.addEventListener('submit', (event) => {
            if (typeof event.preventDefault === 'function') event.preventDefault()
            if (typeof event.stopPropagation === 'function') event.stopPropagation()
            if (m.closed || m.submitting) return
            void submitVoice(m)
          })

          m.onDocKeyDown = (event) => {
            if (m.closed || activeModal !== m) return
            if (event.key !== 'Escape') return
            if (typeof event.preventDefault === 'function') event.preventDefault()
            if (typeof event.stopPropagation === 'function') event.stopPropagation()
            if (typeof event.stopImmediatePropagation === 'function') event.stopImmediatePropagation()
            closeVoiceModal()
          }
        }

        function openVoiceModal() {
          if (activeModal) {
            try { activeModal.dialog.focus({ preventScroll: true }) } catch (_error) { /* ignore */ }
            return
          }
          const previousFocus = doc.activeElement || null
          const overlay = make('div', 'qwen-tts-voice-modal-overlay')
          overlay.setAttribute('data-qwen-voice-modal', 'true')

          const dialog = make('div', 'qwen-tts-modal')
          dialog.setAttribute('role', 'dialog')
          dialog.setAttribute('aria-modal', 'true')
          dialog.setAttribute('aria-labelledby', 'qwen-tts-modal-title')
          dialog.setAttribute('aria-describedby', 'qwen-tts-modal-intro')
          dialog.setAttribute('tabindex', '-1')

          const header = make('div', 'qwen-tts-modal-header')
          const heading = make('div', 'qwen-tts-modal-heading')
          const title = make('h2', 'qwen-tts-modal-title', '自定义音色 · 本地音色制作')
          title.id = 'qwen-tts-modal-title'
          const subtitle = make('p', 'qwen-tts-modal-subtitle', '用一段清晰人声，制作只属于你的本地朗读音色')
          heading.appendChild(title)
          heading.appendChild(subtitle)
          const closeX = make('button', 'qwen-tts-modal-close', '×')
          closeX.type = 'button'
          closeX.setAttribute('aria-label', '关闭自定义音色窗口')
          closeX.title = '关闭'
          header.appendChild(heading)
          header.appendChild(closeX)

          const body = make('div', 'qwen-tts-modal-body')
          const intro = make('p', 'qwen-tts-intro',
            '用约 5–15 秒清晰人声音频或视频，本机提取音色特征生成可复用音色；不修改模型权重，超过 15 秒自动取前 15 秒。建议使用单人、少背景噪声的参考片段。')
          intro.id = 'qwen-tts-modal-intro'
          const tip = make('p', 'qwen-tts-tip',
            '支持 WAV / MP3 / FLAC / M4A / AAC / OGG / OPUS 音频，以及 MP4 / MOV / MKV / WEBM / AVI 等含音轨视频。若文件无法解码、没有可用音轨或时长不足约 3 秒，会给出错误提示；单个文件请不超过 150 MB。')

          const form = make('form', 'qwen-tts-form')
          form.setAttribute('novalidate', '')
          form.noValidate = true

          const nameLabel = make('label', 'qwen-tts-label', '音色名称')
          nameLabel.setAttribute('for', 'qwen-tts-voice-name')
          const requiredMark = make('span', 'qwen-tts-required', '*')
          requiredMark.setAttribute('aria-hidden', 'true')
          nameLabel.appendChild(requiredMark)
          const nameInput = make('input', 'qwen-tts-input')
          nameInput.id = 'qwen-tts-voice-name'
          nameInput.type = 'text'
          nameInput.maxLength = 24
          nameInput.placeholder = '小美'
          nameInput.autocomplete = 'off'
          nameInput.setAttribute('autocomplete', 'off')
          nameInput.spellcheck = false

          const fileLabel = make('label', 'qwen-tts-label', '参考音频或视频')
          fileLabel.setAttribute('for', 'qwen-tts-voice-file')
          const fileBox = make('div', 'qwen-tts-file-box')
          const fileInput = make('input', 'qwen-tts-file-input')
          fileInput.id = 'qwen-tts-voice-file'
          fileInput.type = 'file'
          fileInput.accept = FILE_ACCEPT
          fileInput.setAttribute('accept', FILE_ACCEPT)
          const fileMeta = make('div', 'qwen-tts-file-meta', EMPTY_FILE_META)
          fileBox.appendChild(fileInput)
          fileBox.appendChild(fileMeta)
          const fileHint = make('div', 'qwen-tts-hint',
            '建议约 5–15 秒；也可以把文件拖到上方区域。至少约 3 秒，超过 15 秒将自动截取前 15 秒。')

          const refLabel = make('label', 'qwen-tts-label', '参考文本（可选）')
          refLabel.setAttribute('for', 'qwen-tts-voice-ref-text')
          const refArea = make('textarea', 'qwen-tts-textarea')
          refArea.id = 'qwen-tts-voice-ref-text'
          refArea.rows = 3
          refArea.maxLength = 2000
          refArea.placeholder = '参考音频/视频里说的原话（可选，填了可提升相似度；留空则只用音色特征）'
          refArea.setAttribute('placeholder', '参考音频/视频里说的原话（可选，填了可提升相似度；留空则只用音色特征）')
          const refHint = make('div', 'qwen-tts-hint',
            '填写时请尽量与参考片段原话一致；留空也可以制作音色。')

          const message = make('div', 'qwen-tts-message')
          message.hidden = true
          message.setAttribute('role', 'status')
          message.setAttribute('aria-live', 'polite')
          message.setAttribute('aria-atomic', 'true')

          const actions = make('div', 'qwen-tts-form-actions')
          const cancelBtn = make('button', 'qwen-tts-btn', '取消')
          cancelBtn.type = 'button'
          const submitBtn = make('button', 'qwen-tts-btn qwen-tts-btn-primary', '开始训练音色')
          submitBtn.type = 'submit'
          actions.appendChild(cancelBtn)
          actions.appendChild(submitBtn)

          form.appendChild(nameLabel)
          form.appendChild(nameInput)
          form.appendChild(fileLabel)
          form.appendChild(fileBox)
          form.appendChild(fileHint)
          form.appendChild(refLabel)
          form.appendChild(refArea)
          form.appendChild(refHint)
          form.appendChild(message)
          form.appendChild(actions)

          const library = make('section', 'qwen-tts-library')
          library.setAttribute('aria-label', '已有音色')
          const libraryHead = make('div', 'qwen-tts-library-head')
          const libraryTitle = make('h3', 'qwen-tts-library-title', '已有音色')
          const refreshBtn = make('button', 'qwen-tts-btn qwen-tts-refresh', '刷新列表')
          refreshBtn.type = 'button'
          libraryHead.appendChild(libraryTitle)
          libraryHead.appendChild(refreshBtn)
          const listEl = make('div', 'qwen-tts-voice-list')
          listEl.setAttribute('aria-live', 'polite')
          library.appendChild(libraryHead)
          library.appendChild(listEl)

          body.appendChild(intro)
          body.appendChild(tip)
          body.appendChild(form)
          body.appendChild(library)
          dialog.appendChild(header)
          dialog.appendChild(body)
          overlay.appendChild(dialog)

          const m = {
            overlay,
            dialog,
            body,
            form,
            nameInput,
            fileBox,
            fileInput,
            fileMeta,
            refArea,
            message,
            cancelBtn,
            submitBtn,
            closeX,
            refreshBtn,
            listEl,
            closed: false,
            submitting: false,
            selectedFile: null,
            startedAt: 0,
            elapsedTimer: null,
            controllers: new Set(),
            listController: null,
            submitController: null,
            voices: [],
            activeVoice: null,
            listError: null,
            pendingDelete: null,
            pendingDeleteTimer: null,
            deleting: new Set(),
            cancelSwitch: null,
            previousFocus,
            onDocKeyDown: null,
          }
          attachModalEvents(m)
          activeModal = m
          ;(doc.body || doc.documentElement).appendChild(overlay)
          doc.addEventListener('keydown', m.onDocKeyDown, true)
          try { nameInput.focus({ preventScroll: true }) } catch (_error) { /* ignore */ }
          void loadVoices(m)
        }

        /* -------------------------- voice library ------------------------- */

        function renderVoiceRow(m, voice) {
          const row = make('div', 'qwen-tts-voice-row')
          row.setAttribute('data-qwen-voice-id', voice.id)
          const info = make('div', 'qwen-tts-voice-info')
          const nameLine = make('div', 'qwen-tts-voice-name-line')
          const nameEl = make('span', 'qwen-tts-voice-name', voice.name || voice.id)
          nameLine.appendChild(nameEl)

          const kindTag = make('span', 'qwen-tts-tag', voice.builtin ? '内置' : '自定义')
          kindTag.setAttribute('data-kind', voice.builtin ? 'builtin' : 'custom')
          nameLine.appendChild(kindTag)
          if (!voice.builtin && voice.hasRefText) {
            const refTag = make('span', 'qwen-tts-tag', '含参考文本')
            nameLine.appendChild(refTag)
          }
          if (m.activeVoice === voice.id) {
            const activeTag = make('span', 'qwen-tts-tag', '当前使用')
            activeTag.setAttribute('data-kind', 'active')
            nameLine.appendChild(activeTag)
          }
          info.appendChild(nameLine)

          const metaParts = []
          if (voice.builtin) {
            metaParts.push('内置音色，不可删除')
          } else {
            if (voice.name !== voice.id) metaParts.push(`ID：${voice.id}`)
            if (Number.isFinite(Number(voice.durationSec)) && Number(voice.durationSec) > 0) {
              metaParts.push(`参考片段约 ${formatDuration(voice.durationSec)}`)
            } else {
              metaParts.push('自定义音色')
            }
            const created = formatCreatedDate(voice.createdAt)
            if (created) metaParts.push(`创建于 ${created}`)
          }
          const meta = make('div', 'qwen-tts-voice-meta', metaParts.join(' · '))
          info.appendChild(meta)
          row.appendChild(info)

          if (!voice.builtin) {
            const displayName = voice.name || voice.id
            const del = make('button', 'qwen-tts-btn qwen-tts-delete', '删除')
            del.type = 'button'
            del.setAttribute('data-qwen-voice-delete', voice.id)
            del.setAttribute('aria-label', `删除自定义音色 ${displayName}`)
            del.addEventListener('click', (event) => {
              if (typeof event.preventDefault === 'function') event.preventDefault()
              if (typeof event.stopPropagation === 'function') event.stopPropagation()
              handleDeleteClick(m, voice, del)
            })
            row.appendChild(del)
          }
          return row
        }

        function renderVoiceList(m, loading) {
          if (!m || m.closed) return
          resetDeleteConfirm(m)
          const list = m.listEl
          while (list.firstChild) list.removeChild(list.firstChild)
          if (loading) {
            m.refreshBtn.disabled = true
            list.appendChild(make('div', 'qwen-tts-voice-empty', '正在读取音色列表…'))
            return
          }
          m.refreshBtn.disabled = false
          if (m.listError) {
            const errorEl = make('div', 'qwen-tts-voice-empty', `读取音色列表失败：${m.listError}`)
            errorEl.setAttribute('data-kind', 'error')
            errorEl.setAttribute('role', 'alert')
            list.appendChild(errorEl)
            return
          }
          if (m.voices.length === 0) {
            list.appendChild(make('div', 'qwen-tts-voice-empty', '暂无可用音色，请确认本地朗读服务已启动。'))
            return
          }
          for (const voice of m.voices) list.appendChild(renderVoiceRow(m, voice))
        }

        async function loadVoices(m) {
          if (!m || m.closed || activeModal !== m) return
          if (m.listController) {
            try { m.listController.abort() } catch (_error) { /* ignore */ }
            m.controllers.delete(m.listController)
            m.listController = null
          }
          const controller = makeAbortController()
          if (controller) {
            m.listController = controller
            m.controllers.add(controller)
          }
          m.listError = null
          renderVoiceList(m, true)
          try {
            const data = await requestVoiceApi(`${VOICE_API_BASE}/voices`, {
              method: 'GET',
              headers: { accept: 'application/json' },
              signal: controller ? controller.signal : undefined,
            }, fetchImpl)
            if (m.closed || activeModal !== m || (controller && m.listController !== controller)) return
            if (!Array.isArray(data.voices)) {
              throw new VoiceApiError('音色列表响应格式异常，请稍后重试。')
            }
            m.voices = normalizeVoiceList(data.voices)
            m.activeVoice = typeof data.activeVoice === 'string' ? data.activeVoice : null
            m.listError = null
            renderVoiceList(m, false)
          } catch (error) {
            if (m.closed || activeModal !== m || isAbortError(error)) return
            if (controller && m.listController !== controller) return
            m.listError = error && error.isVoiceApiError
              ? error.message
              : '读取音色列表失败，请稍后重试。'
            renderVoiceList(m, false)
          } finally {
            if (controller && m.listController === controller) {
              m.listController = null
              m.controllers.delete(controller)
            }
          }
        }

        function handleDeleteClick(m, voice, button) {
          if (m.closed || m.deleting.has(voice.id)) return
          if (m.pendingDelete && m.pendingDelete.id === voice.id && m.pendingDelete.btn === button) {
            if (m.pendingDeleteTimer !== null) {
              clearTimeout(m.pendingDeleteTimer)
              m.pendingDeleteTimer = null
            }
            m.pendingDelete = null
            button.disabled = true
            button.className = 'qwen-tts-btn qwen-tts-delete'
            button.textContent = '删除中…'
            button.title = ''
            button.setAttribute('aria-label', `删除自定义音色 ${voice.name || voice.id}`)
            void deleteVoice(m, voice, button)
            return
          }
          resetDeleteConfirm(m)
          const displayName = voice.name || voice.id
          const prompt = `再次点击“确认删除”以移除音色“${displayName}”。`
          m.pendingDelete = { id: voice.id, btn: button, name: displayName }
          button.className = 'qwen-tts-btn qwen-tts-delete is-confirming'
          button.textContent = '确认删除'
          button.setAttribute('aria-label', `再次点击确认删除音色 ${displayName}`)
          button.title = '再次点击确认删除'
          setModalMessage(m, 'info', prompt)
          m.pendingDeleteTimer = setTimeout(() => {
            m.pendingDeleteTimer = null
            if (m.closed || activeModal !== m) return
            const stillShown = !m.message.hidden && m.message.getAttribute('data-kind') === 'info'
              && m.message.textContent === prompt
            resetDeleteConfirm(m)
            if (stillShown) setModalMessage(m, 'info', '已取消删除。')
          }, 5000)
        }

        async function deleteVoice(m, voice, button) {
          if (!m || m.closed || activeModal !== m || m.deleting.has(voice.id)) return
          m.deleting.add(voice.id)
          const selectedNow = findVoiceSelects(doc).some((select) => select.value === voice.id)
          const wasActive = m.activeVoice === voice.id || selectedNow
          const controller = makeAbortController()
          if (controller) m.controllers.add(controller)
          let failure = null
          try {
            await requestVoiceApi(`${VOICE_API_BASE}/voices/${encodeURIComponent(voice.id)}`, {
              method: 'DELETE',
              headers: { accept: 'application/json' },
              signal: controller ? controller.signal : undefined,
            }, fetchImpl)
          } catch (error) {
            failure = error
          } finally {
            m.deleting.delete(voice.id)
            if (controller) m.controllers.delete(controller)
          }
          if (m.closed || activeModal !== m) return
          if (failure) {
            if (isAbortError(failure)) return
            warnClient('failed to delete voice:', failure && failure.isVoiceApiError ? failure.message : (failure && failure.name ? failure.name : 'unknown'))
            const displayName = voice.name || voice.id
            if (isElementAttached(button)) {
              button.disabled = false
              button.textContent = '删除'
              button.className = 'qwen-tts-btn qwen-tts-delete'
              button.title = ''
              button.setAttribute('aria-label', `删除自定义音色 ${displayName}`)
            }
            const failureMessage = failure && failure.isVoiceApiError
              ? failure.message
              : '请稍后重试。'
            setModalMessage(m, 'error', failureMessage.startsWith('删除失败') ? failureMessage : `删除失败：${failureMessage}`)
            return
          }
          const displayName = voice.name || voice.id
          let successText = `已删除音色“${displayName}”。`
          if (wasActive) {
            successText += '该音色正在使用或已被选中，朗读服务可能已自动回退到内置音色 gemini；本窗口不会强制改写官方下拉框，如未刷新请重新打开设置页。'
          }
          setModalMessage(m, 'success', successText)
          await loadVoices(m)
        }

        /* ---------------------- create voice workflow --------------------- */

        function validateVoiceForm(m) {
          const name = m.nameInput.value.trim()
          if (!name) return { error: '请填写音色名称。' }
          if (name.length > 24) return { error: '音色名称不能超过 24 个字符。' }
          const file = m.selectedFile
          if (!file) return { error: '请选择参考音频或视频文件。' }
          const size = Number(file.size)
          if (!Number.isFinite(size) || size <= 0) return { error: '参考文件为空，请选择有效的音频或视频文件。' }
          if (size > UPLOAD_LIMIT_BYTES) {
            return { error: `文件大小为 ${formatBytes(size)}，超过 150 MB 上限，请截取更短的片段后再试。` }
          }
          const refText = m.refArea.value.trim()
          if (refText.length > 2000) return { error: '参考文本过长，请控制在 2000 字以内。' }
          return { name, file, refText }
        }

        function resetCreateForm(m) {
          m.nameInput.value = ''
          m.refArea.value = ''
          m.fileInput.value = ''
          m.selectedFile = null
          updateFileMeta(m, null)
        }

        async function submitVoice(m) {
          if (!m || m.closed || activeModal !== m || m.submitting) return
          const checked = validateVoiceForm(m)
          if (checked.error) {
            setModalMessage(m, 'error', checked.error)
            return
          }
          cancelPendingSwitch(m)
          resetDeleteConfirm(m)
          setModalSubmitting(m, true)
          const controller = makeAbortController()
          m.submitController = controller
          if (controller) m.controllers.add(controller)
          const url = buildVoiceCreateUrl({
            name: checked.name,
            filename: checked.file.name || 'audio',
            refText: checked.refText,
            language: 'Chinese',
          })
          let data = null
          let failure = null
          try {
            data = await requestVoiceApi(url, {
              method: 'POST',
              headers: { 'Content-Type': 'application/octet-stream' },
              body: checked.file,
              signal: controller ? controller.signal : undefined,
            }, fetchImpl)
          } catch (error) {
            failure = error
          } finally {
            if (controller) m.controllers.delete(controller)
            if (m.submitController === controller) m.submitController = null
          }
          if (m.closed || activeModal !== m) return
          setModalSubmitting(m, false)
          if (failure) {
            if (isAbortError(failure)) return
            warnClient('failed to create voice:',
              failure && failure.isVoiceApiError ? failure.status || failure.message : (failure && failure.name ? failure.name : 'unknown'))
            setModalMessage(m, 'error', `创建失败：${failure && failure.isVoiceApiError ? failure.message : '上传失败，请稍后重试。'}`)
            return
          }
          const created = data && data.voice
          if (!created || typeof created.id !== 'string' || !created.id) {
            setModalMessage(m, 'error', '本地语音服务返回了异常结果：缺少新音色 ID，请刷新列表确认是否已创建。')
            void loadVoices(m)
            return
          }
          const id = created.id
          const durationText = formatDuration(created.durationSec)
          const createdText = `音色“${id}”已创建${durationText ? `（参考片段约 ${durationText}）` : ''}`
          resetCreateForm(m)
          setModalMessage(m, 'success', `${createdText}，正在等待官方音色列表刷新并切换…`)
          void loadVoices(m)
          const polledModal = m
          m.cancelSwitch = createOfficialVoiceSwitchPoller({
            document: doc,
            window: win,
            id,
            timeoutMs: VOICE_SWITCH_TIMEOUT_MS,
            intervalMs: VOICE_SWITCH_INTERVAL_MS,
            onDone: (switched) => {
              if (polledModal.closed || activeModal !== polledModal) return
              polledModal.cancelSwitch = null
              if (switched) {
                setModalMessage(polledModal, 'success',
                  `${createdText}，已切换到该音色。关闭窗口后点击试听即可。`)
              } else {
                setModalMessage(polledModal, 'success',
                  `${createdText}。已创建，请在音色下拉框选择 ${id}。`)
              }
            },
          })
        }

        /* ------------------- all-prose / continuous auto reader ------------------- */
        const AUTO_PREFS_KEY = 'qwen-tts.auto-read-prefs.v1'
        const AUTO_SINGLE_CLICK_MS = 230
        const AUTO_DOUBLE_CLICK_MS = 300
        const AUTO_IDLE_FLUSH_MS = 850
        let autoPrefs = { readAll: false, continuous: false }
        try {
          const saved = JSON.parse(win.localStorage.getItem(AUTO_PREFS_KEY) || 'null')
          if (saved && typeof saved === 'object') autoPrefs = { readAll: saved.readAll === true, continuous: saved.continuous === true }
        } catch (_error) { /* storage may be unavailable */ }
        let autoDisposed = false
        let autoRunner = null
        let autoAudio = null
        let currentModelEnabled = false
        let modelConfirmState = null
        const AUTO_SPEED_KEY = 'qwen-tts.playback-speed.v1'
        let autoSpeed = 1
        try {
          const savedSpeed = win.localStorage.getItem(AUTO_SPEED_KEY)
          if (savedSpeed !== null) autoSpeed = normalizeAutoSpeed(savedSpeed)
        } catch (_error) { /* storage may be unavailable */ }
        let autoStatusEl = null
        let autoStatusTimer = null
        let autoScanTimer = null
        let autoObserver = null
        let autoWatchReady = false
        let autoNodeStates = new Map()
        let autoSuppressedKeys = new Set()
        let autoFinalReadKeys = new Set()
        let autoClickTimer = null
        let autoSpeedReflowTimer = null
        let autoPointerDownButton = null
        let autoPointerDownAt = 0
        let autoAwaitFirstResponses = false
        let autoTrackedResponseEls = new Set()
        let autoTrackedResponseKeys = new Set()
        let autoPausedByNavigation = false
        let autoLastTitle = typeof doc.title === 'string' ? doc.title : ''
        let autoLastSessionId = null
        let autoButtonStyleEl = null
        const autoStyledButtons = new Set()

        function ensureAutoButtonStyle() {
          if (autoButtonStyleEl) return
          autoButtonStyleEl = doc.createElement('style')
          autoButtonStyleEl.id = 'qwen-tts-auto-button-style'
          autoButtonStyleEl.textContent = [
            'button[data-read-aloud][data-qwen-auto-state]{position:relative!important;color:#4d8dff!important;border-radius:8px!important;background:rgba(77,141,255,.12)!important;box-shadow:inset 0 0 0 1px rgba(77,141,255,.55)!important;}',
            'button[data-read-aloud][data-qwen-auto-state] > svg{display:inline-block!important;visibility:visible!important;opacity:1!important;color:#4d8dff!important;fill:currentColor!important;pointer-events:none!important;}',
            'button[data-read-aloud][data-qwen-auto-state="playing"] > svg{animation:qwen-auto-breathe 1.15s ease-in-out infinite!important;}',
            'button[data-read-aloud][data-qwen-auto-state="paused"] > svg{display:none!important;}',
            'button[data-read-aloud][data-qwen-auto-state="paused"]::after{content:"";position:absolute;left:50%;top:50%;width:3px;height:12px;border-radius:1.5px;background:#4d8dff!important;box-shadow:5px 0 0 #4d8dff!important;transform:translate(-4px,-50%);pointer-events:none;}',
            '@keyframes qwen-auto-breathe{0%,100%{opacity:1;}50%{opacity:.62;}}',
          ].join('\n')
          ;(doc.head || doc.documentElement).appendChild(autoButtonStyleEl)
        }

        function setAutoButtonVisual(button, state) {
          if (!button || typeof button.getAttribute !== 'function') return
          const wanted = state === 'paused' ? 'paused' : 'playing'
          // Only touch the DOM on an actual state change. React owns the button's
          // children and hover/tooltip re-renders must never fight our decoration.
          if (button.getAttribute('data-qwen-auto-state') === wanted && autoStyledButtons.has(button)) return
          ensureAutoButtonStyle()
          autoStyledButtons.add(button)
          button.setAttribute('data-qwen-auto-state', wanted)
        }

        function clearAutoButtonVisual(button) {
          if (!button) return
          autoStyledButtons.delete(button)
          try { if (button.hasAttribute('data-qwen-auto-state')) button.removeAttribute('data-qwen-auto-state') } catch (_error) { /* ignore */ }
        }

        function restoreAutoButtonVisual() {
          const buttons = Array.from(autoStyledButtons)
          autoStyledButtons.clear()
          for (const button of buttons) clearAutoButtonVisual(button)
        }

        function paintContinuousButtons() {
          if (!currentModelEnabled) { restoreAutoButtonVisual(); return }
          if (autoDisposed || !autoPrefs.continuous) return
          const state = autoRunner && autoRunner.paused ? 'paused' : 'playing'
          let buttons = []
          try { buttons = Array.from(doc.querySelectorAll('button[data-read-aloud]')) } catch (_error) { buttons = [] }
          for (const button of buttons) {
            if (!button.closest || !button.closest('[data-chat-turn]')) continue
            setAutoButtonVisual(button, state)
          }
        }

        function ensureContinuousRunner() {
          if (!currentModelEnabled) return null
          if (!autoPrefs.continuous || autoDisposed) return autoRunner
          if (!autoRunner || autoRunner.stopped) {
            try { startAutoRunner('continuous', null) } catch (_error) { return autoRunner }
          }
          return autoRunner
        }

        function saveAutoPrefs() {
          try { win.localStorage.setItem(AUTO_PREFS_KEY, JSON.stringify(autoPrefs)) } catch (_error) { /* ignore */ }
        }

        function ensureAutoAudio() {
          if (autoDisposed) return null
          // A paused runner must stay silent across unrelated pointerdown gestures
          // (e.g. clicking the chat input). Only toggleAutoPause() may resume it.
          if (autoRunner && !autoRunner.stopped && autoRunner.paused) return autoAudio
          const Ctor = win.AudioContext || win.webkitAudioContext
          if (typeof Ctor !== 'function') return null
          try {
            if (!autoAudio || autoAudio.state === 'closed') autoAudio = new Ctor()
            if (autoAudio && autoAudio.state === 'suspended' && typeof autoAudio.resume === 'function') {
              const pending = autoAudio.resume()
              if (pending && typeof pending.catch === 'function') pending.catch(() => {})
            }
            return autoAudio
          } catch (_error) { return null }
        }

        function hideAutoStatus() {
          if (autoStatusEl) autoStatusEl.style.display = 'none'
        }

        function updateAutoStatus() {
          if (autoDisposed) return
          // React may rerender the composer dock; re-attach our inline status/notice chip if needed.
          if (badgeEl) placeBadgeInComposer()
          if (!currentModelEnabled) {
            hideAutoStatus()
            if (autoStatusEl) autoStatusEl.style.display = 'none'
            restoreAutoButtonVisual()
            return
          }
          const r = autoRunner
          if (!r || r.stopped) {
            hideAutoStatus()
            if (autoPrefs.continuous && !autoDisposed) { ensureContinuousRunner(); paintContinuousButtons() }
            else if (!autoPrefs.continuous) restoreAutoButtonVisual()
            return
          }
          const audible = r.paused || r.processing || r.queue.length > 0
            || (autoAudio && autoAudio.state !== 'closed' && (r.end - autoAudio.currentTime) > 0.05)
          if (!audible) {
            hideAutoStatus()
            if (r.button) { clearAutoButtonVisual(r.button); r.button = null }
            if (r.kind === 'manual-all') r.kind = 'continuous'
            if (autoPrefs.continuous) paintContinuousButtons()
            return
          }
          if (r.button && r.button.isConnected !== false) setAutoButtonVisual(r.button, r.paused ? 'paused' : 'playing')
          if (autoPrefs.continuous) paintContinuousButtons()
          // At most one composer chip is visible: transient notices take priority,
          // then the live auto-reader status returns after the notice expires.
          if (notice) { hideAutoStatus(); return }
          const dock = doc.querySelector('[data-composer-dock]')
          if (!dock || !dock.isConnected) { hideAutoStatus(); return }
          if (!autoStatusEl) {
            autoStatusEl = doc.createElement('div')
            autoStatusEl.id = 'qwen-tts-auto-status'
            autoStatusEl.setAttribute('role', 'status')
            autoStatusEl.setAttribute('aria-live', 'polite')
            autoStatusEl.setAttribute('aria-atomic', 'true')
            autoStatusEl.style.cssText = [
              'display:none', 'align-items:center', 'justify-content:center', 'gap:5px',
              'height:22px', 'box-sizing:border-box', 'max-width:min(360px,46vw)',
              'padding:0 10px', 'margin:0', 'border-radius:999px', 'pointer-events:none', 'cursor:default', 'user-select:none',
              'background:rgba(77,141,255,.13)', 'color:var(--dsw-alias-label-primary,CanvasText)',
              'border:1px solid rgba(77,141,255,.34)',
              'font:500 12px/1.2 system-ui,-apple-system,"Segoe UI","Microsoft YaHei",sans-serif',
              'white-space:nowrap', 'overflow:hidden', 'text-overflow:ellipsis',
            ].join(';')
          }
          // Live inside the chat composer's own dock row instead of floating over replies.
          if (autoStatusEl.parentElement !== dock) dock.appendChild(autoStatusEl)
          const speedTag = normalizeAutoSpeed(autoSpeed).toFixed(1) + '×'
          const statusText = r.paused
            ? '朗读已暂停'
            : r.kind === 'manual-all'
              ? (autoPrefs.readAll ? '正在朗读全部正文 · ' : '朗读中 · ') + speedTag
              : '朗读中 · ' + speedTag
          // Only write when the text actually changes: textContent always replaces the text
          // node, and every such write wakes the auto-read MutationObserver.
          if (autoStatusEl.textContent !== statusText) autoStatusEl.textContent = statusText
          if (autoStatusEl.style.display !== 'inline-flex') autoStatusEl.style.display = 'inline-flex'
        }

        function stopAutoRunner(options) {
          const r = autoRunner
          if (!r) { hideAutoStatus(); return }
          r.stopped = true
          autoRunner = null
          try { r.abort.abort() } catch (_error) { /* ignore */ }
          for (const source of r.sources) { try { source.stop() } catch (_error) { /* ignore */ } }
          r.sources.clear()
          if (Array.isArray(r.scheduled)) r.scheduled = []
          r.queue.length = 0
          if (options && options.suppress && autoPrefs.continuous) {
            for (const key of autoNodeStates.keys()) autoSuppressedKeys.add(key)
          }
          if (autoClickTimer) { win.clearTimeout(autoClickTimer); autoClickTimer = null }
          restoreAutoButtonVisual()
          if (autoAudio && autoAudio.state === 'suspended') {
            try { const p = autoAudio.resume(); if (p && typeof p.catch === 'function') p.catch(() => {}) } catch (_error) { /* ignore */ }
          }
          hideAutoStatus()
          if (autoPrefs.continuous && currentModelEnabled && !autoDisposed) {
            try { ensureContinuousRunner(); paintContinuousButtons() } catch (_error) { /* ignore */ }
          }
        }

        function startAutoRunner(kind, button) {
          const ctx = ensureAutoAudio()
          if (!ctx) throw new Error('AudioContext unavailable')
          const runner = {
            kind, button: button || null, stopped: false, paused: false, queue: [], processing: false,
            abort: new (win.AbortController || AbortController)(), sources: new Set(), scheduled: [], end: 0, lastClickAt: 0,
          }
          autoRunner = runner
          if (button) {
            runner.button = button
            setAutoButtonVisual(button, 'playing')
            // The queue is filled immediately after this function returns; do not call
            // updateAutoStatus yet, or it sees an idle/inaudible runner and clears the
            // just-bound button before the first chunk is enqueued.
          } else {
            updateAutoStatus()
          }
          return runner
        }

        function scheduleAutoSamples(runner, samples, raw, rawSpeed, when) {
          const ctx = autoAudio
          if (!ctx || runner.stopped || !samples || samples.length === 0) return null
          try {
            const buffer = ctx.createBuffer(1, samples.length, 24000)
            buffer.getChannelData(0).set(samples)
            const source = ctx.createBufferSource()
            source.buffer = buffer
            source.connect(ctx.destination)
            const start = when !== undefined ? when : Math.max(runner.end, ctx.currentTime + 0.04)
            source.start(start)
            const record = { source, buffer, raw, rawSpeed, start, end: start + buffer.duration, speed: 1 }
            runner.end = record.end
            runner.sources.add(source)
            if (!Array.isArray(runner.scheduled)) runner.scheduled = []
            runner.scheduled.push(record)
            source.addEventListener('ended', () => {
              const idx = runner.scheduled.indexOf(record)
              if (idx >= 0) runner.scheduled.splice(idx, 1)
              runner.sources.delete(source)
              updateAutoStatus()
            }, { once: true })
            return record
          } catch (error) {
            warnClient('auto reader schedule failed:', error && error.message ? error.message : error)
            return null
          }
        }

        function scheduleAutoPcm(runner, bytes) {
          const count = bytes.byteLength >> 1
          if (count <= 0) return
          try {
            const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
            const raw = new Float32Array(count)
            for (let i = 0; i < count; i++) raw[i] = view.getInt16(i * 2, true) / 32768
            const rate = normalizeAutoSpeed(autoSpeed)
            const output = rate === 1 ? raw : wsolaStretchPcm(raw, rate)
            scheduleAutoSamples(runner, output, raw, rate)
          } catch (error) {
            warnClient('auto reader schedule failed:', error && error.message ? error.message : error)
          }
        }

        // Re-stretch the remaining buffered source audio at the new WSOLA rate from the
        // current playback position. AudioBuffers already queued cannot be retimed in place.
        function reflowAutoRunnerSpeed(speed) {
          const runner = autoRunner
          const ctx = autoAudio
          if (!runner || runner.stopped || !ctx || ctx.state === 'closed') return
          const rate = normalizeAutoSpeed(speed)
          const records = Array.isArray(runner.scheduled) ? runner.scheduled.slice().sort((a, b) => a.start - b.start) : []
          const now = ctx.currentTime
          const pieces = []
          let total = 0
          for (const rec of records) {
            const raw = rec.raw
            if (!(raw instanceof Float32Array) || raw.length === 0) continue
            let rawOffset = 0
            const rawRate = Number.isFinite(rec.rawSpeed) && rec.rawSpeed > 0 ? rec.rawSpeed : 1
            if (now >= rec.start) rawOffset = Math.floor((now - rec.start) * 24000 * rawRate)
            if (rawOffset >= raw.length - 1) continue
            if (rawOffset < 0) rawOffset = 0
            const piece = raw.subarray(rawOffset)
            pieces.push(piece)
            total += piece.length
          }
          for (const rec of records) {
            try { rec.source.stop() } catch (_error) { /* ignore */ }
            try { rec.source.disconnect() } catch (_error) { /* ignore */ }
          }
          runner.sources.clear()
          runner.scheduled = []
          let cursor = now + 0.03
          if (total > 0) {
            const combined = new Float32Array(total)
            let at = 0
            for (const piece of pieces) { combined.set(piece, at); at += piece.length }
            const output = rate === 1 ? combined : wsolaStretchPcm(combined, rate)
            const rec = scheduleAutoSamples(runner, output, combined, rate, cursor)
            if (rec) cursor = rec.end
          }
          runner.end = cursor
          updateAutoStatus()
        }

        async function speakAutoChunk(runner, text) {
          let selectedVoice = ''
          try {
            const healthResponse = await win.fetch(VOICE_API_BASE + '/health', { signal: runner.abort.signal, cache: 'no-store' })
            if (healthResponse.ok) {
              const health = await healthResponse.json()
              if (health && typeof health.preferredVoice === 'string') selectedVoice = health.preferredVoice
            }
          } catch (error) {
            if (runner.stopped || (error && error.name === 'AbortError')) return
          }
          if (runner.stopped) return
          const requestBody = selectedVoice ? { text, language: 'Chinese', voice: selectedVoice } : { text, language: 'Chinese' }
          const response = await win.fetch(VOICE_API_BASE + '/synthesize', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(requestBody), signal: runner.abort.signal,
          })
          if (!response.ok) {
            let message = '本地语音服务返回 HTTP ' + response.status
            try { const body = await response.json(); message = body.message || body.error || message } catch (_error) { /* ignore */ }
            throw new Error(message)
          }
          if (runner.stopped) return
          const reader = response.body && typeof response.body.getReader === 'function' ? response.body.getReader() : null
          let bytes
          if (!reader) {
            bytes = new Uint8Array(await response.arrayBuffer())
          } else {
            const chunks = []
            let length = 0
            try {
              for (;;) {
                const part = await reader.read()
                if (part.done) break
                if (runner.stopped) { try { await reader.cancel() } catch (_error) { /* ignore */ } return }
                if (part.value && part.value.byteLength > 0) { chunks.push(part.value); length += part.value.byteLength }
              }
            } finally {
              try { reader.releaseLock() } catch (_error) { /* ignore */ }
            }
            bytes = new Uint8Array(length)
            let offset = 0
            for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length }
          }
          if (runner.stopped) return
          const even = bytes.byteLength - (bytes.byteLength % 2)
          const count = even >> 1
          if (count <= 0) return
          const view = new DataView(bytes.buffer, bytes.byteOffset, even)
          const raw = new Float32Array(count)
          for (let i = 0; i < count; i++) raw[i] = view.getInt16(i * 2, true) / 32768
          const rate = normalizeAutoSpeed(autoSpeed)
          const output = rate === 1 ? raw : wsolaStretchPcm(raw, rate)
          scheduleAutoSamples(runner, output, raw, rate)
          updateAutoStatus()
        }
        function pumpAutoRunner(runner) {
          if (!runner || runner.processing || runner.stopped) return
          runner.processing = true
          updateAutoStatus()
          ;(async () => {
            try {
              while (!runner.stopped && runner.queue.length > 0) {
                const text = runner.queue.shift()
                if (text) await speakAutoChunk(runner, text)
              }
            } catch (error) {
              if (!runner.stopped && error && error.name !== 'AbortError') {
                warnClient('auto reader synthesis failed:', error.message || error)
                showNotice('自动朗读合成失败：' + (error.message || String(error)), 4500, 'error')
              }
            } finally {
              runner.processing = false
              if (autoRunner === runner) updateAutoStatus()
            }
          })()
        }

        function hasReadableAutoText(text) {
          return /[\p{L}\p{N}]/u.test(String(text || ''))
        }

        function enqueueAutoSpeech(text, kind) {
          const cleaned = String(text || '').replace(/\s+/g, ' ').trim()
          if (!cleaned || !hasReadableAutoText(cleaned) || autoDisposed || !currentModelEnabled) return
          if (!autoPrefs.continuous && kind === 'continuous') return
          try {
            let runner = autoRunner
            if (!runner || runner.stopped) runner = startAutoRunner(kind || 'continuous', null)
            runner.queue.push(cleaned)
            pumpAutoRunner(runner)
            updateAutoStatus()
          } catch (error) {
            warnClient('auto reader enqueue failed:', error && error.message ? error.message : error)
          }
        }

        function drainAutoPending(state, force) {
          let guard = 0
          while (state.pending && guard++ < 30) {
            const pending = state.pending
            let cut = -1
            const strong = /[。！？!?；;\n]/.exec(pending)
            if (strong) cut = strong.index + 1
            if (cut < 0 && pending.length >= 14) {
              const weak = /[，,：:、]/g
              let match
              while ((match = weak.exec(pending)) !== null) {
                if (match.index + 1 > 40) break
                if (match.index + 1 >= 9) cut = match.index + 1
              }
              if (cut > 0 && pending.length < 24 && !force) cut = -1
            }
            if (cut < 0 && pending.length >= 100) {
              cut = pending.lastIndexOf(' ', 90)
              if (cut < 30) cut = 90
            }
            if (cut > 0) {
              const piece = pending.slice(0, cut).trim()
              state.pending = pending.slice(cut).replace(/^\s+/, '')
              enqueueAutoSpeech(piece, 'continuous')
              continue
            }
            break
          }
          if (force && state.pending && state.pending.trim()) {
            const piece = state.pending.trim()
            state.pending = ''
            enqueueAutoSpeech(piece, 'continuous')
          }
        }

        function currentConversationSessionId() {
          try {
            const seat = doc.querySelector('[data-conversation-region="chat"][data-conversation-session], [data-conversation-session]')
            if (!seat) return null
            const value = seat.getAttribute('data-conversation-session')
            return value ? value : null
          } catch (_error) { return null }
        }

        function autoResponseNodes() {
          try {
            // 0.4 omits data-chat-group-part on unsplit response steps ('response' is only set on split parts);
            // exclude reasoning parts and empty placeholder seats only.
            return Array.from(doc.querySelectorAll('[data-chat-flow-kind="assistant-step"]:not([data-chat-group-part="reasoning"]):not([data-chat-empty])'))
          } catch (_error) { return [] }
        }

        function autoNodeKey(el, index) {
          return el.getAttribute('data-chat-flow-key') || el.getAttribute('data-chat-node-key') || ('response-' + String(index))
        }

        function trackAutoNodes(nodes) {
          autoTrackedResponseEls = new Set(nodes)
          autoTrackedResponseKeys = new Set(nodes.map((el, index) => autoNodeKey(el, index)))
          const sessionNow = currentConversationSessionId()
          if (sessionNow !== null) autoLastSessionId = sessionNow
        }

        function hasConversationNavigated(sessionNow, nodes) {
          if (sessionNow !== null) {
            // Exact session identity: immune to virtual-list element recycling, DOM remounts and title badge changes.
            return autoLastSessionId !== null && sessionNow !== autoLastSessionId
          }
          // Fallback only while the chat container is unmounted: compare stable string node keys,
          // never DOM Element references.
          if (autoTrackedResponseKeys.size > 0 && nodes.length > 0) {
            return !nodes.some((el, index) => autoTrackedResponseKeys.has(autoNodeKey(el, index)))
          }
          return false
        }

        function extractAutoResponseText(el) {
          try {
            const clone = el.cloneNode(true)
            clone.querySelectorAll('button, svg, style, script, [role="button"], [aria-hidden="true"], [data-variant="think"], pre, table, img, video, audio').forEach((x) => x.remove())
            return String(clone.textContent || '').replace(/[\u200B-\u200D\uFEFF]/g, '').replace(/\s+/g, ' ').trim()
          } catch (_error) { return '' }
        }

        function resetAutoWatcherBaseline() {
          autoNodeStates = new Map()
          autoSuppressedKeys = new Set()
          autoFinalReadKeys = new Set()
          const nodes = autoResponseNodes()
          const now = Date.now()
          trackAutoNodes(nodes)
          // Enabled on a non-conversation page (e.g. plugin settings): the first batch of
          // reply blocks that appears after returning to a conversation is existing history,
          // not new output. Baseline it instead of reading old replies aloud.
          autoAwaitFirstResponses = autoPrefs.continuous && nodes.length === 0
          nodes.forEach((el, index) => {
            const key = autoNodeKey(el, index)
            const text = extractAutoResponseText(el)
            autoNodeStates.set(key, { seen: text, pending: '', lastChange: now })
            autoFinalReadKeys.add(key)
          })
          autoWatchReady = true
        }

        function scanAutoResponses() {
          if (autoDisposed || !autoPrefs.continuous || !autoWatchReady) return
          const nodes = autoResponseNodes()
          const now = Date.now()
          const sessionNow = currentConversationSessionId()
          const navigated = hasConversationNavigated(sessionNow, nodes)
          if (navigated) {
            // Conversation switched: keep continuous mode enabled but automatically PAUSE it.
            // The old conversation's audio is released, the new history is baselined, and
            // the user must click a speaker once to resume auto-reading in the new dialog.
            autoLastTitle = typeof doc.title === 'string' ? doc.title : ''
            stopAutoRunner({ suppress: false })
            resetAutoWatcherBaseline()
            trackAutoNodes(nodes)
            autoAwaitFirstResponses = false
            if (autoPrefs.continuous) {
              ensureContinuousRunner()
              if (autoRunner) autoRunner.paused = true
              autoPausedByNavigation = true
              try { const pending = autoAudio && autoAudio.suspend(); if (pending && typeof pending.catch === 'function') pending.catch(() => {}) } catch (_error) { /* ignore */ }
              updateAutoStatus()
            }
            return
          }
          trackAutoNodes(nodes)
          if (autoAwaitFirstResponses) {
            if (nodes.length === 0) return
            resetAutoWatcherBaseline()
            autoAwaitFirstResponses = false
            return
          }
          if (autoPausedByNavigation && autoRunner && autoRunner.paused) {
            // Stay paused until the user explicitly resumes. Track the new text as already
            // seen so resuming does not replay content produced while paused.
            nodes.forEach((el, index) => {
              const key = autoNodeKey(el, index)
              const text = extractAutoResponseText(el)
              autoNodeStates.set(key, { seen: text, pending: '', lastChange: now })
              autoFinalReadKeys.add(key)
            })
            return
          }
          const visibleKeys = new Set()
          nodes.forEach((el, index) => {
            const key = autoNodeKey(el, index)
            visibleKeys.add(key)
            const text = extractAutoResponseText(el)
            let state = autoNodeStates.get(key)
            if (!state) {
              state = { seen: '', pending: '', lastChange: now }
              autoNodeStates.set(key, state)
              if (autoSuppressedKeys.has(key)) { state.seen = text; return }
            }
            if (!text) return
            if (text === state.seen) {
              if (autoPrefs.readAll && state.pending && now - state.lastChange >= AUTO_IDLE_FLUSH_MS) drainAutoPending(state, true)
              return
            }
            let fresh = ''
            if (text.startsWith(state.seen)) fresh = text.slice(state.seen.length)
            else {
              let prefix = 0
              const max = Math.min(text.length, state.seen.length)
              while (prefix < max && text.charCodeAt(prefix) === state.seen.charCodeAt(prefix)) prefix++
              if (text.length <= state.seen.length && prefix < state.seen.length * 0.5) { state.seen = text; return }
              fresh = text.slice(prefix)
            }
            state.seen = text
            if (autoSuppressedKeys.has(key)) return
            if (autoPrefs.readAll && fresh) {
              state.pending = (state.pending ? state.pending + ' ' : '') + fresh.replace(/^\s+/, '')
              state.lastChange = now
              drainAutoPending(state, false)
            }
          })
          if (autoPrefs.readAll) {
            for (const [key, state] of autoNodeStates) {
              if (!visibleKeys.has(key)) continue
              if (state.pending && now - state.lastChange >= AUTO_IDLE_FLUSH_MS) drainAutoPending(state, true)
            }
          } else {
            // "Only final prose": wait until the turn exposes read-aloud controls (finalized), then speak only its last response block.
            const finalizedTurns = new Set()
            for (const button of Array.from(doc.querySelectorAll('button[data-read-aloud]'))) {
              const seat = button.closest && button.closest('[data-chat-turn]')
              if (seat) finalizedTurns.add(seat.getAttribute('data-chat-turn'))
            }
            const lastByTurn = new Map()
            nodes.forEach((el, index) => {
              const turn = el.getAttribute('data-chat-turn')
              if (turn === null) return
              const key = autoNodeKey(el, index)
              const state = autoNodeStates.get(key)
              const text = state ? state.seen : ''
              if (text) lastByTurn.set(turn, { key, state, text })
            })
            for (const [turn, last] of lastByTurn) {
              if (!finalizedTurns.has(turn) || autoFinalReadKeys.has(last.key) || autoSuppressedKeys.has(last.key)) continue
              autoFinalReadKeys.add(last.key)
              if (last.state) { last.state.seen = last.text; last.state.pending = '' }
              enqueueAutoSpeech(last.text, 'continuous')
            }
          }
        }

        function pauseImmediatelyIfNavigated() {
          if (autoDisposed) return
          const manualActive = Boolean(autoRunner && !autoRunner.stopped && autoRunner.kind === 'manual-all')
          const titleNow = typeof doc.title === 'string' ? doc.title : ''
          const nodes = autoResponseNodes()
          // Always keep the conversation baseline current, even while idle. Otherwise the
          // first manual read starts against a stale/empty baseline, and its own DOM updates
          // are misclassified as a conversation switch, aborting the first click.
          if (!autoPrefs.continuous && !manualActive) {
            autoLastTitle = titleNow
            trackAutoNodes(nodes)
            return
          }
          if (!hasConversationNavigated(currentConversationSessionId(), nodes)) {
            trackAutoNodes(nodes)
            return
          }
          // Commit the new baseline BEFORE touching the DOM/status below. updateAutoStatus()
          // rewrites textContent, which synchronously queues another MutationObserver micro<｜place▁holder▁no▁217｜>
          // callback while this one is still on the stack; without committing the baseline
          // first, the same navigation is detected again on every callback and the renderer
          // spins forever in a microtask loop (window freezes). Also mirrors the full
          // navigation transition that scanAutoResponses() performs for the debounced path.
          autoLastTitle = titleNow
          trackAutoNodes(nodes)
          // Silence the old conversation NOW (before the 140ms scan debounce) so switching
          // never leaks even a syllable from the previous chat. The scan only finalizes state.
          stopAutoRunner({ suppress: false })
          resetAutoWatcherBaseline()
          autoAwaitFirstResponses = false
          if (autoPrefs.continuous) {
            ensureContinuousRunner()
            if (autoRunner) autoRunner.paused = true
            autoPausedByNavigation = true
            try { const pending = autoAudio && autoAudio.state === 'running' && autoAudio.suspend(); if (pending && typeof pending.catch === 'function') pending.catch(() => {}) } catch (_error) { /* ignore */ }
            updateAutoStatus()
          } else {
            restoreAutoButtonVisual()
            hideAutoStatus()
          }
        }

        function queueAutoScan() {
          if (autoDisposed) return
          pauseImmediatelyIfNavigated()
          if (!autoPrefs.continuous) return
          if (autoScanTimer) return
          autoScanTimer = win.setTimeout(() => { autoScanTimer = null; scanAutoResponses() }, 140)
        }

        function playLatestTurnProse(runner) {
          try {
            const nodes = autoResponseNodes()
            if (nodes.length === 0) return false
            let chosen
            if (autoPrefs.readAll) {
              const tail = nodes[nodes.length - 1]
              const turn = tail.getAttribute('data-chat-turn')
              chosen = turn === null ? [tail] : nodes.filter((el) => el.getAttribute('data-chat-turn') === turn)
            } else {
              chosen = [nodes[nodes.length - 1]]
            }
            const whole = chosen.map(extractAutoResponseText).filter(Boolean).join('。 ').trim()
            if (!whole) return false
            let pending = whole
            let safety = 0
            while (pending && safety++ < 500) {
              let cut = -1
              const strong = /[。！？!?；;\n]/.exec(pending)
              if (strong) cut = strong.index + 1
              if (cut < 0 && pending.length >= 14) {
                const weak = /[，,：:、]/g; let m
                while ((m = weak.exec(pending)) !== null) { if (m.index + 1 > 70) break; if (m.index + 1 >= 9) cut = m.index + 1 }
              }
              if (cut < 0 && pending.length >= 100) { cut = pending.lastIndexOf(' ', 90); if (cut < 30) cut = 90 }
              if (cut > 0) {
                const piece = pending.slice(0, cut).replace(/\s+/g, ' ').trim()
                pending = pending.slice(cut).replace(/^\s+/, '')
                if (piece && hasReadableAutoText(piece)) runner.queue.push(piece)
              } else {
                const piece = pending.replace(/\s+/g, ' ').trim()
                pending = ''
                if (piece && hasReadableAutoText(piece)) runner.queue.push(piece)
              }
            }
            pumpAutoRunner(runner)
            updateAutoStatus()
            return true
          } catch (error) {
            warnClient('auto reader latest-turn start failed:', error && error.message ? error.message : error)
            return false
          }
        }

        function toggleAutoPause() {
          const runner = autoRunner
          if (!runner || runner.stopped) return
          if (runner.paused) {
            const wasPausedByNavigation = autoPausedByNavigation
            runner.paused = false
            autoPausedByNavigation = false
            try { const pending = autoAudio && autoAudio.resume(); if (pending && typeof pending.catch === 'function') pending.catch(() => {}) } catch (_error) { /* ignore */ }
            if (autoPrefs.continuous) {
              resetAutoWatcherBaseline()
              autoAwaitFirstResponses = false
              // Returning from the automatic switch-pause: pressing the blue pause icon means
              // "start reading in this conversation now", so speak the latest reply's prose.
              if (wasPausedByNavigation) playLatestTurnProse(runner)
            }
          } else {
            runner.paused = true
            try { const pending = autoAudio && autoAudio.suspend(); if (pending && typeof pending.catch === 'function') pending.catch(() => {}) } catch (_error) { /* ignore */ }
          }
          if (runner.button) setAutoButtonVisual(runner.button, runner.paused ? 'paused' : 'playing')
          updateAutoStatus()
        }

        function onAutoClickCapture(event) {
          if (autoDisposed || !event || bypassStop) return
          const target = event.target
          const button = target && typeof target.closest === 'function' ? target.closest('button[data-read-aloud]') : null
          if (!button) {
            if (event.isTrusted !== false) { autoPointerDownButton = null; autoPointerDownAt = 0 }
            return
          }
          // A real pointer click must be on this button's own rectangle. Synthetic/retargeted
          // clicks or anything passing through from another control must never toggle reading.
          const targetInside = target === button || (typeof button.contains === 'function' && button.contains(target))
          if (!targetInside) return
          // Enter/Space on the focused button produce a click with detail=0 and (0,0) coordinates.
          const keyboardActivation = event.detail === 0 && doc.activeElement === button
          if (!keyboardActivation) {
            if (event.isTrusted === false) return
            const rect = typeof button.getBoundingClientRect === 'function' ? button.getBoundingClientRect() : null
            const x = Number(event.clientX)
            const y = Number(event.clientY)
            if (!rect || !Number.isFinite(x) || !Number.isFinite(y)
              || x < rect.left - 1 || x > rect.right + 1 || y < rect.top - 1 || y > rect.bottom + 1) return
            // The gesture must have STARTED on this very button. A click synthesized or
            // retargeted from anywhere else has no matching pointerdown and is ignored.
            const downButton = autoPointerDownButton
            const downAge = Date.now() - autoPointerDownAt
            autoPointerDownButton = null
            autoPointerDownAt = 0
            if (!downButton || downButton !== button || downAge < 0 || downAge > 1500) return
          }
          if (!currentModelEnabled) {
            event.preventDefault(); event.stopPropagation(); if (typeof event.stopImmediatePropagation === 'function') event.stopImmediatePropagation()
            showNotice('本地语音模型已关闭，请右键朗读喇叭并选择「开启」后再朗读', 3200, 'error')
            return
          }
          const now = Date.now()
          const turnSeatForAuto = typeof button.closest === 'function' ? button.closest('[data-chat-turn]') : null
          if (autoPrefs.continuous && turnSeatForAuto) {
            event.preventDefault(); event.stopPropagation(); if (typeof event.stopImmediatePropagation === 'function') event.stopImmediatePropagation()
            if (paused || doc.querySelector('button[data-read-aloud="loading"], button[data-read-aloud="playing"]')) stopOfficialReaderForAuto()
            let runner = autoRunner
            if (!runner || runner.stopped) runner = ensureContinuousRunner()
            if (!runner) return
            if (!runner.button) runner.button = button
            // Continuous mode: every click toggles pause/resume immediately. No delayed
            // pseudo double-click arbitration here, so displayed state always matches audio.
            if (autoClickTimer) { win.clearTimeout(autoClickTimer); autoClickTimer = null }
            toggleAutoPause()
            return
          }
          const manualRunner = autoRunner && !autoRunner.stopped && autoRunner.kind === 'manual-all' ? autoRunner : null
          if (manualRunner && manualRunner.button === button) {
            // Same speaker: immediate pause/resume. A second click within the double-click
            // window stops the manual reading entirely.
            event.preventDefault(); event.stopPropagation(); if (typeof event.stopImmediatePropagation === 'function') event.stopImmediatePropagation()
            if (autoClickTimer) { win.clearTimeout(autoClickTimer); autoClickTimer = null }
            const previousClick = Number(manualRunner.lastClickAt) || 0
            if (previousClick && now - previousClick <= AUTO_DOUBLE_CLICK_MS) {
              stopAutoRunner({ suppress: false })
              return
            }
            toggleAutoPause()
            if (autoRunner === manualRunner) manualRunner.lastClickAt = Date.now()
            return
          }
          // Clicking a different speaker (including one in another conversation) ends the
          // previous manual reading before the new one starts.
          if (manualRunner) stopAutoRunner({ suppress: false })
          if (button.getAttribute('data-read-aloud') === 'idle') {
            const turnSeat = button.closest('[data-chat-turn]')
            if (!turnSeat) return
            if (paused || doc.querySelector('button[data-read-aloud="loading"], button[data-read-aloud="playing"]')) stopOfficialReaderForAuto()
            const turn = turnSeat.getAttribute('data-chat-turn')
            const nodes = autoResponseNodes().filter((el) => el.getAttribute('data-chat-turn') === turn)
            const allParts = nodes.map(extractAutoResponseText).filter(Boolean)
            // "只读最后的正文" reads the closing prose block only; "读出所有正文" reads
            // every narration/final prose block of this turn. Both use our speed-aware player.
            const parts = autoPrefs.readAll ? allParts : (allParts.length > 0 ? [allParts[allParts.length - 1]] : [])
            if (parts.length === 0) return
            event.preventDefault(); event.stopPropagation(); if (typeof event.stopImmediatePropagation === 'function') event.stopImmediatePropagation()
            if (autoRunner) stopAutoRunner()
            if (autoPrefs.continuous) {
              nodes.forEach((el, index) => {
                const key = autoNodeKey(el, index)
                const text = extractAutoResponseText(el)
                autoNodeStates.set(key, { seen: text, pending: '', lastChange: now })
                autoFinalReadKeys.add(key)
              })
            }
            autoLastTitle = typeof doc.title === 'string' ? doc.title : ''
            trackAutoNodes(autoResponseNodes())
            try {
              const runner = startAutoRunner('manual-all', button)
              const whole = parts.join('。 ')
              const scratch = { pending: whole, lastChange: now }
              let safety = 0
              while (scratch.pending && safety++ < 500) {
                const before = scratch.pending
                const pending = scratch.pending
                let cut = -1
                const strong = /[。！？!?；;\n]/.exec(pending)
                if (strong) cut = strong.index + 1
                if (cut < 0 && pending.length >= 14) {
                  const weak = /[，,：:、]/g; let m
                  while ((m = weak.exec(pending)) !== null) { if (m.index + 1 > 70) break; if (m.index + 1 >= 9) cut = m.index + 1 }
                }
                if (cut < 0 && pending.length >= 100) { cut = pending.lastIndexOf(' ', 90); if (cut < 30) cut = 90 }
                if (cut > 0) {
                  const piece = pending.slice(0, cut).trim(); scratch.pending = pending.slice(cut).replace(/^\s+/, '')
                  const cleaned = piece.replace(/\s+/g, ' ').trim()
                  if (cleaned && hasReadableAutoText(cleaned)) runner.queue.push(cleaned)
                } else {
                  const cleaned = pending.replace(/\s+/g, ' ').trim(); scratch.pending = ''
                  if (cleaned && hasReadableAutoText(cleaned)) runner.queue.push(cleaned)
                }
                if (scratch.pending === before) break
              }
              pumpAutoRunner(runner)
              updateAutoStatus()
            } catch (error) {
              showNotice('无法开始朗读：' + (error.message || String(error)), 4000, 'error')
            }
          }
        }

        function refreshModelPowerState(paint) {
          try {
            const ctrl = new (win.AbortController || AbortController)()
            const timer = win.setTimeout(() => { try { ctrl.abort() } catch (_error) { /* ignore */ } }, 3000)
            win.fetch(VOICE_API_BASE + '/engine', { signal: ctrl.signal, headers: { accept: 'application/json' } })
              .then(async (res) => (res.ok ? res.json() : null))
              .then((data) => {
                if (autoDisposed || !data || typeof data.enabled !== 'boolean') return
                currentModelEnabled = data.enabled === true
                if (typeof paint === 'function') paint()
                updateAutoStatus()
              })
              .catch(() => {})
              .finally(() => win.clearTimeout(timer))
          } catch (_error) { /* ignore */ }
        }

        function closeModelConfirm() {
          const m = modelConfirmState
          if (!m) return
          modelConfirmState = null
          try { win.removeEventListener('keydown', m.onKey, true) } catch (_error) { /* ignore */ }
          if (m.controller) { try { m.controller.abort() } catch (_error) { /* ignore */ } }
          if (m.timer) win.clearTimeout(m.timer)
          try { m.el.remove() } catch (_error) { /* ignore */ }
        }

        function openModelConfirm(target, paint) {
          if (autoDisposed || modelConfirmState) return
          const overlay = doc.createElement('div')
          overlay.setAttribute('data-qwen-model-confirm', 'true')
          overlay.style.cssText = 'position:fixed;inset:0;z-index:2147483650;display:flex;align-items:center;justify-content:center;padding:20px;background:rgba(0,0,0,.5);font:400 14px/1.55 system-ui,-apple-system,"Segoe UI","Microsoft YaHei",sans-serif;'
          const card = doc.createElement('div')
          card.setAttribute('role', 'dialog'); card.setAttribute('aria-modal', 'true')
          card.style.cssText = 'width:min(460px,100%);box-sizing:border-box;padding:22px 22px 18px;border-radius:16px;background:var(--dsw-alias-bg-layer-1,var(--dsw-alias-bg-base,#1e1f22));color:var(--dsw-alias-label-primary,CanvasText);border:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,.35));box-shadow:0 24px 80px rgba(0,0,0,.42);outline:none;'
          const title = doc.createElement('div')
          title.textContent = target ? '确定开启本地语音模型？' : '确定关闭本地语音模型？'
          title.style.cssText = 'font-size:17px;font-weight:700;line-height:1.4;margin-bottom:8px;'
          const desc = doc.createElement('div')
          desc.textContent = target
            ? '开启后会重新加载 Qwen3-TTS GGUF 模型并占用约 2 GB 显存；加载并预热完成前暂时不能朗读。'
            : '关闭后会立即卸载模型并释放显存，正在进行的朗读会停止；需要朗读时要重新开启模型。'
          desc.style.cssText = 'font-size:13px;line-height:1.65;opacity:.82;'
          const status = doc.createElement('div')
          status.setAttribute('role', 'status'); status.hidden = true
          status.style.cssText = 'margin-top:12px;font-size:12.5px;line-height:1.5;min-height:19px;'
          const actions = doc.createElement('div')
          actions.style.cssText = 'display:flex;justify-content:flex-end;gap:10px;margin-top:18px;'
          const cancel = doc.createElement('button'); cancel.type = 'button'; cancel.textContent = '取消'
          cancel.style.cssText = 'padding:8px 16px;border-radius:9px;border:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,.4));background:transparent;color:inherit;font:inherit;cursor:pointer;'
          const confirm = doc.createElement('button'); confirm.type = 'button'; confirm.textContent = target ? '确定开启' : '确定关闭'
          confirm.style.cssText = 'padding:8px 16px;border-radius:9px;border:1px solid transparent;font:600 14px/1.4 inherit;color:#fff;cursor:pointer;background:' + (target ? '#4d8dff' : '#d9534f') + ';'
          actions.appendChild(cancel); actions.appendChild(confirm)
          card.appendChild(title); card.appendChild(desc); card.appendChild(status); card.appendChild(actions)
          overlay.appendChild(card)
          const m = { el: overlay, controller: null, timer: null, busy: false, onKey: null }
          m.onKey = (keyEvent) => {
            if (m.busy) return
            if (keyEvent.key === 'Escape') { keyEvent.preventDefault(); keyEvent.stopPropagation(); closeModelConfirm() }
          }
          overlay.addEventListener('pointerdown', (e) => { if (e.target === overlay && !m.busy) closeModelConfirm() })
          cancel.addEventListener('click', () => { if (!m.busy) closeModelConfirm() })
          confirm.addEventListener('click', async () => {
            if (m.busy) return
            m.busy = true
            cancel.disabled = true; confirm.disabled = true; confirm.style.opacity = '.7'
            confirm.textContent = target ? '正在开启…' : '正在关闭…'
            status.hidden = false; status.style.color = ''; status.textContent = target ? '正在重新加载模型并预热，请稍候…' : '正在卸载模型并释放显存…'
            if (!target) {
              if (autoRunner) stopAutoRunner({ suppress: false })
              hideAutoStatus(); restoreAutoButtonVisual()
            }
            try {
              const Ctor = win.AbortController || AbortController
              m.controller = new Ctor()
              m.timer = win.setTimeout(() => { try { m.controller.abort() } catch (_error) { /* ignore */ } }, 120000)
              const res = await win.fetch(VOICE_API_BASE + '/engine', {
                method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ enabled: target }), signal: m.controller.signal,
              })
              let data = null; try { data = await res.json() } catch (_error) { data = null }
              if (!res.ok || !data || data.ok !== true || data.enabled !== target) {
                throw new Error((data && (data.message || data.error)) || ('HTTP ' + res.status))
              }
              currentModelEnabled = target
              if (typeof paint === 'function') paint()
              if (target) {
                resetAutoWatcherBaseline()
                if (autoPrefs.continuous) { ensureAutoAudio(); ensureContinuousRunner(); paintContinuousButtons() }
              } else {
                restoreAutoButtonVisual(); hideAutoStatus()
              }
              closeModelConfirm()
              showNotice(target ? '模型已开启，可以朗读了' : '模型已关闭，显存已释放', 2600, 'success')
              updateAutoStatus()
            } catch (error) {
              m.busy = false; m.controller = null
              if (m.timer) { win.clearTimeout(m.timer); m.timer = null }
              cancel.disabled = false; confirm.disabled = false; confirm.style.opacity = '1'
              confirm.textContent = target ? '重试开启' : '重试关闭'
              const message = error && error.name === 'AbortError' ? '操作超时，请稍后重试' : (error && error.message ? error.message : String(error))
              status.textContent = '操作失败：' + message
              status.style.color = '#ff7b7b'
              if (!target && currentModelEnabled && autoPrefs.continuous) { try { ensureContinuousRunner(); paintContinuousButtons() } catch (_error) { /* ignore */ } }
            }
          })
          win.addEventListener('keydown', m.onKey, true)
          modelConfirmState = m
          ;(doc.body || doc.documentElement).appendChild(overlay)
          try { cancel.focus({ preventScroll: true }) } catch (_error) { /* ignore */ }
        }

        function appendModelToggle(menuEl) {
          if (!menuEl) return
          const makeSwitch = (label, attribute) => {
            const btn = doc.createElement('button')
            btn.type = 'button'
            btn.setAttribute('role', 'switch')
            btn.setAttribute(attribute, 'true')
            btn.style.cssText = 'display:flex;align-items:center;gap:10px;width:100%;padding:9px 12px;border:0;border-radius:8px;background:transparent;color:inherit;font:inherit;text-align:left;cursor:pointer;'
            const track = doc.createElement('span')
            track.style.cssText = 'position:relative;flex:0 0 34px;width:34px;height:19px;border-radius:999px;transition:background .16s;'
            const knob = doc.createElement('span')
            knob.style.cssText = 'position:absolute;top:2px;width:15px;height:15px;border-radius:50%;background:#fff;box-shadow:0 1px 3px rgba(0,0,0,.35);transition:left .16s;'
            track.appendChild(knob)
            const copy = doc.createElement('span')
            copy.style.cssText = 'display:flex;flex-direction:column;gap:1px;min-width:0;flex:1;'
            const main = doc.createElement('span'); main.textContent = label
            main.style.cssText = 'font-size:13px;font-weight:700;line-height:1.45;'
            const sub = doc.createElement('span')
            sub.style.cssText = 'font-size:11px;line-height:1.4;opacity:.7;'
            copy.appendChild(main); copy.appendChild(sub)
            btn.appendChild(track); btn.appendChild(copy)
            btn.addEventListener('mouseenter', () => { btn.style.background = 'color-mix(in srgb,currentColor 8%,transparent)' })
            btn.addEventListener('mouseleave', () => { btn.style.background = 'transparent' })
            const paint = (on, text) => {
              btn.setAttribute('aria-checked', on ? 'true' : 'false')
              track.style.background = on ? '#4d8dff' : 'color-mix(in srgb,currentColor 28%,transparent)'
              knob.style.left = on ? '17px' : '2px'
              sub.textContent = text
            }
            return { btn, paint }
          }

          let modelAutoStart = false
          let autoStartBusy = false
          const autoStartSwitch = makeSwitch('模型自启动', 'data-qwen-model-autostart-toggle')
          const paintAutoStart = () => {
            autoStartSwitch.paint(
              modelAutoStart,
              autoStartBusy ? '正在保存…' : (modelAutoStart ? '已开启 · 每次打开 DSH 自动启动模型' : '已关闭 · 每次打开 DSH 默认关闭模型'),
            )
            autoStartSwitch.btn.disabled = autoStartBusy
          }
          paintAutoStart()
          autoStartSwitch.btn.addEventListener('click', async (clickEvent) => {
            if (typeof clickEvent.preventDefault === 'function') clickEvent.preventDefault()
            if (typeof clickEvent.stopPropagation === 'function') clickEvent.stopPropagation()
            if (autoStartBusy) return
            autoStartBusy = true
            paintAutoStart()
            try {
              const res = await win.fetch(VOICE_API_BASE + '/model-autostart', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', accept: 'application/json' },
                body: JSON.stringify({ enabled: !modelAutoStart }),
              })
              const data = await res.json()
              if (!res.ok || !data || data.ok !== true || typeof data.enabled !== 'boolean') {
                throw new Error((data && (data.message || data.error)) || ('HTTP ' + res.status))
              }
              modelAutoStart = data.enabled
              showNotice(modelAutoStart ? '模型自启动已开启' : '模型自启动已关闭', 2200, 'success')
            } catch (error) {
              showNotice('模型自启动设置保存失败：' + (error && error.message ? error.message : String(error)), 3600, 'error')
            } finally {
              autoStartBusy = false
              paintAutoStart()
            }
          })
          menuEl.appendChild(autoStartSwitch.btn)
          try {
            const ctrl = new (win.AbortController || AbortController)()
            const timer = win.setTimeout(() => { try { ctrl.abort() } catch (_error) { /* ignore */ } }, 3000)
            win.fetch(VOICE_API_BASE + '/model-autostart', { signal: ctrl.signal, headers: { accept: 'application/json' } })
              .then(async (res) => (res.ok ? res.json() : null))
              .then((data) => {
                if (autoDisposed || !data || typeof data.enabled !== 'boolean') return
                modelAutoStart = data.enabled
                paintAutoStart()
              })
              .catch(() => {})
              .finally(() => win.clearTimeout(timer))
          } catch (_error) { /* ignore */ }

          const powerSwitch = makeSwitch('本地语音模型', 'data-qwen-model-toggle')
          const paintPower = () => {
            const on = currentModelEnabled === true
            powerSwitch.paint(on, on ? '已开启 · 占用显存，点击可关闭' : '已关闭 · 显存已释放，点击可开启')
          }
          paintPower()
          powerSwitch.btn.addEventListener('click', (clickEvent) => {
            if (typeof clickEvent.preventDefault === 'function') clickEvent.preventDefault()
            if (typeof clickEvent.stopPropagation === 'function') clickEvent.stopPropagation()
            if (modelConfirmState) return
            openModelConfirm(!currentModelEnabled, paintPower)
          })
          menuEl.appendChild(powerSwitch.btn)
          const sep = doc.createElement('div')
          sep.style.cssText = 'height:1px;margin:4px 6px 6px;background:var(--dsw-alias-border-l1,color-mix(in srgb,currentColor 14%,transparent));'
          menuEl.appendChild(sep)
          refreshModelPowerState(paintPower)
        }

        function appendAutoReadingSwitches(menuEl) {
          if (!menuEl) return
          const divider = doc.createElement('div')
          divider.style.cssText = 'height:1px;margin:6px 6px 4px;background:var(--dsw-alias-border-l1,color-mix(in srgb,currentColor 14%,transparent));'
          menuEl.appendChild(divider)
          const header = doc.createElement('div')
          header.textContent = '更多朗读选项'
          header.style.cssText = 'padding:4px 12px 2px;font-size:11px;opacity:.62;letter-spacing:.02em;'
          header.setAttribute('aria-hidden', 'true')
          menuEl.appendChild(header)
          const addSwitch = (key, label, desc) => {
            const btn = doc.createElement('button')
            btn.type = 'button'
            btn.setAttribute('role', 'switch')
            btn.setAttribute('data-qwen-auto-toggle', key)
            btn.style.cssText = 'display:flex;align-items:center;gap:10px;width:100%;padding:8px 12px;border:0;border-radius:8px;background:transparent;color:inherit;font:inherit;text-align:left;cursor:pointer;'
            const track = doc.createElement('span')
            track.style.cssText = 'position:relative;flex:0 0 32px;width:32px;height:18px;border-radius:999px;transition:background .16s;'
            const knob = doc.createElement('span')
            knob.style.cssText = 'position:absolute;top:2px;width:14px;height:14px;border-radius:50%;background:#fff;box-shadow:0 1px 3px rgba(0,0,0,.35);transition:left .16s;'
            track.appendChild(knob)
            const copy = doc.createElement('span')
            copy.style.cssText = 'display:flex;flex-direction:column;gap:1px;min-width:0;flex:1;'
            const main = doc.createElement('span')
            main.textContent = label
            main.style.cssText = 'font-size:13px;font-weight:600;line-height:1.45;'
            const sub = doc.createElement('span')
            sub.textContent = desc
            sub.style.cssText = 'font-size:11px;line-height:1.4;opacity:.68;'
            copy.appendChild(main); copy.appendChild(sub)
            btn.appendChild(track); btn.appendChild(copy)
            const paint = () => {
              const on = autoPrefs[key] === true
              btn.setAttribute('aria-checked', on ? 'true' : 'false')
              track.style.background = on ? 'var(--dsw-alias-brand-primary,#4d8dff)' : 'color-mix(in srgb,currentColor 26%,transparent)'
              knob.style.left = on ? '16px' : '2px'
            }
            paint()
            btn.addEventListener('click', (clickEvent) => {
              if (typeof clickEvent.preventDefault === 'function') clickEvent.preventDefault()
              if (typeof clickEvent.stopPropagation === 'function') clickEvent.stopPropagation()
              toggleAutoPreference(key, paint)
            })
            btn.addEventListener('mouseenter', () => { btn.style.background = 'color-mix(in srgb,currentColor 8%,transparent)' })
            btn.addEventListener('mouseleave', () => { btn.style.background = 'transparent' })
            menuEl.appendChild(btn)
          }
          addSwitch('readAll', '读出所有正文', '关闭则只读最后的正文（默认）')
          addSwitch('continuous', '持续朗读模式', '新正文一出现就自动开始播放')

          const speedRow = doc.createElement('div')
          speedRow.setAttribute('data-qwen-speed-row', 'true')
          speedRow.style.cssText = 'display:flex;align-items:center;gap:9px;padding:8px 12px 9px;'
          const speedLabel = doc.createElement('span')
          speedLabel.textContent = '语速'
          speedLabel.style.cssText = 'flex:0 0 auto;font-size:13px;font-weight:600;line-height:1.45;'
          const speedInput = doc.createElement('input')
          speedInput.type = 'range'
          speedInput.min = '0.5'
          speedInput.max = '2'
          speedInput.step = '0.1'
          speedInput.value = normalizeAutoSpeed(autoSpeed).toFixed(1)
          speedInput.setAttribute('data-qwen-speed-slider', 'true')
          speedInput.setAttribute('aria-label', '朗读语速倍率')
          speedInput.style.cssText = 'flex:1;min-width:128px;height:18px;margin:0;accent-color:#4d8dff;cursor:pointer;'
          const speedValue = doc.createElement('span')
          const paintSpeed = () => { speedValue.textContent = normalizeAutoSpeed(autoSpeed).toFixed(1) + '×' }
          paintSpeed()
          speedValue.style.cssText = 'flex:0 0 42px;text-align:right;font-size:12.5px;font-weight:600;font-variant-numeric:tabular-nums;opacity:.92;'
          speedInput.addEventListener('input', (inputEvent) => {
            if (typeof inputEvent.stopPropagation === 'function') inputEvent.stopPropagation()
            autoSpeed = normalizeAutoSpeed(speedInput.value)
            paintSpeed()
            try { win.localStorage.setItem(AUTO_SPEED_KEY, String(autoSpeed)) } catch (_error) { /* ignore */ }
            if (autoSpeedReflowTimer) { win.clearTimeout(autoSpeedReflowTimer); autoSpeedReflowTimer = null }
            autoSpeedReflowTimer = win.setTimeout(() => {
              autoSpeedReflowTimer = null
              if (!autoDisposed) reflowAutoRunnerSpeed(autoSpeed)
            }, 45)
          })
          speedInput.addEventListener('click', (clickEvent) => { if (typeof clickEvent.stopPropagation === 'function') clickEvent.stopPropagation() })
          speedInput.addEventListener('pointerdown', (pointerEvent) => { if (typeof pointerEvent.stopPropagation === 'function') pointerEvent.stopPropagation() })
          speedRow.appendChild(speedLabel); speedRow.appendChild(speedInput); speedRow.appendChild(speedValue)
          menuEl.appendChild(speedRow)
        }

        function toggleAutoPreference(key, paint) {
          if (key !== 'readAll' && key !== 'continuous') return
          autoPrefs[key] = !autoPrefs[key]
          autoPausedByNavigation = false
          stopOfficialReaderForAuto()
          saveAutoPrefs()
          if (typeof paint === 'function') paint()
          if (key === 'continuous') {
            if (autoRunner) stopAutoRunner()
            resetAutoWatcherBaseline()
            if (autoPrefs.continuous) {
              ensureAutoAudio()
              ensureContinuousRunner()
              paintContinuousButtons()
              showNotice('已开启持续朗读：新输出的正文会自动播放', 2400, 'success')
            } else {
              showNotice('已关闭持续朗读', 1800, 'success')
            }
            queueAutoScan()
          } else {
            if (autoRunner) stopAutoRunner()
            resetAutoWatcherBaseline()
            showNotice(autoPrefs.readAll ? '已开启：读出所有正文' : '已关闭：只读最后的正文', 2200, 'success')
            queueAutoScan()
          }
        }

        function disposeAutoReading() {
          if (autoDisposed) return
          autoDisposed = true
          closeModelConfirm()
          stopAutoRunner()
          restoreAutoButtonVisual()
          if (autoButtonStyleEl) { try { autoButtonStyleEl.remove() } catch (_error) { /* ignore */ } autoButtonStyleEl = null }
          if (autoStatusTimer) { win.clearInterval(autoStatusTimer); autoStatusTimer = null }
          if (autoClickTimer) { win.clearTimeout(autoClickTimer); autoClickTimer = null }
          if (autoSpeedReflowTimer) { win.clearTimeout(autoSpeedReflowTimer); autoSpeedReflowTimer = null }
          if (autoScanTimer) { win.clearTimeout(autoScanTimer); autoScanTimer = null }
          if (autoObserver) { try { autoObserver.disconnect() } catch (_error) { /* ignore */ } autoObserver = null }
          try { win.removeEventListener('click', onAutoClickCapture, true) } catch (_error) { /* ignore */ }
          try { win.removeEventListener('pointerdown', onAutoPointerDown, true) } catch (_error) { /* ignore */ }
          if (autoStatusEl) { try { autoStatusEl.remove() } catch (_error) { /* ignore */ } autoStatusEl = null }
          if (autoAudio) { try { const closing = autoAudio.close(); if (closing && typeof closing.catch === 'function') closing.catch(() => {}) } catch (_error) { /* ignore */ } autoAudio = null }
          autoNodeStates = new Map(); autoSuppressedKeys = new Set(); autoFinalReadKeys = new Set()
        }

        function onAutoPointerDown(event) {
          const target = event && event.target
          let button = null
          if (event && typeof event.composedPath === 'function') {
            try {
              button = event.composedPath().find((node) => node && typeof node.matches === 'function' && node.matches('button[data-read-aloud]')) || null
            } catch (_error) { button = null }
          }
          if (!button && target && typeof target.closest === 'function') button = target.closest('button[data-read-aloud]')
          autoPointerDownButton = button || null
          autoPointerDownAt = button ? Date.now() : 0
          if (autoPrefs.continuous || autoPrefs.readAll || button) ensureAutoAudio()
        }

        win.addEventListener('click', onAutoClickCapture, true)
        win.addEventListener('pointerdown', onAutoPointerDown, true)
        autoStatusTimer = win.setInterval(updateAutoStatus, 260)
        try {
          if (typeof win.MutationObserver === 'function' && (doc.body || doc.documentElement)) {
            autoObserver = new win.MutationObserver(() => { pauseImmediatelyIfNavigated(); queueAutoScan() })
            autoObserver.observe(doc.body || doc.documentElement, { subtree: true, childList: true, characterData: true })
          }
        } catch (_error) { /* ignore */ }
        resetAutoWatcherBaseline()
        if (autoPrefs.continuous) { try { ensureContinuousRunner(); paintContinuousButtons() } catch (_error) { /* ignore */ } }

        /* ------------------------------ setup ----------------------------- */

        styleEl = doc.createElement('style')
        styleEl.id = STYLE_ID
        styleEl.textContent = CSS
        ;(doc.head || doc.documentElement).appendChild(styleEl)

        try {
          audioPatch = patchAudioConstructor(win, trackContext, (error) => {
            warnClient('audio context hook warning:', error && error.message ? error.message : error)
          })
        } catch (error) {
          warnClient('unable to install audio context hook:', error && error.message ? error.message : error)
        }

        win.addEventListener('click', onClickCapture, true)
        win.addEventListener('contextmenu', onContextMenuCapture, true)

        const ObserverCtor = win.MutationObserver || (typeof MutationObserver !== 'undefined' ? MutationObserver : null)
        if (typeof ObserverCtor === 'function' && doc.documentElement) {
          observer = new ObserverCtor(queueSync)
          observer.observe(doc.documentElement, {
            subtree: true,
            childList: true,
            attributes: true,
            attributeFilter: ['data-read-aloud', 'data-qwen-tts-paused', 'aria-label', 'title'],
          })
        }
        reconcileReadAloudState()
        syncVoiceButtons()

        return function cleanup() {
          if (disposed) return
          if (paused && pausedContext && isContextUsable(pausedContext) && !resuming
            && typeof pausedContext.resume === 'function') {
            try {
              const pending = pausedContext.resume()
              if (pending && typeof pending.catch === 'function') pending.catch(() => {})
            } catch (_error) { /* ignore */ }
          }
          disposed = true
          bypassStop = false
          if (gesture) gesture.dispose()
          if (observer) {
            try { observer.disconnect() } catch (_error) { /* ignore */ }
            observer = null
          }
          try { win.removeEventListener('click', onClickCapture, true) } catch (_error) { /* ignore */ }
          try { win.removeEventListener('contextmenu', onContextMenuCapture, true) } catch (_error) { /* ignore */ }
          closeReadingModeMenu({ restoreFocus: false })
          cancelLatestReadingModeGet()
          readingModeGetSerial += 1
          currentReadingMode = 'include'
          readingModeCacheVersion += 1
          clearNoticeSilent()
          restorePausedButtonAttrs()
          paused = false
          resuming = false
          pausedButton = null
          pausedContext = null
          if (badgeEl) {
            try { badgeEl.remove() } catch (_error) { /* ignore */ }
            badgeEl = null
          }
          closeVoiceModal()
          disposeAutoReading()
          while (contextRecords.length > 0) {
            const record = contextRecords.pop()
            try {
              if (typeof record.context.removeEventListener === 'function') {
                record.context.removeEventListener('statechange', record.onStateChange)
              }
            } catch (_error) { /* ignore */ }
          }
          try { audioPatch.restore() } catch (_error) { /* ignore */ }
          if (typeof doc.querySelectorAll === 'function') {
            for (const trigger of Array.from(doc.querySelectorAll(TRIGGER_SELECTOR))) {
              if (trigger.closest && trigger.closest(MODAL_SCOPE_SELECTOR)) continue
              try { trigger.remove() } catch (_error) { /* ignore */ }
            }
          }
          if (styleEl) {
            try { styleEl.remove() } catch (_error) { /* ignore */ }
            styleEl = null
          }
        }
      }, 'dsh-free-tts: client enhancements')
    }

    return {
      apply,
      __test: {
        VOICE_API_BASE,
        SINGLE_CLICK_DELAY_MS,
        DOUBLE_CLICK_MS,
        VOICE_SWITCH_TIMEOUT_MS,
        VOICE_SWITCH_INTERVAL_MS,
        UPLOAD_LIMIT_BYTES,
        FILE_ACCEPT,
        PAUSED_LABEL,
        PAUSED_HINT,
        NETWORK_ERROR_MESSAGE,
        READING_MODE_API_PATH,
        READING_MODE_TIMEOUT_MS,
        READING_MODE_NOTICE_MS,
        READING_MENU_MARGIN,
        READING_MENU_FALLBACK_WIDTH,
        READING_MENU_FALLBACK_HEIGHT,
        normalizeReadingMode,
        buildReadingModeMenu,
        readingModeSwitchedNotice,
        clampReadingMenuPosition,
        nextReadingMenuIndex,
        getCurrentReadingMode: () => currentReadingMode,
        createClickArbiter,
        patchAudioConstructor,
        findVoiceSelects,
        findOfficialSelectWithVoice,
        setOfficialSelectValue,
        createOfficialVoiceSwitchPoller,
        VoiceApiError,
        requestVoiceApi,
        buildVoiceCreateUrl,
        formatBytes,
        formatDuration,
        formatCreatedDate,
        normalizeVoiceList,
      },
    }
  },
})
