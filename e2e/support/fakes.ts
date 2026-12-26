/**
 * ページの中に入れる偽物（page.addInitScript で渡す。この関数はブラウザの中で動く）。
 * - 声: 音は出さず、「鳴った」文を window.__e2e.heard に記録する。1 文字 charMs ミリ秒で進む
 * - マイク: 1 秒の録音が取れたことにする。window.__e2e.mic で許可の待ち・拒否を変えられる
 */
export function installFakes() {
  const e2e = {
    /** 1 文字を読む時間（ミリ秒） */
    charMs: 40,
    heard: [] as { by: 'server' | 'browser'; text: string; at: number; end: number | null; cut: boolean; quiet?: boolean }[],
    /** 偽の AudioContext の状態。'suspended' にすると resume() が効くかどうかは resumable で決まる */
    audio: { state: 'running', resumable: true, contexts: 0, open: 0 },
    /** 押した操作の直後か（null: ブラウザに聞く）。直後でもマイクの使用中でもないと、新しい声の出口は音を出せない */
    pressed: null as boolean | null,
    /** ブラウザの声。broken: 頼んでも何も起きない（iPad で押した直後でないときなど） */
    browserVoice: { broken: false },
    /** 頼まれた無音の声の数。iPad では、無音でもほかの音（サーバーの声）がいったん小さくなる */
    silentUtterances: 0,
    /**
     * iPad の音の出し方。マイクを使うと「通話用」（音が小さい）になり、マイクを離しただけでも、種類を指定し直しただけでも戻らない。
     * マイクを離し、種類の指定も外した（auto）うえで、開いている声の出口（AudioContext）を全部閉じたときだけ戻る
     */
    session: { type: 'auto', call: false, live: 0 },
    mic: { delay: 0, deny: false, asked: 0, recording: 0, released: 0 },
  }
  const w = window as any
  w.__e2e = e2e

  class FakeSource extends EventTarget {
    buffer: any = null
    onended: (() => void) | null = null
    private timer = 0
    private log: any = null
    private ended = false
    private ctx: FakeAudioContext
    constructor(ctx: FakeAudioContext) {
      super()
      this.ctx = ctx
    }
    connect() {}
    disconnect() {}
    start(_when = 0, offset = 0, duration?: number) {
      const b = this.buffer
      if (!b?.text) return
      this.log = { by: 'server', text: b.text, at: performance.now(), end: null, cut: false, quiet: e2e.session.call }
      if (this.ctx.state !== 'running') return // 止まっている間は鳴らず、終わりも来ない
      e2e.heard.push(this.log)
      this.timer = window.setTimeout(() => this.finish(false), (duration ?? b.duration - offset) * 1000)
    }
    stop() {
      if (this.log) this.finish(true)
    }
    private finish(cut: boolean) {
      if (this.ended) return
      this.ended = true
      clearTimeout(this.timer)
      this.log.end = performance.now()
      this.log.cut = cut
      setTimeout(() => this.onended?.(), 0)
    }
  }
  const makeBuffer = (duration: number, text = '') => {
    const sampleRate = 1000
    const data = new Float32Array(Math.max(1, Math.round(duration * sampleRate))).fill(0.5)
    return { duration, sampleRate, length: data.length, numberOfChannels: 1, getChannelData: () => data, text }
  }
  class FakeAudioContext {
    destination = {}
    private closed = false
    private allowed = false
    constructor() {
      e2e.audio.contexts++
      e2e.audio.open++
      this.allow()
    }
    private allow() {
      this.allowed ||= e2e.session.live > 0 || navigator.userActivation.isActive
    }
    get state() {
      return this.closed ? 'closed' : this.allowed ? e2e.audio.state : 'suspended'
    }
    get currentTime() {
      return performance.now() / 1000
    }
    async resume() {
      if (this.closed) throw new DOMException('閉じた声の出口', 'InvalidStateError')
      this.allow()
      if (this.allowed && e2e.audio.resumable) e2e.audio.state = 'running'
      else await new Promise(() => {})
    }
    async suspend() {
      e2e.audio.state = 'suspended'
    }
    async close() {
      if (this.closed) throw new DOMException('閉じた声の出口', 'InvalidStateError')
      this.closed = true
      e2e.audio.open--
      if (e2e.audio.open === 0 && e2e.session.live === 0 && e2e.session.type === 'auto') e2e.session.call = false
    }
    createBuffer(_ch: number, length: number, rate: number) {
      return makeBuffer(length / rate)
    }
    createBufferSource() {
      return new FakeSource(this)
    }
    async decodeAudioData(data: ArrayBuffer) {
      const o = JSON.parse(new TextDecoder().decode(data)) // 壊れた音声なら例外（本物と同じく失敗する）
      return makeBuffer((String(o.tts).length * e2e.charMs) / 1000 / (o.speed || 1), o.tts)
    }
  }
  w.AudioContext = FakeAudioContext
  w.webkitAudioContext = FakeAudioContext
  w.OfflineAudioContext = class {
    async decodeAudioData() {
      const data = new Float32Array(44100).fill(0.1)
      return { duration: 1, sampleRate: 44100, length: data.length, numberOfChannels: 1, getChannelData: () => data }
    }
  }

  class FakeUtterance {
    text: string
    lang = ''
    voice: any = null
    rate = 1
    volume = 1
    onstart: any = null
    onend: any = null
    onerror: any = null
    onboundary: any = null
    constructor(text = '') {
      this.text = text
    }
  }
  const synth = Object.assign(new EventTarget(), {
    queue: [] as FakeUtterance[],
    current: null as null | { u: FakeUtterance; log: any; timer: number },
    speaking: false,
    getVoices: () => [{ name: 'Kyoko', lang: 'ja-JP', default: true, localService: true, voiceURI: 'Kyoko' }],
    speak(u: FakeUtterance) {
      if (!u.text) e2e.silentUtterances++
      if (e2e.browserVoice.broken && u.text) return
      this.queue.push(u)
      this.run()
    },
    run() {
      if (this.current) return
      const u = this.queue.shift()
      if (!u) return
      const log = { by: 'browser', text: u.text, at: performance.now(), end: null as number | null, cut: false }
      if (u.text) e2e.heard.push(log as any)
      const timer = window.setTimeout(() => {
        log.end = performance.now()
        this.current = null
        u.onend?.({})
        this.run()
      }, (u.text.length * e2e.charMs) / u.rate)
      this.current = { u, log, timer }
      setTimeout(() => u.onstart?.({}), 0)
    },
    cancel() {
      const all = [this.current?.u, ...this.queue].filter(Boolean) as FakeUtterance[]
      if (this.current) {
        clearTimeout(this.current.timer)
        this.current.log.end = performance.now()
        this.current.log.cut = true
      }
      this.current = null
      this.queue = []
      for (const u of all) setTimeout(() => u.onerror?.({ error: 'canceled' }), 0)
    },
    pause() {},
    resume() {},
  })
  Object.defineProperty(window, 'speechSynthesis', { value: synth, configurable: true })
  w.SpeechSynthesisUtterance = FakeUtterance

  const activation = navigator.userActivation
  Object.defineProperty(navigator, 'userActivation', {
    value: {
      get isActive() {
        return e2e.pressed ?? activation?.isActive ?? true
      },
    },
    configurable: true,
  })

  Object.defineProperty(navigator, 'audioSession', {
    value: {
      get type() {
        return e2e.session.type
      },
      set type(type: string) {
        e2e.session.type = type
      },
    },
    configurable: true,
  })

  const devices = {
    getUserMedia: async () => {
      e2e.mic.asked++
      if (e2e.mic.delay) await new Promise((r) => setTimeout(r, e2e.mic.delay))
      if (e2e.mic.deny) throw new DOMException('拒否', 'NotAllowedError')
      if (e2e.session.type !== 'auto' && e2e.session.type !== 'play-and-record') throw new DOMException('録音できない音の種類', 'InvalidStateError')
      e2e.session.live++
      e2e.session.call = true
      let stopped = false
      return {
        getTracks: () => [
          {
            stop: () => {
              if (!stopped) {
                e2e.mic.released++
                e2e.session.live--
              }
              stopped = true
            },
          },
        ],
      }
    },
  }
  Object.defineProperty(navigator, 'mediaDevices', { value: devices, configurable: true })
  w.MediaRecorder = class {
    state = 'inactive'
    mimeType = 'audio/mp4'
    ondataavailable: any = null
    onstop: any = null
    start() {
      this.state = 'recording'
      e2e.mic.recording++
    }
    stop() {
      this.state = 'inactive'
      e2e.mic.recording--
      setTimeout(() => {
        this.ondataavailable?.({ data: new Blob([new Uint8Array(2000)]) })
        this.onstop?.({})
      }, 0)
    }
  }
}
