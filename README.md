# 講義資料よみあげ（lecture-reader）

LHON（レーベル遺伝性視神経症）などで講義資料が見えにくい学生のための Web アプリです。
講義資料の PDF を開き、読みたい場所をクリック（タブレットではタップ）すると、その部分の文字を読み上げます。

## しくみ

読み方の切り替えはありません。押した場所に合わせて、次の順に一番よい読み方を選びます。

1. **押した場所に文字があれば PDF の文字データ**（pdf.js）から、その「まとまり」（箇条書きの1項目・段落・見出しなど）を探して読む。
   VLM を通さないので一瞬で返る。図の中のラベルを押したときも、そのラベルを読む
2. **文字のない場所（図の余白や、貼られた画像の上）なら図の説明**（下の「図の説明」）。図の範囲は VLM に答えてもらう
3. **文字データがない（スキャンした PDF）、または文字化けしているなら VLM（Claude）で書き起こす**。
   押した場所に印を付けた画像（ページ全体と周りの拡大）を API サーバー経由で送る。
   文字化けは、講義資料にまず出てこない文字（「⚄ᡞ኱Ꮫ」「φϫιη」など）が混ざっているか、
   「count」が「nt」になるような文字の抜け落ちがあるかで見分ける

**↓キー（▼ 次）で、今読んだまとまりの次を読みます**（↑キー・▲ 前で前）。ページの中の文字のまとまりと、貼られた画像を、
空白の帯で上下・左右に切り分けて（XY-cut）読む順に並べるので、2段組みでも同じ段を上から読み、それから隣の段へ進みます。
画像に来たら AI がその画像を説明し、ページの終わりでは「◯ページ目です」と言ってから次のページを読みます。

取り出した文字は画面下に大きく表示し、読んでいる範囲をページ上で黄色く囲みます。
読み上げ中は、**今読んでいる行だけを太い枠で光らせます**（ほかの行は細い枠）。
読み上げは短く区切って再生しているので、今どの区切りを読んでいるかから、その行が分かります。
光る枠は、次の行へ瞬間移動せず、ゆっくり動き出してゆっくり止まります（0.5 秒）。
**「読む所に寄る」をオンにすると（既定でオン）、読んでいる行へ少しだけ拡大して寄ります**（最大 1.3 倍、0.9 秒かけてなめらかに）。
酔わないよう、次の行が今の画面の中に見えている間はカメラを動かさず、画面の端に近づいたときだけ動かします。
読み終わって 1.5 秒たつと、ページ全体の表示に戻ります。ページを拡大表示（＋）しているときと、
OS の「視差効果を減らす」がオンのとき（既定でオフになる）は寄りません。
読み上げの声は3種類から選べます（既定は Azure）。`=` や `≦` などの記号は読み方に直してから読みます。

- **Azure**（既定）：Azure AI Speech の日本語ニューラル音声。聞き比べ（下の「声の聞き比べ」）で、自然さと速さが一番だった。
  1文を0.3秒ほどで合成できるので、細かく切らずに1文ずつ合成し、抑揚を自然にしている。声は設定で選べる
  （既定は速い Nanami。より自然な高音質の DragonHD も選べるが、声が出るまで少し長い）。
  1回で合成した文の中に行の切れ目があるときは、音声の長さを文字数で割って、だいたいの時刻に光らせる行を進める。
  設定は下の「声の聞き比べ」の Azure の手順と同じ（`.env` に `AZURE_SPEECH_KEY` と `AZURE_SPEECH_REGION`）
- **標準の声**：ブラウザの音声合成（Web Speech API）。待ち時間がほぼない
- **VOICEVOX**：日本語が自然。API サーバー経由で PC の VOICEVOX エンジンにつなぐので、タブレットからも使える。
  文を短く区切り、読んでいる間に次の文を合成しておくことで待ちを減らしている。
  Azure や VOICEVOX につながらないときは、自動で標準の声に切り替える

### 図の説明

図やグラフは、VLM（Claude）に2段階の説明を作らせます。

- **概要**：30字くらいのひとこと。何の図か、その図が一番伝えたいこと
- **くわしく**：150〜250字を4〜8文に分けたもの。図の中身を、指でたどれる順に「左上」「中央」などの位置の言葉を付けて説明。
  **文ごとに、その文が話している部品（箱・矢印・表の行など）の範囲も返させ、その文を読んでいる間その部品を光らせます**。
  画像で貼られた図や写真のように PDF に文字データがない図でも、同じように光らせられる

図の範囲や部品の範囲は、ページ全体の画像の**ピクセル座標**で答えさせています（0〜1 の割合で答えさせるより、ずっと正確だった）。
返事は少しずつ受け取り、概要と図の範囲が届いた時点で読み始めるので、くわしい説明ができあがるのを待ちません。

説明を聞く方法は2つです。

- 図の余白（文字のない所）や、貼られた画像の上を押す。その図全体を説明する
- 説明してほしい所を**ドラッグで囲む**。囲んだ範囲だけを説明する。
  タッチでは、ページが画面に収まっているときだけ使える（拡大してはみ出しているときは、指のドラッグをスクロールに使うため）

説明した図はページ上で黄色く囲みます。同じ図の余白をもう一度押すか「くわしく」を押すと、くわしい説明を読みます。
LHON では色の見分けも弱くなることがあるので、色だけで区別せず、形・位置・ラベルで説明させています。

## 使い方

```bash
npm install
cp .env.example .env   # ANTHROPIC_API_KEY を書く
npm run dev
```

VOICEVOX の声を使うときは、先に [VOICEVOX](https://voicevox.hiroshiba.jp/) を起動しておきます（エンジンが `localhost:50021` で動く）。
使うキャラクターの利用規約に従い、画面下に「音声：VOICEVOX:キャラクター名」と表示しています。

- PC: http://localhost:5175
- タブレット（同じ Wi-Fi）: ターミナルに出る `Network:` の URL

キーボード操作:

| キー | 動き |
| --- | --- |
| スペース | 上の操作バーと下の読み取り欄を隠す／出す（PDF を画面いっぱいに出す） |
| ← → | 前／次のページ |
| ↓ ↑ | 次／前のまとまりを読む（ページの終わりでは次のページへ進む） |
| Esc | 読み上げを止める |

タブレットでは、上の操作バーの「隠す」ボタンで PDF を画面いっぱいに出します。
画面いっぱいのときは PDF の上に何も重ねず、操作は画面の下の帯 1 本にまとめています（左から ▲ 前・▼ 次／くわしく・もう一度・止める／◀ ページ ▶・メニュー）。
帯を上下 2 本にすると、4:3 の資料を横向きの iPad に出したときに PDF がかなり小さくなるためです。
ボタンの位置は読み上げ中でも変わらないので、場所で覚えて押せます。

`samples/sample.pdf` は動作確認用のスライド、`samples/figures.pdf` はグラフと流れの図の見本です。
実際の講義資料で確かめるときは `samples/private/` に置きます（著作物なので Git には入れない）。

### 声の聞き比べ（/compare.html）

`npm run dev` のまま http://localhost:5175/compare.html を開くと、同じ文を VOICEVOX・Google・Azure の声で読み比べられます。
講義資料に出てくる読み間違えやすい例文（CPU、I/O、並行と並列、横取り、malloc など）が入っていて、文を貼り付けて足すこともできます。

- **声まで**：アプリと同じように、最初のかたまり（読点や助詞までの短い部分）だけを合成して受け取るまでの時間
- **全体**：文全体を合成して受け取るまでの時間。Azure は合成しながら少しずつ返すので、少しずつ再生した場合の目安も出す
- 読み間違いに印を付けると、声ごとの数が上に出る（印と足した文はブラウザに保存される）

Google と Azure を使うには、`.env` にキーを書いて `npm run dev` を起動し直します。キーがない声は「未設定」と表示されます。

- **Google**（Chirp 3 HD など。毎月100万文字まで無料）：Google Cloud でプロジェクトを作り、Cloud Text-to-Speech API を有効にする。
  「認証情報」で API キーを作り、使える API を Text-to-Speech API だけに制限してから `GOOGLE_TTS_API_KEY` に書く
- **Azure**（毎月50万文字まで無料の F0 プラン）：Azure portal で「Speech サービス」のリソースを作る（リージョンは Japan East など）。
  「キーとエンドポイント」のキー1を `AZURE_SPEECH_KEY`、リージョン名（例 `japaneast`）を `AZURE_SPEECH_REGION` に書く

### iPad のホーム画面に追加する（PWA）

公開したアドレス（HTTPS）を iPad の Safari で開き、共有ボタン →「ホーム画面に追加」を押すと、
アイコン「よみあげ」からアプリのように開けます（アドレスバーが出ず、画面を広く使えます）。

- 公開版（`npm run build` の出力）では Service Worker が画面の部品を iPad に保存し、次から速く開きます
- 読み取り・図の説明・声はサーバーを使うので、電波のない所では使えません
- 開発中（`npm run dev`）は Service Worker を使いません。公開版と同じ動きは `npm run build` のあと `npx vite preview` で確かめられます
- アイコンの図柄は `public/icon.svg`。変えたら `python3 scripts/make-icons.py` で PNG を作り直します（Pillow が必要）

## 公開する（Cloudflare Workers）

画面（`dist/`）と API（`server/worker.ts`）を、Cloudflare Workers の 1 つのアドレスから出します。
利用者は Cloudflare Access で絞ります。Access を通っていないリクエストは API が断るので（403）、
Access の設定が済むまでは公開しても API のキーは使われません。

公開版では VOICEVOX（手元の PC で動かすもの）と声の聞き比べは使えません。声は Azure と標準の声だけです。

1. Cloudflare のアカウントを作る（無料）
2. Cloudflare にログインする（ブラウザが開く）

   ```bash
   npx wrangler login
   ```

3. 公開する。終わると `https://lecture-reader.<アカウントのサブドメイン>.workers.dev` のアドレスが出る

   ```bash
   npm run deploy
   ```

4. `.env` のキー（`ANTHROPIC_API_KEY`・`AZURE_SPEECH_KEY`・`AZURE_SPEECH_REGION`）を Cloudflare に登録する。値は画面に出ない

   ```bash
   npm run deploy:secrets
   ```

5. ダッシュボードで Access を付ける: Workers & Pages → lecture-reader → Access → Protect this Worker behind Access → All traffic。
   入れる人をメールアドレスで絞るときは、Zero Trust → Access → Applications でこのアプリのポリシーを編集する
   （「メールドメイン」は、そのドメインのアドレスを持つ人が誰でも入れてしまうので使わない）
6. Access タブの「アプリケーションの値」にある AUD タグと、JWKS の URL のホスト（`https://<チーム名>.cloudflareaccess.com`）を
   `wrangler.jsonc` の `vars`（`ACCESS_AUD`・`ACCESS_TEAM_DOMAIN`）に書き、もう一度 `npm run deploy` する。
   Worker はこの値でログインの証明（JWT）を確かめ、確かめられないリクエストを断る
7. iPad の Safari で公開したアドレスを開き、ログインして「ホーム画面に追加」する

あとで直したときは `npm run deploy` だけで公開し直せます。キーを変えたときは `npm run deploy:secrets` を実行します。

- Cloudflare と同じ動きを手元で試すには `npm run dev:worker`（`http://localhost:8788`。手元では Access を確かめない）
- 無料プランは 1 回のリクエストで使える計算時間が 10 ミリ秒まで（通信を待つ時間は数えない）。
  測ると、声は 5〜20 ミリ秒、図の説明は約 100 ミリ秒使っていた。今は動いているが、
  「CPU の上限を超えた」エラー（1102）が出るようなら有料プラン（Workers Paid）にする

## 構成

- `src/` … フロントエンド（React + Vite）
  - `lib/pdf.ts` PDF の読み込みと描画
  - `lib/textLayer.ts` PDF の文字データから行・まとまりを取り出す
  - `lib/speechText.ts` 記号を読み方に直す
  - `lib/capture.ts` VLM に送る画像の切り出し
  - `lib/speech.ts` 読み上げ
  - `lib/readingOrder.ts` ↓キーで読む順（XY-cut）
  - `lib/images.ts` ページに貼られた画像の位置
  - `compare/` 声の聞き比べページ
- `public/` … そのまま配るファイル
  - `manifest.webmanifest` ホーム画面に追加したときの名前・アイコン・表示のしかた
  - `sw.js` Service Worker（画面の部品を保存する。/api/ は保存しない）
  - `icon.svg` / `icon-*.png` / `apple-touch-icon.png` アイコン
- `server/` … API サーバー（Hono）。API キーをブラウザに渡さないために Claude の呼び出しはここで行う
  - `app.ts` API の中身（読み取り・図の説明・声）
  - `node.ts` 開発用の入口（`npm run dev`。VOICEVOX と声の聞き比べも使える）
  - `worker.ts` 公開用の入口（Cloudflare Workers。Access を通ったリクエストだけ受ける）
  - `prompt.ts` 読み取り・図の説明の指示文
  - `voicevox.ts` VOICEVOX への中継
  - `azure.ts` Azure の音声合成への中継
  - `compareTts.ts` 声の聞き比べ用（VOICEVOX・Google・Azure）
- `wrangler.jsonc` … Cloudflare Workers の設定
- `scripts/` … `push-secrets.mjs`（`.env` のキーを Cloudflare に登録）、`make-icons.py`（アイコンの PNG を作る）

## 設定（.env）

| 変数 | 既定値 | 内容 |
|---|---|---|
| `ANTHROPIC_API_KEY` | — | Claude API のキー |
| `READER_MODEL` | `claude-haiku-5-5` | 読み取りに使うモデル |
| `READER_EFFORT` | `low` | effort（`low` / `medium` / `high`） |
| `READER_THINKING` | `off` | 思考の有無。思考を切れないモデル（`claude-opus-5-5` など）では `on` にする |
| `API_PORT` | `8787` | API サーバーのポート |
| `VOICEVOX_URL` | `http://127.0.0.1:50021` | VOICEVOX エンジンの URL |
| `GOOGLE_TTS_API_KEY` | — | 声の聞き比べ用。Google Cloud の API キー |
| `AZURE_SPEECH_KEY` / `AZURE_SPEECH_REGION` | — | Azure の声（既定の声）と声の聞き比べ用。Speech リソースのキーとリージョン |
