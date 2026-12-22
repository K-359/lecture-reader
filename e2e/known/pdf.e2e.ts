import { expect, test, known } from '../support/app.ts'
import { makePdf, sample, slide, type Item } from '../support/pdfs.ts'

/**
 * PDF から文字を取り出す所・読む順番の、まだ直していない不具合。
 * どれも正しい動きを書いてあるので、今は失敗する。直ったら、そのテストの known() を外す。
 * RAW=1 を付けて動かすと、known() なしの本当の失敗の理由が見える。
 */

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

test('pdf-4 ①②③ の項目を、1 つずつに分けて読む', async ({ app }) => {
  known()
  await app.open(makePdf([{ items: [title('手順'), t('①入力を読む', 60, 160), t('②合計を計算する', 60, 198), t('③3つの値を出力する', 60, 236)] }]))
  const { text } = await said(app, () => app.press(0.15, 0.465))
  expect.soft(text).toContain('つの値を出力する')
  expect.soft(text).not.toContain('入力を読む')
  expect.soft(text).not.toContain('33つ')
})

test('pdf-5 if や int だけの行を、文字化けとみなさずそのまま読む', async ({ app }) => {
  known()
  await app.open(makePdf([{ items: [title('予約語の一覧'), t('if', 60, 160), t('int', 60, 260), t('while', 60, 360)] }]))
  // while（5 文字）は今もそのまま読める。同じように読めるはず
  expect((await said(app, () => app.press(0.08, 0.69))).ai).not.toContain('/api/read')
  expect.soft((await said(app, () => app.press(0.07, 0.32))).ai).not.toContain('/api/read')
  expect.soft((await said(app, () => app.press(0.07, 0.505))).ai).not.toContain('/api/read')
})

test('pdf-6 「長」が部首の文字（⻑ U+2ED1）で入っていても、文字データをそのまま読む', async ({ app }) => {
  known()
  const pdf = sample('figures')
  await app.open(pdf)
  const at = await app.page.evaluate(async (b64) => {
    const { openPdfData, getPage } = await import('/src/lib/pdf.ts' as string)
    const { textBlocks } = await import('/src/lib/textLayer.ts' as string)
    const page = await getPage(await openPdfData(Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))), 1)
    for (const b of await textBlocks(page)) {
      const i = b.lines.findIndex((l: string) => /[長⻑]/.test(l))
      if (i >= 0) return { x: (b.boxes[i].left + b.boxes[i].right) / 2, y: (b.boxes[i].top + b.boxes[i].bottom) / 2 }
    }
    return null
  }, pdf.toString('base64'))
  expect(at).not.toBeNull()
  const { text, ai } = await said(app, () => app.press(at!.x, at!.y))
  expect.soft(ai).not.toContain('/api/read')
  expect.soft(text).toMatch(/長/)
})

test('pdf-8 文字のないページに来ても、もう一度 ▼ を押せば次のページへ進む', async ({ app }) => {
  known()
  await app.open(makePdf([slide('空', 1), { items: [] }, slide('空', 3)]))
  await said(app, () => app.press(0.2, 0.59)) // 1 ページ目の最後の項目
  expect((await said(app, () => app.next())).text).toContain('2ページ目です')
  expect((await said(app, () => app.next())).text).toContain('3ページ目です')
})

test('pdf-9 下に絵が敷いてある文も、▼ で読む', async ({ app }) => {
  known()
  await app.open(
    makePdf([{ items: [title('枠つきの見出し'), { image: [50, 130, 860, 300], gray: 1 }, t('・枠の中の大事な文その一です。', 80, 170), t('・枠の中の大事な文その二です。', 80, 260), t('枠の下の文です。', 60, 470)] }]),
  )
  let all = ''
  for (let i = 0; i < 5 && !all.includes('枠の下'); i++) all += (await said(app, () => app.next())).text
  expect(all).toContain('枠の下の文です')
  expect(all).toContain('大事な文その一')
})

test('pdf-10 段の間が 1 文字ぶんほどの 2 段組みで、左右の段の行をつなげない', async ({ app }) => {
  known()
  // 論文でよくある形: 10pt の字、段の間 12pt。左右の行の高さは 3pt ずれている
  const EN = ['alpha process waits for a while', 'and another process then starts', 'to use the shared memory region', 'so both of them can go on later']
  const items = [t('A Paper Title', 220, 40, 20), ...EN.flatMap((s, i) => [t(`LEFT ${s}`, 60, 120 + i * 12, 10), t(`RIGHT ${s}`, 60 + 36 * 5 + 12, 123 + i * 12, 10)])]
  await app.open(makePdf([{ width: 612, height: 792, items }]))
  const { text } = await said(app, () => app.press(0.2, 0.16))
  expect(text).toContain('LEFT')
  expect(text).not.toContain('RIGHT')
})

test('pdf-11 左右 2 列の箇条書きを、左の列を読み終えてから右の列へ進む', async ({ app }) => {
  known()
  // 題が右の列の上まで伸びている、ふつうの「2 つのコンテンツ」のスライド。列の間は 100pt、行の間は 14pt
  const items = [t('二つのスケジューリング方式の特徴を比べる', 60, 30, 36), ...[1, 2, 3].flatMap((i) => [t(`・左の${i}つ目の特徴を書く`, 60, 90 + i * 40), t(`・右の${i}つ目の特徴を書く`, 500, 90 + i * 40)])]
  await app.open(makePdf([{ items }]))
  let all = ''
  for (let i = 0; i < 7; i++) all += (await said(app, () => app.next())).text
  expect([...all.matchAll(/([左右])の\d/g)].map((m) => m[1]).join('')).toBe('左左左右右右')
})

test('pdf-13 パスワード付きの PDF は、パスワードのせいで開けないと分かる', async ({ app }) => {
  known()
  await app.open(Buffer.from(LOCKED, 'base64'), 'locked.pdf', false)
  await expect.poll(async () => (await app.state()).badges.join()).toContain('開けません') // 開けないこと自体は今も出る
  const s = await app.state()
  expect([...s.badges, ...s.alerts, s.text ?? ''].join()).toContain('パスワード')
})

test('pdf-14 書き方の説明「for (初期化; 条件式; 更新式)」の日本語を、1 字ずつに切らない', async ({ app }) => {
  known()
  await app.open(makePdf([{ items: [title('くり返しの書き方'), t('for (初期化; 条件式; 更新式)', 60, 200)] }]))
  const { text } = await said(app, () => app.press(0.15, 0.4))
  expect(text).toContain('フォー')
  expect(text).toContain('初期化')
})

test("pdf-15 コードの '\\0' を、バックスラッシュも名前で読む", async ({ app }) => {
  known()
  await app.open(makePdf([{ items: [title('文字列の終わり'), t("s[3] = '\\0';", 60, 200)] }]))
  const { text } = await said(app, () => app.press(0.1, 0.4))
  expect(text).toContain('セミコロン')
  expect(text).toContain('バックスラッシュ')
})

/** パスワード付き（himitsu）の 1 ページの PDF */
const LOCKED =
  'JVBERi0xLjMKJeLjz9MKMSAwIG9iago8PAovUHJvZHVjZXIgPGYwM2IzOTA2Mzg+Cj4+CmVuZG9iagoyIDAgb2JqCjw8Ci9UeXBlIC9QYWdlcwovQ291bnQgMQovS2lkcyBbIDQgMCBSIF0KPj4KZW5kb2JqCjMgMCBvYmoKPDwKL1R5cGUgL0NhdGFsb2cKL1BhZ2VzIDIgMCBSCj4+CmVuZG9iago0IDAgb2JqCjw8Ci9UeXBlIC9QYWdlCi9SZXNvdXJjZXMgPDwKPj4KL01lZGlhQm94IFsgMC4wIDAuMCAyMDAgMTAwIF0KL1BhcmVudCAyIDAgUgo+PgplbmRvYmoKNSAwIG9iago8PAovViAyCi9SIDMKL0xlbmd0aCAxMjgKL1AgNDI5NDk2NzI5MgovRmlsdGVyIC9TdGFuZGFyZAovTyA8OWVmODU4NGY1YjJhYmJiZDUwNjJmZjVjZWRlMTViYWRkMGZkMWViMGNmNTc5YTUwODQ0NzU3YmQ1MzZjMzkyYj4KL1UgPDg2YjU5MDZkYjdmMTUxMTJmYTk3NzM3MTQ1MDQ1OWEyMjhiZjRlNWU0ZTc1OGE0MTY0MDA0ZTU2ZmZmYTAxMDg+Cj4+CmVuZG9iagp4cmVmCjAgNgowMDAwMDAwMDAwIDY1NTM1IGYgCjAwMDAwMDAwMTUgMDAwMDAgbiAKMDAwMDAwMDA1OSAwMDAwMCBuIAowMDAwMDAwMTE4IDAwMDAwIG4gCjAwMDAwMDAxNjcgMDAwMDAgbiAKMDAwMDAwMDI2MSAwMDAwMCBuIAp0cmFpbGVyCjw8Ci9TaXplIDYKL1Jvb3QgMyAwIFIKL0luZm8gMSAwIFIKL0lEIFsgPDY0NjE2MTM2MzU2NjM3MzY2NjY1MzkzNzY0NjUzODM1MzI2MTMxMzA2NjY0MzMzMTMyMzE2NTYyMzYzNjMzMzM+IDw2NDYxNjEzNjM1NjYzNzM2NjY2NTM5Mzc2NDY1MzgzNTMyNjEzMTMwNjY2NDMzMzEzMjMxNjU2MjM2MzYzMzMzPiBdCi9FbmNyeXB0IDUgMCBSCj4+CnN0YXJ0eHJlZgo0NzYKJSVFT0YK'
