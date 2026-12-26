import assert from 'node:assert/strict'
import { test } from 'node:test'
import Anthropic from '@anthropic-ai/sdk'

// サーバーだけの確認。npx tsx --test --test-force-exit e2e/server.test.ts
process.env.ANTHROPIC_API_KEY = 'test'
const { app, columnOrder, distinctFigures, droppedFormula, finishedItems, lineRange, plainProbability, plainSymbols, readingOrder, timeTableSteps, titleLines, toSteps, untold, uprightVector, withoutCounts, withoutRemarks } = await import('../server/app.ts')
const { timeTable } = await import('../server/prompt.ts')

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

test('読む順の答えを、行の番号に直す。同じ行や、ない図は 1 回だけ・なしにする', () => {
  assert.deepEqual(lineRange('2,4-6', 5), [1, 3, 4])
  assert.deepEqual(lineRange('', 5), [])
  const figures = new Map([[2, 0]])
  assert.deepEqual(readingOrder(['1-2', 'F2', '2,3', 'F1', 'F2', 5], figures, 4), [{ lines: [0, 1] }, { figure: 0 }, { lines: [2] }])
  assert.deepEqual(readingOrder(undefined, figures, 4), [])
})

test('図の中に文で書かれているのに、説明に出てこなかった言葉を、最後に言う', () => {
  const word = (text: string, top: number, formula = false) => ({ text, left: 0.1, top, right: 0.4, bottom: top + 0.05, formula })
  const words = [word('雨の日は練習を休みます', 0.2), word('晴れの日は外で走ります', 0.4), word('軸', 0.5), word('int main() { 日本語の説明です }', 0.6)]
  const [last, ...more] = untold(words, '晴れの日は外で走ることにしています。')
  assert.equal(more.length, 0)
  assert.match(last.text, /雨の日は練習を休みます/)
  assert.doesNotMatch(last.text, /晴れ|軸|int/)
  assert.deepEqual(untold(words.slice(1, 2), '晴れの日は外で走ります。'), [])
})

/** 行。at は [左, 上]、幅は 0.4、高さは 0.05 */
const line = (text: string, left: number, top: number, width = 0.4) => ({ text, left, top, right: left + width, bottom: top + 0.05, formula: false })

test('図の中の言葉の付け足し: 折り返した文はつなげ、切れはし・凡例の札・もう言った用語は言わない', () => {
  const wrapped = [line('雨の日の練習は体育館を使う', 0.1, 0.2), line('ことができるか先に確かめる', 0.1, 0.255)]
  assert.match(untold(wrapped, '晴れの日は外で走ります。')[0].text, /「雨の日の練習は体育館を使うことができるか先に確かめる」とあります/)
  // 片方の行を言っていれば、文の全体を言ったものとする
  assert.deepEqual(untold(wrapped, '雨の日の練習は、体育館を使うことができるかを見ます。'), [])
  assert.deepEqual(untold([line('ボタンを押して離すことにより', 0.1, 0.2)], ''), [])
  assert.deepEqual(untold([line(':準備をしている時間(休けい)', 0.1, 0.2)], ''), [])
  // 目盛りや表のマスを 1 行に並べたもの
  assert.deepEqual(untold([line('時間割の時刻と教室 1 2 3 4 5 6', 0.1, 0.2)], ''), [])
  assert.deepEqual(untold([line('途中交代(プレイヤーチェンジ)', 0.1, 0.2)], '疲れた人は途中交代で休みます。'), [])
})

test('図のくわしい説明: 描き足した四角のことを言う出だしだけを外す', () => {
  assert.equal(toSteps([{ text: '赤枠の中は、午後の予定です。' }], { width: 100, height: 100 })[0].text, '午後の予定です。')
})

test('図の範囲: 重なった同じ図は 1 つにまとめ、図の番号も同じものを指す。離れた図と、図に重なった式は残す', () => {
  const box = (left: number, top: number, right: number, bottom: number) => ({ left, top, right, bottom })
  const { figures, numbers } = distinctFigures([
    { kind: 'flow', box: box(0.1, 0.1, 0.6, 0.6), labels: [1, 2] },
    { kind: 'other', box: box(0.4, 0.5, 0.6, 0.62), labels: [2, 3] },
    null,
    { kind: 'graph', box: box(0.7, 0.1, 0.9, 0.6), labels: [4] },
    { kind: 'formula', box: box(0.2, 0.2, 0.3, 0.3), labels: [5] },
  ])
  assert.deepEqual(figures.map((f) => f.kind), ['flow', 'graph', 'formula'])
  assert.deepEqual(figures[0], { kind: 'flow', box: box(0.1, 0.1, 0.6, 0.62), labels: [1, 2, 3] })
  assert.deepEqual([...numbers], [[1, 0], [2, 0], [4, 1], [5, 2]])
})

/** 題・左右の段・下の文があるページ。一覧は高さの順なので、左右の行が交互に並ぶ */
const twoColumns = [
  line('電車とバスの比べ方', 0.05, 0.05, 0.9),
  line('電車は決まった時刻に来る', 0.05, 0.2),
  line('バスは道の混み方で遅れる', 0.55, 0.2),
  line('駅まで歩く時間がかかる', 0.05, 0.3),
  line('家の近くの停留所から乗れる', 0.55, 0.3),
  line('急ぐ日はどちらに乗るかを考えて決めましょう', 0.05, 0.5, 0.9),
]

test('行の並べ直し: 左右の段は、左を最後まで並べてから右。項目名と短い値の並びは動かさない', () => {
  assert.deepEqual(columnOrder(twoColumns), [0, 1, 3, 2, 4, 5])
  const pairs = [line('電車で行くときの料金', 0.05, 0.2), line('210', 0.55, 0.2), line('バスで行くときの料金', 0.05, 0.3), line('230', 0.55, 0.3)]
  assert.deepEqual(columnOrder(pairs), [0, 1, 2, 3])
})

test('/api/figures: 段ごとに付け直した番号で聞き、答えは、受け取った一覧の番号に戻して返す。題は最初にする', async (t) => {
  let asked = ''
  // AI につなぐ道具は、最初のテストの fetch をつかんだままなので、fetch ではなく、頼む所を差し替える
  t.mock.method(Anthropic.Messages.prototype, 'create', async (req: unknown) => {
    asked = JSON.stringify(req)
    const reply = { figures: [], title: '1', reading: ['2-3', '1', '4-5', '6'], summary: '要点です。' }
    return { model: 'm', stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify(reply) }], usage: { input_tokens: 1, output_tokens: 1 } }
  })
  const r = await app.request('/api/figures', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...img, lines: twoColumns }) })
  const body = (await r.json()) as { title: number[]; reading: unknown[] }
  assert.match(asked, /3 \[[\d,]+\] 駅まで歩く/)
  assert.deepEqual(body.title, [0])
  assert.deepEqual(body.reading, [{ lines: [0] }, { lines: [1, 3] }, { lines: [2, 4] }, { lines: [5] }])
})

test('題: 本文の箇条書きや文までまとめて答えていたら、その手前まで', () => {
  const lines = [line('練習1', 0.3, 0.05), line('• 3つの数を足して', 0.05, 0.2), line('表示する', 0.05, 0.25)]
  assert.deepEqual(titleLines('1-3', lines), [0])
  assert.deepEqual(titleLines('1-2', [line('長い題の', 0.1, 0.05), line('続き', 0.1, 0.1)]), [0, 1])
  assert.deepEqual(titleLines('1-2', [line('短い題', 0.1, 0.05), line('昨日は雨が降った.', 0.1, 0.1)]), [0])
})

test('読む順: 本文の範囲に挟まった図の部品は除く。部品だけを答えた項目は、別に読むものとして残す', () => {
  assert.deepEqual(readingOrder(['1-4', '5'], new Map(), 5, new Set([1, 2, 4])), [{ lines: [0, 3] }, { lines: [4] }])
})

test('意味で読む文: 番号の付いた記号を「n 番目の x」にし、同じ番号は 1 回だけ言う', () => {
  assert.equal(plainSymbols('$\\mathbf{p}_k$ と $\\mathbf{q}[n]$ の積から $r_k[n]$ を引く'), '$p_k$ と $n$ 番目の $q$ の積から $r_k$ を引く')
  assert.equal(plainSymbols('$q[k]$ は $q[k-1]$ で決まる'), '$k$ 番目の $q$ は $k-1$ 番目の $q$ で決まる')
  assert.equal(plainSymbols('$q[t]$ は $q[t-1]$ で決まる'), '時刻 $t$ の $q$ は 時刻 $t-1$ の $q$ で決まる')
  assert.equal(plainSymbols('$a^\\topb$ を求める'), '$a^\\top b$ を求める')
  assert.equal(plainSymbols('$n$ 番目の $q[n]$'), '$n$ 番目の $q$')
  assert.equal(plainSymbols('雨のとき傘を持つ確率 $\\Pr(K|A)$ です'), '雨のとき傘を持つ確率です')
})

test('意味で読む文: 前置きの文だけで式の話がないものは使わない', () => {
  const item = { kind: 'formula' as const, text: '次に、平均を求めます。 $m = \\frac{a+b}{2}$' }
  assert.equal(droppedFormula(item, '次に、平均を求めます。'), true)
  assert.equal(droppedFormula(item, '次に、平均を求めます。$a$ と $b$ を足して半分にします。'), false)
  assert.equal(droppedFormula({ kind: 'formula', text: '$P(\\text{雨}) = \\frac{N(\\text{雨})}{N}$' }, '雨の日の数を、全部の日の数で割ります。'), false)
  assert.equal(droppedFormula({ kind: 'text', text: '雨 → 中止' }, '雨の場合は中止'), false)
})

test('題: 番号の代わりに題の文字を答えていたら、その字の行を題とする', () => {
  const lines = [line('練習3-4', 0.3, 0.05), line('• 数を足す', 0.05, 0.2), line('表示する', 0.05, 0.3), line('終わり', 0.05, 0.4)]
  assert.deepEqual(titleLines('練習3-4', lines), [0])
})

test('書き起こし: 入れないものだと気づいたときの独り言は使わない', () => {
  assert.equal(withoutRemarks('横軸の字は図の中の字なので除く'), '')
  assert.equal(withoutRemarks('雨の日を除く平均'), '雨の日を除く平均')
  assert.equal(withoutRemarks('$k_0$\n$k_1$\n$u$'), '')
  assert.equal(withoutRemarks('$k = 1$\n$u = 2$\n$v = 3$'), '$k = 1$\n$u = 2$\n$v = 3$')
  assert.equal(plainSymbols('傘を持った回数 $N(K)$ で割る'), '傘を持った回数で割る')
})

test('確率の記号は、「B のときの A の確率」と言葉にする', () => {
  assert.equal(plainProbability('$\\Pr(\\text{雨}|\\text{曇})$ と $P(k) = 0.3$ を掛ける'), '曇 のときの 雨 の確率 と $k$ の確率は 0.3  を掛ける')
  assert.equal(plainProbability('矢印の P(a|b) は $\\Pr(k|u \\to v)$'), '矢印の $b$ のときの $a$ の確率 は $u$ から $v$ と進むときの $k$ の確率')
  assert.equal(plainProbability('$\\Pr(k|a, b)$'), '$\\Pr(k|a, b)$')
  assert.equal(plainSymbols('雨のとき傘を持つ確率 $\\Pr(K|A)$ です'), '雨のとき傘を持つ確率です')
})

test('意味で読む文: 転置の印を付けて横に書いた縦のベクトルを、「転置したもの」と言わない', () => {
  assert.equal(uprightVector('$k = (k_1, k_2)^\\top$', '$k$ は、$k_1$ と $k_2$ を縦に並べたベクトルを転置したものです。'), '$k$ は、$k_1$ と $k_2$ を縦に並べたベクトルです。')
  assert.equal(uprightVector('$k^\\top u$', '$k$ の転置と $u$ の積です。'), '$k$ の転置と $u$ の積です。')
})

/** 時刻の目盛りが上に並ぶ表。at は左の位置、幅は字の数に合わせる */
const cell = (text: string, left: number, top: number) => line(text, left, top, text.length * 0.012)
const schedule = [
  cell('当番/時 0 1 2 3 4 5 6', 0.05, 0.1), cell('合計', 0.8, 0.1),
  cell('赤組 (持ち時間:4)', 0.05, 0.2), cell('●休み2', 0.3, 0.2), cell('掃除4', 0.5, 0.2), cell('2 + 4 = 6', 0.8, 0.2),
  cell('白組 (持ち時間:2)', 0.05, 0.3), cell('●掃除2', 0.3, 0.3), cell('0 + 2 = 2', 0.8, 0.3),
  cell('青組 (持ち時間:3)', 0.05, 0.4), cell('●', 0.3, 0.4), cell('7', 0.5, 0.4), cell('9', 0.8, 0.4),
  cell('●:開始', 0.3, 0.5),
]

test('時刻をマスで表した表: 目盛りが上に並ぶ表だけを見分ける。グラフの目盛りや配列の番号は違う', () => {
  assert.ok(timeTable(schedule))
  assert.equal(timeTable([cell('気温', 0.05, 0.1), cell('朝の平均', 0.3, 0.3), cell('0 1 2 3 4 5 6', 0.1, 0.8)]), null)
  assert.equal(timeTable([cell('k[0] k[1] k[2] k[3] k[4] k[5]', 0.1, 0.1), cell('a b c', 0.1, 0.2), cell('d e f', 0.1, 0.3)]), null)
})

test('時刻をマスで表した表: 図の中の字だけから説明を作り、何の数字か分からない数字は言わない', () => {
  assert.deepEqual(timeTableSteps(timeTable(schedule)!)?.map((s) => s.text), [
    '青組は持ち時間3です。',
    '赤組は持ち時間4で、左から順に、休み2、掃除4です。',
    '白組は持ち時間2で、左から順に、掃除2です。',
    '右端の合計は、赤組が6、白組が2、青組が9です。',
  ])
})

test('/api/explain: 時刻をマスで表した表は、くわしい説明を AI に頼まない', async (t) => {
  t.mock.method(Anthropic.Messages.prototype, 'create', async () => ({
    stop_reason: 'end_turn',
    content: [{ type: 'text', text: JSON.stringify({ kind: 'table', summary: '当番の表です。', box: [] }) }],
  }))
  const asked = t.mock.method(Anthropic.Messages.prototype, 'stream', () => assert.fail('頼んではいけない'))
  const target = { type: 'rect', left: 0, top: 0, right: 1, bottom: 1 }
  const r = await app.request('/api/explain', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...img, target, words: schedule }) })
  const sent = (await r.text()).trim().split('\n').map((l) => JSON.parse(l) as { type: string; steps?: unknown[] })
  assert.deepEqual(sent.map((m) => m.type), ['summary', 'step', 'step', 'step', 'step', 'done'])
  assert.equal(sent.at(-1)?.steps?.length, 4)
  assert.equal(asked.mock.callCount(), 0)
})

test('図のくわしい説明: 数え間違えやすい部品の数は言わず、値の数字は残す', () => {
  assert.equal(withoutCounts('4つの丸と3本の矢印からなる図です'), '丸と矢印からなる図です')
  assert.equal(withoutCounts('2本の下向きの矢印です'), '下向きの矢印です')
  assert.equal(withoutCounts('下向きの矢印2本です'), '下向きの矢印です')
  assert.equal(withoutCounts('2つの組の点数は4です'), '2つの組の点数は4です')
})

test('図のくわしい説明: 字にない「両向きの矢印」と、時刻の表でマスから読んだ時刻は使わない', () => {
  const size = { width: 100, height: 100 }
  const both = [{ text: '倉庫と店の間には、両向きの矢印があります。' }]
  assert.deepEqual(toSteps(both, size), [])
  assert.equal(toSteps(both, size, '両向きの矢印は、行き来を表す').length, 1)
  const times = [{ text: '赤組は2から5まで掃除をします。' }, { text: '赤組は休み2のあと、掃除4です。' }]
  assert.deepEqual(toSteps(times, size, '', true).map((s) => s.text), ['赤組は休み2のあと、掃除4です。'])
  assert.equal(toSteps(times, size).length, 2)
  // 図の中にある赤い四角の話は、そのまま使う
  assert.equal(toSteps([{ text: '赤い四角は、大きい箱です。' }], size)[0].text, '赤い四角は、大きい箱です。')
})

test('時刻をマスで表した表: 下に続きがあれば、目盛りの行で分け、行の名前は上の表のものを使う', () => {
  const two = [
    ...[cell('組/時刻 0 1 2 3 4 5', 0.05, 0.1), cell('赤組 (持ち時間:6)', 0.05, 0.2), cell('掃除3', 0.3, 0.2), cell('白組 (持ち時間:2)', 0.05, 0.3), cell('休み3', 0.3, 0.3)],
    ...[cell('6 7 8 9 10 11', 0.3, 0.5), cell('合計', 0.8, 0.5), cell('掃除3', 0.3, 0.6), cell('休3 + 掃6 = 9', 0.8, 0.6), cell('掃除2', 0.3, 0.7), cell('休3 + 掃2 = 5', 0.8, 0.7)],
  ]
  assert.deepEqual(timeTableSteps(timeTable(two)!)?.map((s) => s.text), [
    '赤組は持ち時間6で、左から順に、掃除3です。',
    '白組は持ち時間2で、左から順に、休み3です。',
    '表の続きです。赤組は左から順に、掃除3です。',
    '白組は左から順に、掃除2です。',
    '右端の合計は、赤組が9、白組が5です。',
  ])
})
