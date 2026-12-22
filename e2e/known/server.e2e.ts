import { expect, test, known } from '../support/app.ts'
import { pdfs } from '../support/pdfs.ts'

// 見つけてあるが、まだ直していない不具合（API の呼び出しと待ち）。直ったら known() を外す

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))

test('server-3: 声が届く前に同じ所をもう一度押しても、いつもの声で読む', async ({ app }) => {
  known()
  app.api.set('/api/tts', (c) => ({ delay: 500, headers: { 'Content-Type': 'audio/mpeg', 'X-TTS-Engine': 'azure' }, body: Buffer.from(JSON.stringify({ tts: c.body.text, speed: 1 })) }))
  await app.open(pdfs.a(), 'a.pdf')
  // 1 か所読んで、このページの図の範囲が分かっている状態にする
  await app.press(0.2, 0.33, { touch: true })
  await app.waitHeard('項目その一です。')
  await app.waitQuiet()
  await app.press(0.2, 0.46, { touch: true })
  await wait(200)
  await app.press(0.2, 0.46, { touch: true })
  await app.waitHeard('項目その二です。')
  expect((await app.heard()).map((h) => h.by), '読んだ声').toEqual(['server', 'server'])
})

test('server-6: 先読みに失敗した図を、▼ のたびに頼み直さない（着いたときに頼み直す）', async ({ app }) => {
  known()
  app.api.set('/api/figures', { body: { figures: [0.25, 0.5, 0.75].map((top) => ({ kind: 'diagram', box: { left: 0.7, right: 0.95, top, bottom: top + 0.2 } })), summary: '要点です。' } })
  app.api.set('/api/explain', { status: 502, body: { error: '読み取りに失敗しました。' } })
  await app.open(pdfs.a(), 'a.pdf')
  // 題 → 要点 → 項目その一。どれも図ではない
  for (const text of ['見出し', '要点です。', 'その一です。']) {
    await app.button('▼ 次').tap()
    await app.waitHeard(text)
    await app.waitQuiet()
    await wait(500)
  }
  expect(app.api.of('/api/explain').length, '図 3 つのページで、図に着く前に説明を頼んだ回数').toBeLessThanOrEqual(3)
})
