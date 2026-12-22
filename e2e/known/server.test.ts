import assert from 'node:assert/strict'
import { test } from 'node:test'

// 見つけてあるが、まだ直していない不具合（サーバー）。直ったら todo を外す
process.env.ANTHROPIC_API_KEY = 'test'
const { app } = await import('../../server/app.ts')

const img = { pageImage: 'aaaa', detailImage: 'aaaa', pageWidth: 1000, pageHeight: 600 }

test('server-2: AI が返事をしないとき、サーバーは 60 秒以内にあきらめてエラーを返す', { todo: true }, async (t) => {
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
