/**
 * Service Worker。画面の部品（JS・CSS・pdf.js の文字の対応表など）を iPad に保存しておき、次から速く開けるようにする。
 *
 * - 画面そのもの（HTML）: まずネットから取る。つながらないときだけ保存したものを出す（新しい版をすぐ反映するため）
 * - /assets/ と /pdfjs/: 一度取ったら保存したものを使う（/assets/ はファイル名に中身のハッシュが入るので古くならない）
 * - /api/（読み取り・図の説明・音声）: 保存しない。毎回サーバーに聞く
 *
 * 保存の仕方を変えたときは VERSION を上げる。古い保存は次に開いたときに消える。
 */
const VERSION = 'v1'
const CACHE = `lecture-reader-${VERSION}`

self.addEventListener('install', () => self.skipWaiting())

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      for (const key of await caches.keys()) {
        if (key.startsWith('lecture-reader-') && key !== CACHE) await caches.delete(key)
      }
      await self.clients.claim()
    })(),
  )
})

self.addEventListener('fetch', (event) => {
  const req = event.request
  if (req.method !== 'GET') return
  const url = new URL(req.url)
  if (url.origin !== self.location.origin || url.pathname.startsWith('/api/')) return

  if (req.mode === 'navigate') {
    event.respondWith(networkFirst(req))
  } else if (url.pathname.startsWith('/assets/') || url.pathname.startsWith('/pdfjs/')) {
    event.respondWith(cacheFirst(req))
  }
})

async function networkFirst(req) {
  const cache = await caches.open(CACHE)
  try {
    const res = await fetch(req)
    if (res.ok) await cache.put(req, res.clone())
    return res
  } catch (e) {
    const saved = (await cache.match(req)) ?? (await cache.match('/'))
    if (saved) return saved
    throw e
  }
}

async function cacheFirst(req) {
  const cache = await caches.open(CACHE)
  const saved = await cache.match(req)
  if (saved) return saved
  const res = await fetch(req)
  if (res.ok) await cache.put(req, res.clone())
  return res
}
