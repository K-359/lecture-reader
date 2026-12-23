import assert from 'node:assert/strict'
import { test } from 'node:test'

// サーバーだけの確認。npx tsx --test --test-force-exit e2e/server.test.ts
process.env.ANTHROPIC_API_KEY = 'test'
const { app, finishedItems, toSteps, withoutRemarks } = await import('../server/app.ts')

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

test('公開版: ログインの公開鍵を取れなかっただけなら、ログイン切れ（403）とは言わない。通しもしない', async (t) => {
  process.env.ACCESS_TEAM_DOMAIN = 'https://team.example.test'
  process.env.ACCESS_AUD = 'aud'
  const { default: worker } = await import('../server/worker.ts')
  const part = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url')
  const token = `${part({ alg: 'RS256', kid: 'k' })}.${part({ iss: 'https://team.example.test', aud: 'aud', exp: 4102444800 })}.${Buffer.from('x').toString('base64url')}`
  const call = async (headers: Record<string, string>) => {
    const r = await worker.request('https://app.example.test/api/health', { headers })
    return { status: r.status, body: await r.text() }
  }
  const keys = t.mock.method(globalThis, 'fetch', async () => Promise.reject(new TypeError('network')))
  assert.equal((await call({ 'Cf-Access-Jwt-Assertion': token })).status, 503)
  keys.mock.mockImplementation(async () => new Response('busy', { status: 500 }))
  assert.equal((await call({ 'Cf-Access-Jwt-Assertion': token })).status, 503)
  // 証明がない・形が違う・知らない鍵で署名されているものは、今まで通り 403
  keys.mock.mockImplementation(async () => Response.json({ keys: [] }))
  assert.equal((await call({})).status, 403)
  assert.equal((await call({ 'Cf-Access-Jwt-Assertion': 'abc' })).status, 403)
  assert.equal((await call({ 'Cf-Access-Jwt-Assertion': token })).status, 403)
})

test('書き起こしに混ざった、AI の断り書き（赤い四角のこと）を除く', () => {
  assert.equal(withoutRemarks('見出しは赤い四角の外にあるため、含めません。\n合計を求める。'), '合計を求める。')
  assert.equal(withoutRemarks('赤い玉を取り出す確率を求める。'), '赤い玉を取り出す確率を求める。')
})

test('図のくわしい説明: 書き終わった文だけを順に取り出し、押した位置の印の話は除く', () => {
  const whole = '{"steps":[{"check":"根元=A {1}","text":"Aから\\"B\\"へ進みます。","box":[0,0,500,300]},{"check":"","text":"赤い丸の部分は中央です。","box":[]},{"check":"","text":"Bで終わります。","box":[]}]}'
  const size = { width: 1000, height: 600 }
  const at = (end: number) => toSteps(finishedItems(whole.slice(0, end), 'steps'), size).map((s) => s.text)
  assert.deepEqual(at(whole.indexOf('B\\"へ')), [])
  assert.deepEqual(at(whole.indexOf('},{') + 1), ['Aから"B"へ進みます。'])
  assert.deepEqual(at(whole.length), ['Aから"B"へ進みます。', 'Bで終わります。'])
  assert.deepEqual(toSteps(finishedItems(whole, 'steps'), size)[0].box, { left: 0, top: 0, right: 0.5, bottom: 0.5 })
})
