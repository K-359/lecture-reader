import { expect, test } from './support/app.ts'
import { makePdf, type Item } from './support/pdfs.ts'

// 指数と #define を、耳で聞いて間違えないように読むこと

const t = (text: string, x: number, y: number, size = 24): Item => ({ text, x, y, size })
const title = (s: string) => t(s, 60, 40, 36)

/** 何かを押し、その読み上げが終わるまでに鳴った文と、呼ばれた AI（声は除く）を返す */
async function said(app: any, act: () => Promise<unknown>) {
  const from = (await app.heard()).length
  const calls = app.api.calls.length
  await act()
  await expect.poll(async () => (await app.heard()).length, { timeout: 6000 }).toBeGreaterThan(from)
  await app.waitQuiet()
  const text = (await app.heard()).slice(from).map((h: any) => h.text).join('｜')
  const ai = app.api.calls.slice(calls).map((c: any) => c.path).filter((p: string) => !p.startsWith('/api/tts'))
  if (process.env.RAW === '1') console.log(`@@ ${JSON.stringify(text)} ${JSON.stringify(ai)}`)
  return { text, ai }
}

test.beforeEach(async ({ app }) => {
  app.api.set('/api/figures', { delay: 20, body: { figures: [], summary: '' } })
  await app.fake((e: any) => {
    e.charMs = 5
  })
})

test('上付きの文字（²）を「2乗」と読む', async ({ app }) => {
  app.api.set('/api/speech', { body: { speech: [] } }) // AI が答えないとき。決まった置き換えで読むはず
  await app.open(makePdf([{ items: [title('計算量の話'), t('計算量はn²です。', 60, 200)] }]))
  expect((await said(app, () => app.press(0.15, 0.4))).text).toMatch(/[2二]乗/)
})

test('小さい字で右上に置いた指数を、本文の数字とつなげて別の数にしない', async ({ app }) => {
  // PowerPoint の上付き: 大きさ 2/3、文字の大きさの 30% 上げる
  const sup = t('10', 144, 200 + 24 * 0.9 - 24 * 0.3 - 16 * 0.9, 16)
  await app.open(makePdf([{ items: [title('容量の話'), t('容量は2', 60, 200), sup, t('バイトです。', 160, 200)] }]))
  const { text } = await said(app, () => app.press(0.1, 0.4))
  expect(text).toContain('バイトです')
  expect(text).not.toContain('210')
})

test('#define と #include "…" に、書いていない「インクルード」を足さない', async ({ app }) => {
  await app.open(makePdf([{ items: [title('コードの話'), t('#define N 10', 60, 160), t('#include "my.h"', 60, 280)] }]))
  const define = await said(app, () => app.press(0.1, 0.32))
  const include = await said(app, () => app.press(0.1, 0.545))
  expect.soft(define.text).toMatch(/シャープ\s*デファイン エヌ 10/)
  expect.soft(define.text).not.toContain('インクルード')
  expect.soft(include.text.match(/インクルード/g)).toHaveLength(1)
})

test('LaTeX の作り方で上げた指数を、落とさずに読む', async ({ app }) => {
  // LaTeX の 10pt の本文: 上付きは 7pt で、3.63pt 上がる
  const sup = t('2', 115, 80 + 9 - 3.63 - 6.3, 7)
  await app.open(makePdf([{ width: 400, height: 300, items: [t('計算量の話', 60, 20, 16), t('計算量はO(n', 60, 80, 10), sup, t(')です。', 119, 80, 10)] }]))
  const { text } = await said(app, () => app.press(0.2, 0.285))
  expect(text).toContain('です')
  expect(text).toMatch(/[2二²]/)
})

test('脚注の番号は、指数として読まない', async ({ app }) => {
  const sup = t('1', 108, 200 + 24 * 0.9 - 24 * 0.3 - 16 * 0.9, 16)
  await app.open(makePdf([{ items: [title('脚注の話'), t('用語', 60, 200), sup, t('の説明です。', 118, 200)] }]))
  const { text } = await said(app, () => app.press(0.1, 0.4))
  expect(text).toContain('の説明です')
  expect(text).not.toContain('乗')
})
