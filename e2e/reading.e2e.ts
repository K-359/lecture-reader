import { expect, test } from './support/app.ts'
import { pdfs } from './support/pdfs.ts'

test('PDF を開き、押した所を読み、▼ で次へ進む', async ({ app }) => {
  await app.open(pdfs.a(), 'a.pdf')
  await app.press(0.2, 0.33)
  await app.waitHeard('あの1ページの項目その一です。')
  await app.waitQuiet()
  await app.next()
  await app.waitHeard('項目その二です。')
  expect(app.errors).toEqual([])
})

test('図の余白を押すと、ひとことを読み、「くわしく」で続きを読む', async ({ app }) => {
  await app.open(pdfs.withImage(), 'image.pdf')
  await app.press(0.75, 0.5)
  await app.waitHeard('図のひとことです。')
  await app.button('くわしく').click()
  await app.waitHeard('くわしい説明の2文目です。')
  expect(app.errors).toEqual([])
})

test('声で質問すると、答えを読む', async ({ app }) => {
  await app.open(pdfs.a(), 'a.pdf')
  await app.button('声で質問する').click()
  await app.button('質問を送る').click()
  await app.waitHeard('答えの2文目です。')
  expect((await app.state()).text).toContain('これは何ですか')
  expect(app.errors).toEqual([])
})
