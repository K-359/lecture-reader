import http from 'node:http'

/**
 * API（/api/）のモック。本物の Claude・Azure・Google は呼ばない。
 * Vite の画面から 127.0.0.1:5398 へ中継される、本物の HTTP サーバーなので、遅れ・途中切れ・転送・取り消しをそのまま試せる。
 */
export type Reply = {
  /** 返し始めるまでの待ち（ミリ秒） */
  delay?: number
  status?: number
  headers?: Record<string, string>
  /** 本文。オブジェクトなら JSON にする */
  body?: unknown
  /** 少しずつ送る本文（NDJSON など）。wait はその前の待ち（ミリ秒） */
  chunks?: { wait?: number; data: string }[]
  /** true なら返事をしないまま待たせる */
  hang?: boolean
  /** true なら chunks（または body）を送ったあと、正しく終わらせずに接続を切る */
  cut?: boolean
}
export type Call = { path: string; at: number; body: any; bytes: number; aborted: boolean; done: boolean }
export type Handler = Reply | ((call: Call, nth: number) => Reply | Promise<Reply>)

const FULL = { left: 0.55, top: 0.3, right: 0.95, bottom: 0.8 }
export const ndjson = (...lines: object[]) => lines.map((l) => `${JSON.stringify(l)}\n`).join('')

export const DEFAULTS: Record<string, Handler> = {
  '/api/tts/azure/voices': { body: { voices: [{ id: 'ja-JP-NanamiNeural', label: 'Nanami（女性）', hd: false }, { id: 'ja-JP-KeitaNeural', label: 'Keita（男性）', hd: false }] } },
  // 声の中身は「読んだ文」そのもの。偽の AudioContext がこれを読み取って app.heard() に記録する
  '/api/tts': (c) => ({ delay: 30, headers: { 'Content-Type': 'audio/mpeg', 'X-TTS-Engine': 'azure' }, body: Buffer.from(JSON.stringify({ tts: c.body?.text ?? '', speed: c.body?.speed ?? 1 })) }),
  '/api/read': { delay: 100, body: { text: 'AIが書き起こした文です。' } },
  '/api/explain': (c) => {
    const t = c.body?.target
    const bbox = t?.type === 'rect' ? { left: t.left, top: t.top, right: t.right, bottom: t.bottom } : FULL
    const s = { kind: 'diagram', summary: '図のひとことです。', bbox }
    return { delay: 100, chunks: [{ data: ndjson({ type: 'summary', ...s }) }, { wait: 100, data: ndjson({ type: 'done', ...s, steps: [{ text: 'くわしい説明の1文目です。', box: bbox }, { text: 'くわしい説明の2文目です。', box: null }] }) }] }
  },
  '/api/figures': { delay: 100, body: { figures: [], summary: 'ページの要点です。' } },
  // 式らしい行を 1 行ずつのまとまりにし、「読み方：」を付けて返す
  '/api/math': (c) => ({ delay: 50, body: { items: (c.body?.lines ?? []).flatMap((l: any, i: number) => (l.formula ? [{ lines: [i], text: l.text, say: `読み方：${l.text}` }] : [])) } }),
  '/api/gist': (c) => ({ delay: 30, body: { says: (c.body?.items ?? []).map(() => '') } }),
  '/api/table': { delay: 100, body: { rows: [] } },
  '/api/stt': { delay: 50, body: { text: 'これは何ですか' } },
  '/api/ask': { delay: 50, chunks: [{ data: ndjson({ type: 'answer', text: '答えの1文目です。' }) }, { wait: 50, data: ndjson({ type: 'answer', text: '答えの2文目です。' }) }, { wait: 50, data: ndjson({ type: 'done', answer: '答えの1文目です。答えの2文目です。', places: [] }) }] },
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

export class MockApi {
  calls: Call[] = []
  private handlers = new Map<string, Handler>()
  private server = http.createServer((req, res) => void this.serve(req, res))

  /** path（'/api/read' など）の返事を差し替える。関数なら、呼び出しと何回目か（0 から）を受け取る */
  set(path: string, handler: Handler) {
    this.handlers.set(path, handler)
  }
  reset() {
    this.calls = []
    this.handlers.clear()
  }
  of(path: string) {
    return this.calls.filter((c) => c.path === path)
  }
  start(port: number) {
    return new Promise<void>((resolve, reject) => this.server.once('error', reject).listen(port, '127.0.0.1', () => resolve()))
  }
  stop() {
    this.server.closeAllConnections()
    return new Promise<void>((resolve) => this.server.close(() => resolve()))
  }

  private async serve(req: http.IncomingMessage, res: http.ServerResponse) {
    const path = (req.url ?? '').split('?')[0]
    const parts: Buffer[] = []
    for await (const p of req) parts.push(p as Buffer)
    const raw = Buffer.concat(parts)
    let body: any = null
    try {
      body = JSON.parse(raw.toString('utf8'))
    } catch {
      body = null
    }
    const call: Call = { path, at: Date.now(), body, bytes: raw.length, aborted: false, done: false }
    const nth = this.of(path).length
    this.calls.push(call)
    res.on('close', () => {
      if (!call.done) call.aborted = true
    })
    const handler = this.handlers.get(path) ?? DEFAULTS[path] ?? { status: 404, body: { error: 'モックにない API です' } }
    const r = typeof handler === 'function' ? await handler(call, nth) : handler
    if (r.delay) await sleep(r.delay)
    if (r.hang || res.destroyed) return
    const isRaw = Buffer.isBuffer(r.body) || typeof r.body === 'string'
    res.writeHead(r.status ?? 200, { 'Content-Type': r.chunks ? 'application/x-ndjson; charset=utf-8' : 'application/json', ...r.headers })
    for (const c of r.chunks ?? []) {
      if (c.wait) await sleep(c.wait)
      if (res.destroyed) return
      res.write(c.data)
    }
    if (r.cut) {
      if (r.body !== undefined) res.write(isRaw ? (r.body as Buffer) : JSON.stringify(r.body))
      await sleep(20)
      res.destroy()
      return
    }
    call.done = true
    if (r.body === undefined) res.end()
    else res.end(isRaw ? (r.body as Buffer) : JSON.stringify(r.body))
  }
}
