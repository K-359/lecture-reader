import { expect, ndjson, test, type AppDriver } from './support/app.ts'
import { pdfs } from './support/pdfs.ts'

// 通信・AI・マイク・保存の失敗で、前に見つけて直した不具合

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))
const ask = (app: AppDriver) => app.page.locator('.btn.ask')
const stop = (app: AppDriver) => app.button('■ 止める')
/** 今も鳴っている文 */
const sounding = async (app: AppDriver) => (await app.heard()).filter((h) => h.end === null).map((h) => h.text)
const count = (app: AppDriver, path: string) => app.api.of(path).length
/** 次のページへ行って戻る（画面の中の「説明したばかりの図」を忘れさせる） */
const leaveAndReturn = async (app: AppDriver) => {
  await app.button('次のページ').click()
  await expect(app.page.locator('.page-count')).toHaveText('2/2')
  await wait(300)
  await app.button('前のページ').click()
  await expect(app.page.locator('.page-count')).toHaveText('1/2')
  await wait(500)
}
/** pdfs.withImage() の画像の範囲 */
const IMAGE = { left: 0.5625, top: 0.26, right: 0.9375, bottom: 0.74 }

test('failure-3: 答えの途中で失敗しても、声が出ている間は止められ、標準の声でも届いた分を読む', async ({ app }) => {
  app.api.set('/api/ask', {
    chunks: [
      { data: ndjson({ type: 'answer', text: '一つ目の答えの文を、少し長めに書いておきます。' }) },
      { wait: 100, data: ndjson({ type: 'answer', text: '二つ目の答えの文も、少し長めに書いておきます。' }) },
      { wait: 300, data: ndjson({ type: 'error', error: '読み取りに失敗しました。' }) },
    ],
  })
  await app.open(pdfs.a(), 'a.pdf')
  await app.fake((e) => { e.charMs = 150 })
  await ask(app).click()
  await ask(app).click()
  await app.waitHeard('一つ目の答え')
  await expect(app.page.locator('.badge.error')).toBeVisible()
  // 失敗したら声も止めるか、声が続くなら止められること
  const voice = await sounding(app)
  if (voice.length) expect.soft(await stop(app).isEnabled(), `「${voice}」を読んでいる間に止められる`).toBe(true)
  // 標準の声
  await app.button('標準の声').click()
  await app.fake((e) => { e.heard.length = 0 })
  await ask(app).click()
  await ask(app).click()
  await expect(app.page.locator('.reader-text')).toContainText('二つ目の答え')
  await wait(1500)
  expect.soft(await app.heardText(), '標準の声で読んだ文').toContain('一つ目の答え')
})

test('failure-4: 電波がないときのお知らせが日本語で分かる', async ({ app, page }) => {
  await app.open(pdfs.scan(), 'scan.pdf')
  await page.context().setOffline(true)
  await app.press(0.5, 0.5)
  const badge = app.page.locator('.badge.error').first()
  await expect(badge).toBeVisible()
  const message = await badge.innerText()
  await page.context().setOffline(false)
  expect(message, '画面のお知らせ').not.toMatch(/[A-Za-z]{4,}/)
})

test('failure-6: 図の一部を囲んで聞いたあとでも、図の余白を押せば図全体の説明を聞ける', async ({ app }) => {
  app.api.set('/api/explain', (c) => {
    const t = c.body.target
    const s =
      t.type === 'rect'
        ? { kind: 'diagram', summary: '囲んだ所だけの説明です。', bbox: { left: t.left, top: t.top, right: t.right, bottom: t.bottom } }
        : { kind: 'diagram', summary: '図の全体の説明です。', bbox: IMAGE }
    return { delay: 50, chunks: [{ data: ndjson({ type: 'done', ...s, steps: [{ text: 'くわしい説明です。', box: null }] }) }] }
  })
  await app.open(pdfs.withImage(), 'image.pdf')
  await app.drag(0.62, 0.36, 0.8, 0.6)
  await app.waitHeard('囲んだ所だけの説明です。')
  await app.waitQuiet()
  await leaveAndReturn(app)
  await app.press(0.7, 0.5)
  await app.waitHeard('図の全体の説明です。', 4000)
})

test('failure-7: 録音の途中でマイクが切れても、「考え中」のまま固まらない', async ({ app, page }) => {
  // 標準の動き: 音の元（トラック）が切れると、録音は自分で止まって inactive になり、そのあとの stop() は何もしない
  await page.evaluate(() => {
    const w = window as any
    const Fake = w.MediaRecorder
    w.MediaRecorder = class extends Fake {
      constructor() {
        super()
        w.__micLost = () => super.stop()
      }
      stop() {
        if ((this as any).state !== 'inactive') super.stop()
      }
    }
  })
  await app.open(pdfs.a(), 'a.pdf')
  await ask(app).click()
  await expect(ask(app)).toHaveText('● 送る')
  await page.evaluate(() => (window as any).__micLost())
  await wait(300)
  // 直し方によっては、もう自分で送り終わっている（または、やめている）
  if ((await ask(app).innerText()) === '● 送る') await ask(app).click()
  await wait(3000)
  await expect(ask(app)).toHaveText('質問')
  await expect(ask(app)).toBeEnabled()
})

test('failure-8: 保存場所とのつながりが切れても、覚えた図の説明を使い続ける', async ({ app, page }) => {
  await page.addInitScript(() => {
    const open = IDBFactory.prototype.open
    IDBFactory.prototype.open = function (name: string, version?: number) {
      const req = open.call(this, name, version)
      req.addEventListener('success', () => ((window as any).__db = req.result))
      return req
    }
  })
  await page.reload()
  app.api.set('/api/explain', () => {
    const s = { kind: 'photo', summary: '図のひとことです。', bbox: IMAGE }
    return { chunks: [{ data: ndjson({ type: 'done', ...s, steps: [{ text: 'くわしい説明です。', box: null }] }) }] }
  })
  await app.open(pdfs.withImage(), 'image.pdf')
  await app.press(0.75, 0.5)
  await app.waitHeard('図のひとことです。')
  await app.waitQuiet()
  await leaveAndReturn(app)
  await app.press(0.75, 0.5)
  await expect.poll(async () => (await app.heard()).length).toBe(2)
  await app.waitQuiet()
  // ここまでは、覚えた説明を使っている（この確認で落ちたら、手順の間違い）
  if (count(app, '/api/explain') !== 1) throw new Error('手順の間違い: 切れる前から覚えていない')
  await leaveAndReturn(app)
  await page.evaluate(() => {
    const db = (window as any).__db as IDBDatabase
    db.close()
    db.dispatchEvent(new Event('close')) // Safari が切ったときは close が届く
  })
  await app.press(0.75, 0.5)
  await expect.poll(async () => (await app.heard()).length).toBe(3)
  await app.waitQuiet()
  expect(count(app, '/api/explain'), 'AI に聞いた回数').toBe(1)
})

test('failure-10: くわしい説明が届く前に図をもう一度押しても、届いたらくわしい説明を読む', async ({ app }) => {
  app.api.set('/api/explain', () => {
    const s = { kind: 'diagram', summary: '図のひとことです。', bbox: IMAGE }
    return { chunks: [{ data: ndjson({ type: 'summary', ...s }) }, { wait: 2500, data: ndjson({ type: 'done', ...s, steps: [{ text: 'くわしい説明です。', box: null }] }) }] }
  })
  await app.open(pdfs.withImage(), 'image.pdf')
  await app.press(0.75, 0.5)
  await app.waitHeard('図のひとことです。')
  await wait(900)
  await app.press(0.75, 0.5)
  await app.waitHeard('くわしい説明です。', 7000)
})

test('failure-11: 声を作っている間に同じ所をもう一度押しても、いつもの声で読む', async ({ app }) => {
  app.api.set('/api/tts', (c) => ({
    delay: 500,
    headers: { 'Content-Type': 'audio/mpeg', 'X-TTS-Engine': 'azure' },
    body: Buffer.from(JSON.stringify({ tts: c.body?.text ?? '', speed: 1 })),
  }))
  await app.open(pdfs.a(), 'a.pdf')
  await app.press(0.2, 0.33)
  await wait(200)
  await app.press(0.2, 0.33)
  await app.waitHeard('あの1ページの項目その一です。')
  await app.waitQuiet()
  expect((await app.heard()).map((h) => h.by), '読んだ声').toEqual(['server'])
})

test('失敗のお知らせは、読んでいる声が終わってから言う（割り込まない）。止めたら言わない', async ({ app }) => {
  await app.fake((e) => { e.charMs = 100 })
  const s = { kind: 'diagram', summary: '左から右へ三つの箱がつながる図です。', bbox: IMAGE }
  app.api.set('/api/explain', { chunks: [{ data: ndjson({ type: 'summary', ...s }) }, { wait: 500, data: ndjson({ type: 'error', error: '図の説明を作れませんでした。' }) }] })
  await app.open(pdfs.withImage(), 'image.pdf')
  await app.press(0.75, 0.5)
  await app.waitHeard('図の説明を作れませんでした。')
  expect((await app.heard()).map((h) => [h.text, h.cut])).toContainEqual(['左から右へ三つの箱がつながる図です。', false])
  await app.waitQuiet()
  await app.fake((e) => { e.heard.length = 0 })
  await app.press(0.75, 0.5)
  await expect(app.page.locator('.badge.error')).toBeVisible()
  await stop(app).click()
  await wait(1500)
  expect(await app.heardText()).not.toContain('作れませんでした')
})

test('くわしい説明を待っている間に失敗したら、そう言ってから次へ進む（通して読む）', async ({ app }) => {
  await app.page.evaluate(() => { localStorage.setItem('autoRead', 'on'); localStorage.setItem('autoDetail', 'on') })
  await app.page.reload()
  const s = { kind: 'diagram', summary: '図です。', bbox: IMAGE }
  app.api.set('/api/explain', { chunks: [{ data: ndjson({ type: 'summary', ...s }) }, { wait: 1500, data: ndjson({ type: 'error', error: '図の説明を作れませんでした。' }) }] })
  await app.open(pdfs.withImage(), 'image.pdf')
  await app.press(0.75, 0.5)
  await app.waitHeard(/図です。｜.*作れませんでした。｜./)
})
