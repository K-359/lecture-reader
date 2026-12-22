import assert from 'node:assert/strict'
import { test } from 'node:test'

// サーバーだけの確認。npx tsx --test --test-force-exit e2e/server.test.ts
process.env.ANTHROPIC_API_KEY = 'test'
const { app } = await import('../server/app.ts')

const img = { pageImage: 'aaaa', detailImage: 'aaaa', pageWidth: 1000, pageHeight: 600 }

test('server-2: AI が返事をしないとき、サーバーは 60 秒以内にあきらめてエラーを返す', async (t) => {
  let upstream = 0
  t.mock.method(globalThis, 'fetch', (_url: unknown, init: RequestInit = {}) => {
    upstream++
    // 返事をしない上流。取り消されたときだけ失敗する
    return new Promise((_, reject) => init.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError'))))
  })
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  let status = 0
  void Promise.resolve(
    app.request('/api/read', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...img, x: 0.5, y: 0.5, unit: 'block' }) }),
  ).then((r) => (status = r.status))
  let sec = 0
  for (; sec < 60 * 45 && !status; sec += 5) {
    for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r))
    t.mock.timers.tick(5000)
  }
  t.mock.timers.reset()
  assert.ok(status >= 500, `エラーを返す（${status}）`)
  assert.ok(sec <= 60, `あきらめるまで ${sec} 秒（上流へ ${upstream} 回）`)
})

test('図の説明・質問: AI がつながったまま何も送ってこないときも、60 秒以内にあきらめてエラーを返す', async (t) => {
  // 返事の始まり（ヘッダー）だけ届き、中身が来ない
  t.mock.method(globalThis, 'fetch', async (_url: unknown, init: RequestInit = {}) => {
    const body = new ReadableStream({ start: (c) => init.signal?.addEventListener('abort', () => c.error(new DOMException('aborted', 'AbortError'))) })
    return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
  })
  const post = (path: string, body: object) => app.request(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  const done: Record<string, { status: number; error: string }> = {}
  for (const [path, body] of [
    ['/api/explain', { ...img, target: { type: 'point', x: 0.5, y: 0.5 } }],
    ['/api/ask', { ...img, question: 'これは何ですか' }],
  ] as const)
    void Promise.resolve(post(path, body)).then(async (r) => (done[path] = { status: r.status, error: ((await r.json()) as { error: string }).error }))
  let sec = 0
  for (; sec < 120 && Object.keys(done).length < 2; sec += 5) {
    for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r))
    t.mock.timers.tick(5000)
  }
  t.mock.timers.reset()
  assert.ok(sec <= 60, `あきらめるまで ${sec} 秒`)
  for (const r of Object.values(done)) assert.match(r.error, /返事が来ませんでした/)
  assert.equal(Object.keys(done).length, 2)
})
