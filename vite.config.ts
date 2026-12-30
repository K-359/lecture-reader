import { cp, readFile, stat } from 'node:fs/promises'
import { createRequire } from 'node:module'
import path from 'node:path'
import react from '@vitejs/plugin-react'
import { defineConfig, loadEnv, type Plugin } from 'vite'

/**
 * pdf.js が実行中に読みに行くファイル（日本語の文字の対応表 CMap、標準フォント、画像の復号用 wasm、色の ICC）を
 * /pdfjs/ から配る。これがないと、フォントを埋め込んでいない日本語の PDF で文字が全部消える。
 * 開発中は node_modules から直接返し、ビルド時は出力先にコピーする。
 */
const PDFJS_ASSET_DIRS = ['cmaps', 'standard_fonts', 'wasm', 'iccs']

function pdfjsAssets(): Plugin {
  const pdfjsRoot = path.dirname(createRequire(import.meta.url).resolve('pdfjs-dist/package.json'))
  let outDir = 'dist'
  return {
    name: 'pdfjs-assets',
    configResolved(config) {
      outDir = path.resolve(config.root, config.build.outDir)
    },
    configureServer(server) {
      server.middlewares.use('/pdfjs', async (req, res, next) => {
        const rel = decodeURIComponent((req.url ?? '').split('?')[0]).replace(/^\/+/, '')
        const [dir] = rel.split('/')
        const file = path.join(pdfjsRoot, rel)
        if (!PDFJS_ASSET_DIRS.includes(dir) || !file.startsWith(pdfjsRoot + path.sep)) return next()
        try {
          if (!(await stat(file)).isFile()) return next()
          if (file.endsWith('.wasm')) res.setHeader('Content-Type', 'application/wasm')
          res.end(await readFile(file))
        } catch {
          next()
        }
      })
    },
    async closeBundle() {
      for (const dir of PDFJS_ASSET_DIRS) {
        await cp(path.join(pdfjsRoot, dir), path.join(outDir, 'pdfjs', dir), { recursive: true })
      }
    },
  }
}

// https://vite.dev/config/
export default defineConfig(({ mode }) => ({
  plugins: [react(), pdfjsAssets()],
  // 声の聞き比べページ（compare.html）は開発中だけ使う（npm run dev で /compare.html を開く）。
  // 公開版には API（/api/compare/）がないので、ビルドには含めない
  server: {
    port: 5175,
    strictPort: true,
    // ふだんはこの PC からだけ開ける。タブレットから同じ Wi-Fi で開くときは npm run dev:lan（vite --host）
    proxy: {
      // API サーバーと同じく .env の API_PORT を読む。
      // Host は書き換えない（API は、依頼元のページ（Origin）と Host が同じかを見て、ほかのサイトからの依頼を断る）
      '/api': { target: `http://127.0.0.1:${loadEnv(mode, process.cwd(), '').API_PORT || 8787}`, changeOrigin: false },
    },
    fs: {
      // 開発中に配らないファイル。書くと Vite の既定の一覧と置き換わるので、既定の分も書いておく。最後の 2 つがこのアプリの分
      // （samples/private は著作物の講義資料。npm run dev:lan のとき、同じ Wi-Fi の人に開かれないように）
      deny: [
        '.env',
        '.env.*',
        '*.{crt,pem,key,p12,pfx,cer,der}',
        '.npmrc',
        '.yarnrc.yml',
        '**/.git/**',
        '.dev.vars*',
        '**/samples/private/**',
      ],
    },
  },
}))
