import { useEffect, useRef, useState } from 'react'
import { firstChunkOf } from '../lib/speech'
import { toSpeakable } from '../lib/speechText'
// ボタンと選択欄はアプリと同じ見た目にする
import '../App.css'
import './compare.css'

/**
 * 声の聞き比べ。同じ文を VOICEVOX・Google・Azure で合成し、
 * 「声が出るまで」の時間と読み間違いを並べて比べる。
 */

type Engine = 'voicevox' | 'google' | 'azure'
type Voice = { id: string; label: string }
type EngineInfo = { engine: Engine; ready: boolean; message?: string; voices: Voice[] }

const ENGINE_NAMES: Record<Engine, string> = { voicevox: 'VOICEVOX', google: 'Google', azure: 'Azure' }
const ENGINES: Engine[] = ['voicevox', 'google', 'azure']

/** 情報の講義によく出てくる、読み間違えやすい言葉を入れて作った例文（実際の資料の文は写さない） */
const DEFAULT_SENTENCES = [
  'OSは、CPUを遊ばせないように、動かすプロセスを次々に入れ替える。',
  'プロセスが入出力（I/O）の完了を待つ間、CPUは使われない。',
  '並行処理と並列処理は異なる。',
  '実行状態のプロセスは、タイムスライスを使い切ると横取り（プリエンプション）されて実行可能状態に戻る。',
  'do-while文では、countが10以下の間、printf関数で値を出力してcount++を繰り返す。',
  'malloc関数で確保したメモリは、使い終わったらfree関数で解放する。',
  '3人の待ち時間の平均は (4 + 9 + 2) / 3 = 5 分です。',
  'PCBには、プロセスID、レジスタの値、スタックポインタなどが保存される。',
  '2つのプロセスが同時に際どい領域に入ると、不整合が発生する恐れがある。',
  'SJFでは処理時間の短いプロセスから順に実行し、SRTFでは残り時間が最も短いものを優先する。',
]

type Result = {
  url: string
  /** 最初のかたまりを合成して受け取るまで（アプリで声が出るまでの目安） */
  firstMs: number
  /** 文全体を合成して受け取るまで */
  totalMs: number
  /** 文全体を合成したとき、サービスから最初の1バイトが届くまで（Azure は少しずつ返すので、全体より短い） */
  serviceFirstByteMs: number
}

type CellState = { status: 'idle' | 'loading' | 'done' | 'error'; result?: Result; error?: string }

const key = (engine: Engine, voice: string, text: string) => `${engine}|${voice}|${text}`

async function synth(engine: Engine, voice: string, text: string): Promise<{ blob: Blob; ms: number; firstByte: number }> {
  const startedAt = performance.now()
  const res = await fetch('/api/compare/tts', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ engine, voice, text }),
  })
  if (!res.ok) {
    const data = (await res.json().catch(() => ({}))) as { error?: string }
    throw new Error(data.error ?? '合成できませんでした。')
  }
  const blob = await res.blob()
  return { blob, ms: performance.now() - startedAt, firstByte: Number(res.headers.get('X-First-Byte-Ms') ?? 0) }
}

function loadJson<T>(name: string, fallback: T): T {
  try {
    const v = localStorage.getItem(name)
    return v ? (JSON.parse(v) as T) : fallback
  } catch {
    return fallback
  }
}

const sec = (ms: number) => `${(ms / 1000).toFixed(2)}秒`

export default function Compare() {
  const [engines, setEngines] = useState<EngineInfo[]>([])
  const [voices, setVoices] = useState<Record<Engine, string>>(() =>
    loadJson('compare.voices', { voicevox: '2', google: '', azure: '' }),
  )
  const [sentences, setSentences] = useState<string[]>(() => loadJson('compare.sentences', DEFAULT_SENTENCES))
  const [draft, setDraft] = useState('')
  const [speakable, setSpeakable] = useState(true)
  const [cells, setCells] = useState<Record<string, CellState>>({})
  /** 読み間違いの印。key → true */
  const [misread, setMisread] = useState<Record<string, boolean>>(() => loadJson('compare.misread', {}))
  const [playing, setPlaying] = useState<string | null>(null)
  const [measuring, setMeasuring] = useState(false)
  const audioRef = useRef<HTMLAudioElement | null>(null)
  const cacheRef = useRef(new Map<string, Result>())

  useEffect(() => localStorage.setItem('compare.voices', JSON.stringify(voices)), [voices])
  useEffect(() => localStorage.setItem('compare.sentences', JSON.stringify(sentences)), [sentences])
  useEffect(() => localStorage.setItem('compare.misread', JSON.stringify(misread)), [misread])

  useEffect(() => {
    void fetch('/api/compare/voices')
      .then((r) => r.json() as Promise<{ engines: EngineInfo[] }>)
      .then(({ engines: list }) => {
        setEngines(list)
        // 声をまだ選んでいなければ、一覧の先頭（Google は新しい世代の声が先頭）にする
        setVoices((v) => {
          const next = { ...v }
          for (const e of list) {
            if (e.ready && !e.voices.some((x) => x.id === next[e.engine])) next[e.engine] = e.voices[0]?.id ?? ''
          }
          return next
        })
      })
  }, [])

  const info = (engine: Engine) => engines.find((e) => e.engine === engine)
  const ready = (engine: Engine) => Boolean(info(engine)?.ready && voices[engine])
  const textOf = (s: string) => (speakable ? toSpeakable(s) : s)

  /** 合成して時間を測る。同じ組み合わせは一度だけ */
  const measure = async (engine: Engine, sentence: string): Promise<Result | null> => {
    const voice = voices[engine]
    const text = textOf(sentence)
    const k = key(engine, voice, text)
    const cached = cacheRef.current.get(k)
    if (cached) return cached
    setCells((c) => ({ ...c, [k]: { status: 'loading' } }))
    try {
      // アプリと同じように、まず最初のかたまりだけを合成する時間を測り、それから文全体を合成する
      const first = await synth(engine, voice, firstChunkOf(text))
      const whole = await synth(engine, voice, text)
      const result: Result = {
        url: URL.createObjectURL(whole.blob),
        firstMs: first.ms,
        totalMs: whole.ms,
        serviceFirstByteMs: whole.firstByte,
      }
      cacheRef.current.set(k, result)
      setCells((c) => ({ ...c, [k]: { status: 'done', result } }))
      return result
    } catch (e) {
      setCells((c) => ({ ...c, [k]: { status: 'error', error: e instanceof Error ? e.message : String(e) } }))
      return null
    }
  }

  const play = async (engine: Engine, sentence: string) => {
    audioRef.current?.pause()
    const k = key(engine, voices[engine], textOf(sentence))
    setPlaying(k)
    const result = await measure(engine, sentence)
    if (!result) {
      setPlaying(null)
      return
    }
    const audio = new Audio(result.url)
    audioRef.current = audio
    audio.onended = () => setPlaying((p) => (p === k ? null : p))
    await audio.play().catch(() => setPlaying(null))
  }

  /** 1つの文を、使える声すべてで続けて読む */
  const playAll = async (sentence: string) => {
    for (const engine of ENGINES) {
      if (!ready(engine)) continue
      await play(engine, sentence)
      await new Promise<void>((resolve) => {
        const a = audioRef.current
        if (!a || a.ended) return resolve()
        a.addEventListener('ended', () => resolve(), { once: true })
        a.addEventListener('pause', () => resolve(), { once: true })
      })
    }
  }

  const measureAll = async () => {
    setMeasuring(true)
    for (const s of sentences) {
      for (const engine of ENGINES) if (ready(engine)) await measure(engine, s)
    }
    setMeasuring(false)
  }

  const stop = () => {
    audioRef.current?.pause()
    setPlaying(null)
  }

  // 声ごとの平均時間と読み間違いの数
  const summary = ENGINES.map((engine) => {
    const results = sentences
      .map((s) => cells[key(engine, voices[engine], textOf(s))]?.result)
      .filter((r): r is Result => r !== undefined)
    const avg = (f: (r: Result) => number) => (results.length ? results.reduce((n, r) => n + f(r), 0) / results.length : 0)
    const errors = sentences.filter((s) => misread[key(engine, voices[engine], textOf(s))]).length
    return { engine, count: results.length, first: avg((r) => r.firstMs), total: avg((r) => r.totalMs), errors }
  })

  return (
    <div className="compare">
      <header className="compare-head">
        <h1>声の聞き比べ</h1>
        <p>
          同じ文を3つの声で読み比べます。<strong>声が出るまで</strong>は、アプリと同じように最初のかたまり（読点や助詞までの短い部分）だけを合成して受け取るまでの時間です。
          読み間違いがあったら、その声の「読み間違い」に印を付けてください。
        </p>
        <label className="check">
          <input type="checkbox" checked={speakable} onChange={(e) => setSpeakable(e.target.checked)} />
          記号を読み方に直してから読ませる（アプリと同じ。「=」→「イコール」など）
        </label>
      </header>

      <section className="engines">
        {ENGINES.map((engine) => {
          const e = info(engine)
          const s = summary.find((x) => x.engine === engine)!
          return (
            <div key={engine} className={`engine ${e?.ready ? '' : 'off'}`}>
              <h2>{ENGINE_NAMES[engine]}</h2>
              {!e && <p className="muted">確認中…</p>}
              {e && !e.ready && <p className="warn">{e.message ?? '使えません。'}</p>}
              {e?.ready && (
                <select
                  className="select"
                  aria-label={`${ENGINE_NAMES[engine]} の声`}
                  value={voices[engine]}
                  onChange={(ev) => setVoices((v) => ({ ...v, [engine]: ev.target.value }))}
                >
                  {e.voices.map((v) => (
                    <option key={v.id} value={v.id}>
                      {v.label}
                    </option>
                  ))}
                </select>
              )}
              {s.count > 0 && (
                <p className="stats">
                  声まで 平均 {sec(s.first)}／全体 平均 {sec(s.total)}
                  <br />
                  読み間違い {s.errors} / {sentences.length}文
                </p>
              )}
            </div>
          )
        })}
      </section>

      <div className="actions">
        <button type="button" className="btn primary" onClick={() => void measureAll()} disabled={measuring}>
          {measuring ? '測っています…' : 'すべての文の時間を測る'}
        </button>
        <button type="button" className="btn stop" onClick={stop} disabled={!playing}>
          ■ 止める
        </button>
      </div>

      <ol className="sentences">
        {sentences.map((s, i) => (
          <li key={`${i}-${s}`} className="sentence">
            <div className="sentence-head">
              <p className="sentence-text">{s}</p>
              <div className="sentence-tools">
                <button type="button" className="btn" onClick={() => void playAll(s)}>
                  ▶ 続けて聞く
                </button>
                <button
                  type="button"
                  className="btn"
                  aria-label="この文を消す"
                  onClick={() => setSentences((list) => list.filter((_, j) => j !== i))}
                >
                  ✕
                </button>
              </div>
            </div>
            {speakable && textOf(s) !== s && <p className="speakable">読ませる文：{textOf(s)}</p>}
            <div className="cells">
              {ENGINES.map((engine) => {
                const k = key(engine, voices[engine], textOf(s))
                const cell = cells[k]
                const r = cell?.result
                return (
                  <div key={engine} className={`cell ${playing === k ? 'playing' : ''}`}>
                    <button
                      type="button"
                      className="btn"
                      disabled={!ready(engine) || cell?.status === 'loading'}
                      onClick={() => void play(engine, s)}
                    >
                      ▶ {ENGINE_NAMES[engine]}
                    </button>
                    <div className="timing">
                      {cell?.status === 'loading' && '合成中…'}
                      {cell?.status === 'error' && <span className="warn">{cell.error}</span>}
                      {r && (
                        <>
                          声まで <strong>{sec(r.firstMs)}</strong>
                          <br />
                          全体 {sec(r.totalMs)}
                          {engine === 'azure' && r.serviceFirstByteMs > 0 && (
                            <>
                              <br />
                              <span className="muted">少しずつ再生なら {sec(r.serviceFirstByteMs)}</span>
                            </>
                          )}
                        </>
                      )}
                    </div>
                    <label className="check small">
                      <input
                        type="checkbox"
                        checked={Boolean(misread[k])}
                        disabled={!ready(engine)}
                        onChange={(ev) => setMisread((m) => ({ ...m, [k]: ev.target.checked }))}
                      />
                      読み間違い
                    </label>
                  </div>
                )
              })}
            </div>
          </li>
        ))}
      </ol>

      <form
        className="add"
        onSubmit={(e) => {
          e.preventDefault()
          const lines = draft
            .split('\n')
            .map((l) => l.trim())
            .filter(Boolean)
          if (lines.length) setSentences((list) => [...list, ...lines])
          setDraft('')
        }}
      >
        <label htmlFor="draft">文を足す（講義資料からコピーして貼り付けられます。1行に1文）</label>
        <textarea id="draft" rows={3} value={draft} onChange={(e) => setDraft(e.target.value)} />
        <div className="actions">
          <button type="submit" className="btn primary" disabled={!draft.trim()}>
            足す
          </button>
          <button type="button" className="btn" onClick={() => setSentences(DEFAULT_SENTENCES)}>
            例文に戻す
          </button>
        </div>
      </form>
    </div>
  )
}
