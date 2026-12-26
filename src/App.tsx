import { useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type MouseEvent, type PointerEvent } from 'react'
import {
  askAbout,
  explainAt,
  readAt,
  type AnswerPlace,
  type AskTurn,
  type ExplainContext,
  type ExplainStep,
  type ExplainSummary,
  type ExplainTarget,
  type Explanation,
  type MathItem,
} from './lib/api'
import { pageHasMath, pageMath, pageMathIfReady, readRegion } from './lib/pageMath'
import { showMarked } from './lib/mathText'
import { gistFor, isSaid, pageGists } from './lib/gists'
import { lectureNow, prepareLecture } from './lib/lectures'
import { startRecording, toWav16k, transcribe, type Recording } from './lib/voiceInput'
import { LOGIN_OK_EVENT, LOGIN_REQUIRED_EVENT, messageOf } from './lib/apiFetch'
import { captureAround, capturePage, captureRegion } from './lib/capture'
import {
  fileIdOf,
  loadFile as loadSavedFile,
  recentFiles,
  rememberExplanation,
  rememberFile,
  rememberPage,
  savedExplanations,
  type RecentFile,
  type SavedExplanation,
} from './lib/library'
import { getPage, isCancelled, openPdf, pageAspect, paintPage, releaseCanvas, type PDFDocumentProxy, type PDFPageProxy } from './lib/pdf'
import {
  ENGINE_NAMES,
  fetchAzureVoices,
  fetchVoicevoxStyles,
  prefetchSpeech,
  speak,
  speakStream,
  speechSupported,
  stopSpeech,
  unlockSpeech,
  type AzureVoice,
  type LocalEngine,
  type VoiceEngine,
  type VoicevoxStyle,
} from './lib/speech'
import { LiveSteps } from './lib/liveSteps'
import { displayText, hitSegments, joinSegments, type Segment } from './lib/segments'
import { useHoldRepeat } from './lib/useHoldRepeat'
import { needsAiReading } from './lib/speechText'
import { anchorOf, bounds, locate, pageContent, partsOf, startsWithTitle, textOf, trimToOutsideFigures, withOverview, withRows, type ReadingItem } from './lib/readingOrder'
import { TABLE_WAIT_MS, tableRows, tableRowsIfReady } from './lib/tableRows'
import { pageFigures, pageFiguresForStep, pageFiguresIfKnown, pageFiguresIfReady } from './lib/pageFigures'
import { findTextAt, pageHasText, pageLines, prefetchText, type Box, type TextHit } from './lib/textLayer'
import './App.css'

type Status =
  | { kind: 'idle' }
  | { kind: 'reading' }
  | { kind: 'speaking' }

type Source = 'pdf' | 'ai' | 'figure' | 'overview' | 'answer' | 'table' | 'lecture'

/** 説明した図。同じ図をもう一度押すか「くわしく」で steps（くわしい説明）を読む */
type Figure = {
  pageNumber: number
  box: Box | null
  summary: string
  steps: ExplainStep[]
  showing: 'summary' | 'detail'
  /** くわしい説明を、まだ書いている途中（steps は届いた分だけ） */
  partial?: boolean
}

/** 説明している途中の図。ひとことは届いたが、くわしい説明はまだ書き終わっていない */
type Explaining = {
  pageNumber: number
  box: Box | null
  controller: AbortController
  /** くわしい説明を、届いた文から読む */
  waitForDetail: () => void
}

/** 記号を含むまとまりは、AI の書き起こしが届くまでこれだけ待つ（届かなければ決まった置き換えで読む） */
const MATH_WAIT_MS = 3000
/** 端末に覚えてある書き起こしを取り出すのを、これだけ待つ */
const SAVED_WAIT_MS = 60
/** ページを開いてこれだけたったら、式の書き起こしを頼んでおく（押したときに待たせない。めくって通り過ぎるページでは頼まない） */
const MATH_PREFETCH_MS = 600
/** ▼▲ を押したとき、式の書き起こしをこれ以上は待たない */
const STEP_MATH_WAIT_MS = 8000
/** 式を意味で読む文ができるのを待つ時間。間に合わなければ、記号どおりに読む */
const GIST_WAIT_MS = 6000
/** ページを通して読むとき、話の最初の文が届くのをこれ以上は待たない（届かなければ、書いてある順に読む） */
const LECTURE_WAIT_MS = 15_000
/** ▼ を押してこの時間たっても話が届かなければ、待つ間にページ番号と題を読む */
const LEAD_AFTER_MS = 100
/** 題が分かるのを待つ時間。間に合わなければ番号だけを読む */
const LEAD_TITLE_WAIT_MS = 300
/** これより長い題は、待つ間には読まない（文字数） */
const LEAD_TITLE_MAX = 60
/** 話している間に、何ページ先の話まで作っておくか */
const LECTURES_AHEAD = 2
/** 題のないページで、読み始める前に、読む順が分かるのを待つ時間 */
const START_WAIT_MS = 2500

/** これより動かしたらクリックではなく範囲選択とみなす（CSS ピクセル） */
const DRAG_THRESHOLD = 10
/** 指は押すだけでもすべるので、囲み始めたとみなすまでを長くする（iPad で約 5mm） */
const TOUCH_DRAG_THRESHOLD = 26
const dragThreshold = (pointerType: string) => (pointerType === 'mouse' ? DRAG_THRESHOLD : TOUCH_DRAG_THRESHOLD)

function inside(b: Box, x: number, y: number) {
  return x >= b.left && x <= b.right && y >= b.top && y <= b.bottom
}

/**
 * 式のどれかの行のすぐ近くか（分数の線や行列のかっこの所）。式の範囲は、離れた行が混ざると図の上まで広がることがあるので、
 * 範囲の中というだけでは、その式を押したとはみなさない
 */
function nearLine(hit: TextHit, x: number, y: number) {
  return hit.boxes.some((b) => {
    const height = b.bottom - b.top
    return y > b.top - height * 1.5 && y < b.bottom + height * 1.5 && x > b.left - 0.09 && x < b.right + 0.09
  })
}

const brokenMessage = (n: number) => `${n}ページ目は、壊れていて開けません。ほかのページへ進んでください。`

/** 読むもののないページで覚えておく場所 */
const NOWHERE: Box = { left: 0, top: 0, right: 0, bottom: 0 }

/** 先読みで頼んである図の説明。ひとことは、くわしい説明より先に届く */
type PendingExplanation = { summary: Promise<ExplainSummary>; full: Promise<Explanation>; live: LiveSteps }

/** 先読みした図の説明を探すための名前（PDF・ページ・範囲） */
function figureKey(docId: string | null, page: number, b: Box): string {
  return `${docId}:${page}:${[b.left, b.top, b.right, b.bottom].map((v) => v.toFixed(4)).join(',')}`
}

/** 講義が最後まで（count を渡せば、その数の文まで）書けるのを待つ */
const lectureWritten = (live: LiveSteps, count = Infinity) =>
  new Promise<void>((resolve) =>
    live.watch(() => {
      if (live.state === 'writing' && live.steps.length < count) return true
      resolve()
      return false
    }),
  )

/** 押した場所の話をしている、一番狭い範囲の文の番号。なければ、その場所より下の話をしている最初の文。それもなければ -1 */
function talkAt(steps: ExplainStep[], at: Box): number {
  const [x, y] = [(at.left + at.right) / 2, (at.top + at.bottom) / 2]
  const size = (b: Box) => (b.right - b.left) * (b.bottom - b.top)
  let best = -1
  steps.forEach((st, i) => {
    if (st.box && inside(st.box, x, y) && (best < 0 || size(st.box) < size(steps[best].box!))) best = i
  })
  return best >= 0 ? best : steps.findIndex((st) => st.box && st.box.top >= y)
}

/** 画面の座標が、ページの中のどこか（0〜1。ページの外なら縁） */
function pointIn(rect: DOMRect, x: number, y: number): { x: number; y: number } {
  const unit = (v: number) => Math.min(1, Math.max(0, v))
  return { x: unit((x - rect.left) / rect.width), y: unit((y - rect.top) / rect.height) }
}

/** 2点（ページに対する 0〜1 の割合）を対角とする範囲 */
function boxFrom(a: { x: number; y: number }, b: { x: number; y: number }): Box {
  return { left: Math.min(a.x, b.x), right: Math.max(a.x, b.x), top: Math.min(a.y, b.y), bottom: Math.max(a.y, b.y) }
}

/** 2つの範囲の重なり具合（0〜1） */
function overlapRatio(a: Box, b: Box): number {
  const w = Math.max(0, Math.min(a.right, b.right) - Math.max(a.left, b.left))
  const h = Math.max(0, Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top))
  const area = (x: Box) => (x.right - x.left) * (x.bottom - x.top)
  const inter = w * h
  return inter / (area(a) + area(b) - inter || 1)
}

/**
 * 端末に覚えてある図の説明から、今回押した場所（または囲んだ範囲）のものを探す。
 * 押したときは図全体の説明がほしいので、利用者が前に囲んだ範囲（図の一部かもしれない）の説明は使わない
 */
function findSaved(saved: SavedExplanation[], target: ExplainTarget): Explanation | undefined {
  const area = (b: Box) => (b.right - b.left) * (b.bottom - b.top)
  const hits = saved.filter((ex) =>
    ex.bbox && (target.type === 'point' ? !ex.picked && inside(ex.bbox, target.x, target.y) : overlapRatio(ex.bbox, target) >= 0.8),
  )
  // 図の中の小さい図を押したときは、小さい方を選ぶ
  return hits.sort((x, y) => area(x.bbox!) - area(y.bbox!))[0]
}

/**
 * 読んでいる場所へ寄る「カメラ」。ページの枠の大きさは変えず、中身だけを少し拡大して動かす。
 * 酔わないよう、拡大は控えめにし、近くの行へ移るだけなら動かさない
 */
type Camera = { scale: number; x: number; y: number }
const CAMERA_HOME: Camera = { scale: 1, x: 0, y: 0 }
/**
 * 寄るときの拡大の上限。大きく寄るほど見やすいが、酔いやすい人もいるので、つまみで変えられるようにする
 * （見え方・酔いやすさは人によって違う）。既定は控えめの 1.3 倍
 */
const CAMERA_MAX_DEFAULT = 1.3
const CAMERA_MAX_MIN = 1.1
const CAMERA_MAX_LIMIT = 3
/**
 * 寄ってもぼやけないよう細かく描くときの、canvas の画素数の上限。
 * iPad の Safari は 1 枚の canvas が約 1677 万画素を超えると描けないので、余裕を見て抑える（寄りすぎると少しぼやける）
 */
const MAX_CANVAS_PIXELS = 12_000_000
/** 読んでいる範囲が、枠のこの割合を占めるくらいまで寄る */
const CAMERA_FILL = 0.85
/** 範囲がこれより縁に寄って見えていたら、カメラを動かす（縁に近すぎると見落とすため） */
const CAMERA_MARGIN = 0.06
/**
 * 読む所は、枠の真ん中に来るように動かす。ただし真ん中からのずれが枠のこの割合より小さければ動かさない
 * （同じ行の中で少し移っただけで画面が揺れると疲れるため）
 */
const CAMERA_CENTER_SLACK = 0.1
/** 寄る・戻るのにかける時間（秒）。「寄る」「戻る」の調節つまみで変えられる */
const CAMERA_SEC_MIN = 0.2
const CAMERA_SEC_MAX = 2
const CAMERA_SEC_DEFAULT = 0.9

/**
 * 下の帯の高さ（px）。全画面で PDF を画面いっぱいに出したときに上下に余る分だけ、帯を高くしてボタンを大きくする
 * （横長のスライドを横向きの iPad に出すと余る）。余りがなければ最小のまま（PDF は小さくしない）
 */
const EDGE_BAR_MIN = 68
const EDGE_BAR_MAX = 112
/**
 * 下の帯の並べ方。ボタンが横に収まらなければ、順に次の並べ方にする。まずボタンの幅を詰め（文字は 22px のまま）、
 * それでも収まらない幅の画面（縦向きの iPad や、画面分割）では段を増やす
 */
const BAR_LAYOUTS = [
  { rows: 1, compact: false },
  { rows: 1, compact: true },
  { rows: 2, compact: false },
  { rows: 2, compact: true },
  { rows: 3, compact: true },
]
/** 長押しでページを送っている間の描く細かさ（CSS の 1px あたりの画素数）。どのスライドか見分けられる程度で、速く描ける */
const FLIP_RENDER_SCALE = 0.5

/** 範囲 b がよく見える位置。x, y はページの大きさに対する移動量で、ページの外が見えないように抑える */
function cameraFor(b: Box, max: number): Camera {
  const fit = Math.min(CAMERA_FILL / (b.right - b.left), CAMERA_FILL / (b.bottom - b.top))
  const scale = Math.min(max, Math.max(1, fit))
  const clamp = (v: number) => Math.min(0, Math.max(1 - scale, v))
  return { scale, x: clamp(0.5 - (scale * (b.left + b.right)) / 2), y: clamp(0.5 - (scale * (b.top + b.bottom)) / 2) }
}

/**
 * 今のカメラ cam のままでよいか。範囲 b が縁から少し内側に見えていて、
 * 寄せたい位置 next（ふつうは真ん中。ページの端では外を見せない所まで）とのずれも小さく、寄り具合もほぼ同じなら動かさない
 */
function cameraKeeps(cam: Camera, next: Camera, b: Box): boolean {
  const at = (offset: number, scale: number, v: number) => offset + scale * v
  const cx = (b.left + b.right) / 2
  const cy = (b.top + b.bottom) / 2
  // もう寄せたい位置にいる（ページの端で、これ以上は寄せられないときも）
  if (Math.abs(cam.x - next.x) < 1e-3 && Math.abs(cam.y - next.y) < 1e-3 && Math.abs(cam.scale - next.scale) < 1e-3) {
    return true
  }
  return (
    at(cam.x, cam.scale, b.left) >= CAMERA_MARGIN &&
    at(cam.x, cam.scale, b.right) <= 1 - CAMERA_MARGIN &&
    at(cam.y, cam.scale, b.top) >= CAMERA_MARGIN &&
    at(cam.y, cam.scale, b.bottom) <= 1 - CAMERA_MARGIN &&
    Math.abs(at(cam.x, cam.scale, cx) - at(next.x, next.scale, cx)) < CAMERA_CENTER_SLACK &&
    Math.abs(at(cam.y, cam.scale, cy) - at(next.y, next.scale, cy)) < CAMERA_CENTER_SLACK &&
    Math.abs(cam.scale - next.scale) < 0.12
  )
}

/**
 * 自分でピンチやスクロールをしたあと、この時間（ミリ秒）指の動きやスクロールが止まっていたら、動かし終えたとみなす。
 * 動かしている間（惰性のスクロールも含む）はカメラや自動スクロールを止め、動かし終えたらすぐ読んでいる所へ戻る
 */
const HAND_SETTLE_MS = 350

const prefersReducedMotion = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches

/** 100% = ページ全体が画面に収まる大きさ */
/** 拡大率（ピンチで変える）。1 はページ全体が画面にちょうど収まる大きさ。それより小さくしても使い道がないので、縮めるのは 1 まで */
const ZOOM_MIN = 1
const ZOOM_MAX = 3
const clampZoom = (z: number) => Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, z))
/** ピンチで 100% の近くまで戻したら、ちょうど 100%（画面に収まる大きさ）にそろえる */
const ZOOM_SNAP = 0.08

/** ピンチ（2本指・トラックパッド・Ctrl+ホイール）の途中の様子 */
type Pinch = {
  source: 'touch' | 'gesture' | 'wheel'
  /** 今の指の位置（画面の座標） */
  x: number
  y: number
  /** つまみ始めた位置の、ページの中での位置（0〜1） */
  fx: number
  fy: number
  zoom0: number
  /** つまみ始めからの拡大の倍率 */
  scale: number
  /**
   * つまみ始めたときに見えていたページの位置と大きさ。カメラで寄っていたときは、寄って大きく見えていた大きさ
   * （枠からはみ出た分も含む）
   */
  page: { left: number; top: number; width: number; height: number }
  /** つまみ始めたときのページの枠（.page）の位置と大きさ。ピンチ中はこの枠を CSS で動かして見せる */
  base: { left: number; top: number; width: number; height: number }
  /** つまみ始めたときに見えていた拡大率（ピンチの拡大率 × カメラの寄り） */
  shown0: number
  /** ページを置ける範囲（PDF の表示領域の、余白を除いた内側） */
  area: { left: number; top: number; right: number; bottom: number }
}

/**
 * 倍率 s のとき、ページの左上をどこに置くか（画面の座標）。
 * つまんだ点が指の下に来る位置を基本に、指を離したあと実際に置ける位置の範囲に収める。
 * 画面より小さいときは真ん中、大きいときは画面の端から内側へ空きができない範囲にする
 * （2本指で動かしても、ページが画面の外へ出ていかないように）。
 */
function pinchTarget(p: Pinch, s: number): { left: number; top: number; width: number; height: number } {
  const width = p.page.width * s
  const height = p.page.height * s
  const place = (want: number, size: number, start: number, end: number) =>
    size <= end - start ? start + (end - start - size) / 2 : Math.min(start, Math.max(end - size, want))
  return {
    left: place(p.x - p.fx * width, width, p.area.left, p.area.right),
    top: place(p.y - p.fy * height, height, p.area.top, p.area.bottom),
    width,
    height,
  }
}
const RATE_MIN = 0.6
const RATE_MAX = 2
/** VOICEVOX・AivisSpeech は手元の PC で動かすものなので、開発中（npm run dev）だけ選べるようにする */
const LOCAL_ENGINES_AVAILABLE = import.meta.env.DEV

const isLocalEngine = (engine: VoiceEngine): engine is LocalEngine => engine === 'voicevox' || engine === 'aivis'

function loadNumber(key: string, fallback: number) {
  const v = Number(localStorage.getItem(key))
  return Number.isFinite(v) && v > 0 ? v : fallback
}

export default function App() {
  const [doc, setDoc] = useState<PDFDocumentProxy | null>(null)
  const [fileName, setFileName] = useState('')
  const [pageNumber, setPageNumber] = useState(1)
  const [page, setPage] = useState<PDFPageProxy | null>(null)
  /** 壊れていて開けなかったページの番号 */
  const [brokenPage, setBrokenPage] = useState<number | null>(null)
  /** 最後に開けたページの縦横比（高さ / 幅）。開けないページでも、画面の並びが変わらないようにする */
  const [shownAspect, setShownAspect] = useState<number | null>(null)
  const [zoom, setZoom] = useState(1)
  const [rate, setRate] = useState(() => loadNumber('rate', 1))
  /** 読む所へ寄る（次の行へ動く）のにかける秒数と、引きに戻るのにかける秒数 */
  const [zoomInSec, setZoomInSec] = useState(() => loadNumber('zoomInSec', CAMERA_SEC_DEFAULT))
  const [zoomOutSec, setZoomOutSec] = useState(() => loadNumber('zoomOutSec', CAMERA_SEC_DEFAULT))
  /** 読む所へ寄るときの拡大の上限 */
  const [cameraMax, setCameraMax] = useState(() =>
    Math.min(CAMERA_MAX_LIMIT, Math.max(CAMERA_MAX_MIN, loadNumber('cameraMax', CAMERA_MAX_DEFAULT))),
  )
  /** ページを通して読む：1つ読み終えたら、止めるかページの終わりまで、同じページの次のまとまりを続けて読む */
  const [autoRead, setAutoRead] = useState(() => localStorage.getItem('autoRead') === 'on')
  /** 順に読むとき、ページのタイトルの次に、ページの要点をひとこと言う（AI が図の範囲と一緒に作る） */
  const [overview, setOverview] = useState(() => localStorage.getItem('overview') !== 'off')
  /** ページを通して読むとき、図は「ひとこと」のあと「くわしく」まで読んでから次へ進む */
  const [autoDetail, setAutoDetail] = useState(() => localStorage.getItem('autoDetail') === 'on')
  const [status, setStatus] = useState<Status>({ kind: 'idle' })
  /** 失敗のお知らせ。声でも伝える（report）。声が鳴っている間にも出るので、status とは別に持つ */
  const [problem, setProblem] = useState('')
  const [text, setText] = useState('')
  /** saved: 端末に覚えてあった図の説明を使った */
  const [result, setResult] = useState<{ source: Source; ms: number; saved?: boolean } | null>(null)
  /** クリックしてから声が出始めるまでの時間 */
  const [voiceMs, setVoiceMs] = useState<number | null>(null)
  const [engine, setEngine] = useState<VoiceEngine>(() => {
    const saved = localStorage.getItem('engine')
    if ((saved === 'voicevox' || saved === 'aivis') && LOCAL_ENGINES_AVAILABLE) return saved
    return saved === 'browser' ? saved : 'azure'
  })
  const [azureVoice, setAzureVoice] = useState(() => localStorage.getItem('azureVoice') ?? 'ja-JP-NanamiNeural')
  const [azureVoices, setAzureVoices] = useState<AzureVoice[]>([])
  // 話者（スタイル）の番号は VOICEVOX と AivisSpeech で別々に覚える（番号の振り方が違う）
  const [speaker, setSpeaker] = useState(() => loadNumber('speaker', 2))
  const [aivisSpeaker, setAivisSpeaker] = useState(() => loadNumber('aivisSpeaker', 0))
  const [fetchedStyles, setFetchedStyles] = useState<{ engine: LocalEngine; list: VoicevoxStyle[] } | null>(null)
  /** 選んでいるエンジンの話者一覧（エンジンを切り替えた直後は、新しい一覧が届くまで空） */
  const styles = fetchedStyles && fetchedStyles.engine === engine ? fetchedStyles.list : []
  const currentSpeaker = engine === 'aivis' ? aivisSpeaker : speaker
  const setCurrentSpeaker = engine === 'aivis' ? setAivisSpeaker : setSpeaker
  const [voiceNotice, setVoiceNotice] = useState('')
  const [highlights, setHighlights] = useState<Box[]>([])
  /** 今まさに読んでいる行や図の部品。highlights の中でここだけ強く光らせる */
  const [focus, setFocus] = useState<Box | null>(null)
  const [marker, setMarker] = useState<{ x: number; y: number } | null>(null)
  const [figure, setFigure] = useState<Figure | null>(null)
  /** ドラッグで選んでいる範囲 */
  const [selection, setSelection] = useState<Box | null>(null)
  const [dragging, setDragging] = useState(false)
  const [viewerSize, setViewerSize] = useState({ width: 0, height: 0 })
  const [windowSize, setWindowSize] = useState({ width: window.innerWidth, height: window.innerHeight })
  /** 上の操作バーと下の読み取り欄を隠して、PDF を広く見せる */
  const [chromeHidden, setChromeHidden] = useState(false)
  /** 下の帯の並べ方（BAR_LAYOUTS の何番目か） */
  const [barLayout, setBarLayout] = useState(0)
  const { rows: barRows, compact: barCompact } = BAR_LAYOUTS[barLayout]
  const edgeBarRef = useRef<HTMLDivElement>(null)
  const menuButtonRef = useRef<HTMLButtonElement>(null)
  /** 読んでいる場所へ少し拡大して寄る。動きが苦手な設定（視差効果を減らす）の人は、既定で切る */
  const [autoZoom, setAutoZoom] = useState(() => {
    // 前に使ったあとで「視差効果を減らす」をオンにしていたら切る（そのあと自分でオンにすれば、オンのままにする）
    if (prefersReducedMotion() && localStorage.getItem('reducedMotion') !== 'on') return false
    return localStorage.getItem('autoZoom') !== 'off'
  })
  const [camera, setCamera] = useState<Camera>(CAMERA_HOME)
  /** 今のカメラの動きにかける秒数（寄るときと戻るときで違う） */
  const [cameraSec, setCameraSec] = useState(CAMERA_SEC_DEFAULT)
  /** 開いている PDF の ID（中身のハッシュ）。端末に覚えるときに使う */
  const [docId, setDocId] = useState<string | null>(null)
  const [recent, setRecent] = useState<RecentFile[]>([])
  /** 公開版で Cloudflare Access のログインが切れた */
  const [loginExpired, setLoginExpired] = useState(false)
  const cameraRef = useRef<Camera>(CAMERA_HOME)

  const viewerRef = useRef<HTMLDivElement>(null)
  const pageRef = useRef<HTMLDivElement>(null)
  const zoomRef = useRef(zoom)
  const pinchRef = useRef<Pinch | null>(null)
  /**
   * 最後に自分でピンチやスクロールをして見え方を変えた時刻。動かしている間は、カメラで寄り直したり、
   * 読んでいる所へスクロールしたりしない（指の動きとぶつからないように）
   */
  const handAtRef = useRef(-Infinity)
  /** 自分で動かし終えるたびに増える。増えたら、読んでいる所へ戻る */
  const [handEnd, setHandEnd] = useState(0)
  const handEndSeenRef = useRef(0)
  /** この時刻までのスクロールは、アプリが動かしたもの（自分で動かした扱いにしない） */
  const autoScrollUntilRef = useRef(0)
  /** 拡大しているときに、読んでいる所までスクロールしていく動きを止める関数 */
  const followStopRef = useRef<(() => void) | null>(null)
  /** 画面に触れている指の本数（指で動かしている間は、読んでいる所へのスクロールを始めない） */
  const touchCountRef = useRef(0)
  /** 「寄る」の秒数（読んでいる所へスクロールしていく速さにも使う） */
  const zoomInSecRef = useRef(CAMERA_SEC_DEFAULT)
  /** ピンチを終えて拡大率を変えたあと、つまんだ場所が指の下に来るようにスクロールする */
  const pendingScrollRef = useRef<{ left: number; top: number } | null>(null)
  /**
   * 拡大しているとき、画面の真ん中に見えている、ページの中の位置（0〜1）。メニューの出し入れや画面の回転で
   * 表示領域の大きさが変わっても、同じ所を見せ続けるために覚える。size は測ったときの表示領域の大きさ。
   * atLeft・atTop: 端から見ていた（真ん中ではなく、端を見せ続ける）
   */
  const centerRef = useRef<{ x: number; y: number; atLeft: boolean; atTop: boolean; size: string } | null>(null)
  /** 別の PDF を開いた。最初のページが出たら、拡大したままでも左上から見せる */
  const fromTopRef = useRef(false)
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const abortRef = useRef<AbortController | null>(null)
  const readerTextRef = useRef<HTMLParagraphElement>(null)
  /** x0, y0 は触れた画面の座標、start はその場所のページの中での位置（囲んでいる間に画面が寄ったり戻ったりしても、ずれないように） */
  const dragRef = useRef<{ id: number; x0: number; y0: number; start: { x: number; y: number }; active: boolean } | null>(null)
  /** ドラッグを終えた直後の click は、クリックとして扱わない */
  const suppressClickRef = useRef(false)
  /** ↓↑キーで順に読むときの、今読んでいる場所（ページと、そのページの「読むもの」の何番目か） */
  /**
   * box は読んだまとまりの1行目の範囲（anchorOf）か、押した場所（大きさ 0 の範囲）か、囲んだ範囲。
   * 図が分かって並びが組み直されても位置で探せるよう、番号ではなく範囲で覚える
   */
  const cursorRef = useRef<{ pageNumber: number; box: Box; line?: string } | null>(null)
  /**
   * ページの始めから順に読んでいるとき、もう読んだもの（partsOf の名前）。最初のまとまりは、AI の答えた順番が届く前に読み始めるので、
   * 順番が届いて並びが変わっても、飛ばしたり、もう一度読んだり、同じ所をくり返したりしないように覚えておく。
   * overviewAfter: 題のないページで、最初のまとまりのあとに要点を言うことにしたときの、そのまとまりの範囲
   */
  const readRef = useRef<{ pageNumber: number; parts: Set<string>; steps: number; overviewAfter?: Box } | null>(null)
  /**
   * ページを通して読むときに話している講義。index は今（最後に）話した文の番号。
   * paused: その文の途中で止めた（次の ▼ で、同じ文から話し直す）。begun: 話し始めた（先に読む題の途中では false）
   */
  const lectureRef = useRef<{ pageNumber: number; live: LiveSteps; index: number; paused: boolean; begun: boolean } | null>(null)
  /** 講義を話している声の番号（speakGenRef と同じなら、今話している） */
  const lectureVoiceRef = useRef(-1)
  /** 講義を作れなかったページ。書いてある順に読む（ページを移ったら忘れて、作り直してみる） */
  const noLectureRef = useRef(new Set<number>())
  /** すぐ前に、意味で読んだ文か要点。次のまとまりが同じ中身なら、通して読むときは飛ばす */
  const saidRef = useRef('')
  /** ↓↑を続けて押したとき、前の押下の位置が決まってから次を決める */
  const navRef = useRef<Promise<void>>(Promise.resolve())
  /** 止める・押して読む・別の PDF を開くたびに増やす。それより前に押した ▼▲ を見分ける */
  const navGenRef = useRef(0)
  /** 読み上げを始めるたび・止めるたびに増やす。古い読み上げの「読み終わった」を見分ける */
  const speakGenRef = useRef(0)
  /** 声が鳴っている（または声を作っている）間は true */
  const voiceOnRef = useRef(false)
  /** 声が鳴っている間に起きた失敗。今の声が終わったら、声で伝える */
  const problemLaterRef = useRef('')
  const explainingRef = useRef<Explaining | null>(null)
  /** 最後に読み上げた、ページの中の文や図の説明（質問に「直前まで聞いていた文」として添える） */
  const heardTextRef = useRef('')
  /** 先読みで頼んである図の説明（キーは figureKey）。図に着いたとき、届いていればすぐ読み、途中なら届くのを待つ */
  const pendingExplanationsRef = useRef(new Map<string, PendingExplanation>())
  /** 先読みに失敗した図。▼ のたびに頼み直さず、その図に着いたときにだけ頼み直す */
  const failedExplanationsRef = useRef(new Set<string>())
  /** 声で質問：recording は録音中、thinking は聞き取り・答えを作っている間 */
  const [asking, setAsking] = useState<'idle' | 'recording' | 'thinking'>('idle')
  const recordingRef = useRef<{ rec: Recording; timer: number } | null>(null)
  /** 録音を頼むたび・やめるたびに増やす。マイクの準備ができたとき、もう要らなくなっていないかを見分ける */
  const micGenRef = useRef(0)
  /** 同じページで続けて聞いたときに渡す、これまでの質問と答え。ページが変わったら忘れる */
  const askHistoryRef = useRef<{ pageNumber: number; turns: AskTurn[] }>({ pageNumber: 0, turns: [] })
  const autoReadRef = useRef(autoRead)
  const autoDetailRef = useRef(autoDetail)
  const overviewRef = useRef(overview)
  useEffect(() => {
    autoReadRef.current = autoRead
    autoDetailRef.current = autoDetail
    overviewRef.current = overview
  }, [autoRead, autoDetail, overview])
  const pageNumberRef = useRef(pageNumber)
  useEffect(() => {
    pageNumberRef.current = pageNumber
  }, [pageNumber])

  useEffect(() => localStorage.setItem('rate', String(rate)), [rate])
  useEffect(() => {
    localStorage.setItem('zoomInSec', String(zoomInSec))
    zoomInSecRef.current = zoomInSec
  }, [zoomInSec])
  useEffect(() => localStorage.setItem('zoomOutSec', String(zoomOutSec)), [zoomOutSec])
  useEffect(() => localStorage.setItem('cameraMax', String(cameraMax)), [cameraMax])
  useEffect(() => localStorage.setItem('autoRead', autoRead ? 'on' : 'off'), [autoRead])
  useEffect(() => localStorage.setItem('autoDetail', autoDetail ? 'on' : 'off'), [autoDetail])
  useEffect(() => localStorage.setItem('overview', overview ? 'on' : 'off'), [overview])
  useEffect(() => localStorage.setItem('engine', engine), [engine])
  useEffect(() => localStorage.setItem('speaker', String(speaker)), [speaker])
  useEffect(() => localStorage.setItem('aivisSpeaker', String(aivisSpeaker)), [aivisSpeaker])
  useEffect(() => localStorage.setItem('azureVoice', azureVoice), [azureVoice])

  // Azure を選んだら声の一覧を取る
  useEffect(() => {
    if (engine !== 'azure') return
    let alive = true
    fetchAzureVoices()
      .then((list) => {
        if (!alive) return
        setAzureVoices(list)
        setVoiceNotice('')
      })
      .catch((e: unknown) => alive && setVoiceNotice(e instanceof Error ? e.message : String(e)))
    return () => {
      alive = false
    }
  }, [engine])

  // VOICEVOX・AivisSpeech を選んだら話者の一覧を取る。覚えていた話者が一覧になければ、先頭の話者にする
  useEffect(() => {
    if (!isLocalEngine(engine)) return
    let alive = true
    fetchVoicevoxStyles(engine)
      .then((list) => {
        if (!alive) return
        setFetchedStyles({ engine, list })
        const setter = engine === 'aivis' ? setAivisSpeaker : setSpeaker
        setter((id) => (list.length === 0 || list.some((st) => st.id === id) ? id : list[0].id))
        setVoiceNotice('')
      })
      .catch((e: unknown) => alive && setVoiceNotice(e instanceof Error ? e.message : String(e)))
    return () => {
      alive = false
    }
  }, [engine])

  useEffect(() => {
    const onResize = () => setWindowSize({ width: window.innerWidth, height: window.innerHeight })
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [])

  // 表示領域の大きさに合わせてページを描くため、大きさの変化を見張る。
  // 大きさはスクロールバーを含めて測る。スクロールバーの分を引くと、拡大してはみ出す → スクロールバーが出て
  // 領域が狭まる → ページを小さく描く → はみ出さなくなってスクロールバーが消える → … を繰り返し、表示が振動する
  useEffect(() => {
    const el = viewerRef.current
    if (!el) return
    const ro = new ResizeObserver(([entry]) => {
      const cs = getComputedStyle(el)
      const px = (v: string) => parseFloat(v) || 0
      const border = entry.borderBoxSize?.[0]
      const width = border
        ? border.inlineSize - px(cs.paddingLeft) - px(cs.paddingRight) - px(cs.borderLeftWidth) - px(cs.borderRightWidth)
        : entry.contentRect.width
      const height = border
        ? border.blockSize - px(cs.paddingTop) - px(cs.paddingBottom) - px(cs.borderTopWidth) - px(cs.borderBottomWidth)
        : entry.contentRect.height
      setViewerSize((s) => (s.width === width && s.height === height ? s : { width, height }))
    })
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  /**
   * まだ終わっていない ▼▲ を取りやめる。待っている順番も空にする
   * （AI の返事が来ないまま待っている ▼ があっても、次の ▼ がその後ろに並んで動かなくなることがないように）
   */
  const dropSteps = useCallback(() => {
    navGenRef.current++
    navRef.current = Promise.resolve()
  }, [])

  /** 録音（準備中のものも）をやめて、何も送らない */
  const cancelRecording = useCallback(() => {
    micGenRef.current++
    const r = recordingRef.current
    recordingRef.current = null
    if (!r) return
    clearTimeout(r.timer)
    r.rec.cancel()
    setAsking((a) => (a === 'recording' ? 'idle' : a))
    // 「質問をどうぞ」の案内を残さない
    setText('')
  }, [])

  /** 読み上げと AI の返事待ちを止める（▼▲ の順番と、画面に出している状態には触らない） */
  const silence = useCallback(() => {
    speakGenRef.current++
    voiceOnRef.current = false
    problemLaterRef.current = ''
    abortRef.current?.abort()
    stopSpeech()
    setFocus(null)
    setProblem('')
  }, [])

  const stop = useCallback(() => {
    if (lectureRef.current && voiceOnRef.current && lectureVoiceRef.current === speakGenRef.current) lectureRef.current.paused = true
    dropSteps()
    cancelRecording()
    silence()
    setStatus({ kind: 'idle' })
  }, [dropSteps, cancelRecording, silence])

  /** 失敗を、画面と声で伝える（中身は下の report。声の設定が決まってから入れる） */
  const reportRef = useRef<(message: string) => void>(() => undefined)

  const loadFile = useCallback(async (file: File) => {
    // 前の PDF の声や AI の返事が、新しい PDF の画面で続かないように止める（開けなかったときも、止めたままにする）
    stop()
    if (file.type !== 'application/pdf' && !file.name.toLowerCase().endsWith('.pdf')) {
      reportRef.current('PDFファイルを選んでください。')
      return
    }
    try {
      const [next, id] = await Promise.all([openPdf(file), file.arrayBuffer().then(fileIdOf)])
      // 前に開いたことがある PDF なら、最後に見ていたページから開く
      const lastPage = Math.min(next.numPages, Math.max(1, await rememberFile(id, file.name, file)))
      // 開くのを待つ間に、前の PDF で始めたものも止める。読む場所と質問のやり取りは PDF ごとのものなので忘れる
      stop()
      cursorRef.current = null
      lectureRef.current = null
      noLectureRef.current.clear()
      askHistoryRef.current = { pageNumber: 0, turns: [] }
      heardTextRef.current = ''
      centerRef.current = null
      fromTopRef.current = true
      setDoc((prev) => {
        void prev?.loadingTask.destroy()
        return next
      })
      setDocId(id)
      setFileName(file.name)
      setPageNumber(lastPage)
      void recentFiles().then(setRecent)
      setMarker(null)
      setHighlights([])
      setFigure(null)
      setSelection(null)
      setResult(null)
      setText(lastPage > 1 ? `前回の続きの ${lastPage} ページ目から開きました。` : '')
    } catch (e) {
      stop()
      reportRef.current(
        e instanceof Error && e.name === 'PasswordException'
          ? 'パスワードが付いた PDF なので開けません。パスワードを外したファイルを選んでください。'
          : 'PDFを開けませんでした。',
      )
    }
  }, [stop])

  // 最近開いた PDF の一覧（最初の画面に出す）
  useEffect(() => {
    void recentFiles().then(setRecent)
  }, [])

  // 最後に見ていたページを覚える（次に開いたとき、続きから読めるように）
  useEffect(() => {
    if (docId) void rememberPage(docId, pageNumber)
  }, [docId, pageNumber])

  // 公開版でログインが切れたら、ログインし直すよう大きく出す。そのあと通信ができたら、一時的な失敗だったので消す
  useEffect(() => {
    const onExpired = () => setLoginExpired(true)
    const onOk = () => setLoginExpired(false)
    window.addEventListener(LOGIN_REQUIRED_EVENT, onExpired)
    window.addEventListener(LOGIN_OK_EVENT, onOk)
    return () => {
      window.removeEventListener(LOGIN_REQUIRED_EVENT, onExpired)
      window.removeEventListener(LOGIN_OK_EVENT, onOk)
    }
  }, [])

  const openRecent = async (f: RecentFile) => {
    unlockSpeech()
    const file = await loadSavedFile(f.id)
    if (file) await loadFile(file)
    else reportRef.current('保存した PDF を開けませんでした。もう一度ファイルを選んでください。')
  }

  /**
   * ◀▶ の長押しでページを速く送っている間。ふつうに描くと、描き終わる前に次のページになって取り消され、絵が止まって見える。
   * そこで、粗く描き、描きかけは取り消さずに描き終えてから、その時点のページを描く
   */
  const [flipping, setFlipping] = useState(false)
  const flipPaintRef = useRef<{ task: ReturnType<typeof paintPage> | null; next: (() => void) | null }>({ task: null, next: null })

  // ページを取り出す。取り出し終わる前に別のページに移っても、それより後に頼んだページがまだ出ていなければ出す
  // （長押しで速く送っていると、毎回捨てていては一度も絵が変わらない）。後に頼んだページが出たら、前のものは捨てる
  const pageRequestRef = useRef({ asked: 0, shown: 0 })
  useEffect(() => {
    if (!doc) return
    const req = pageRequestRef.current
    const seq = ++req.asked
    let alive = true
    void getPage(doc, pageNumber).then((p) => {
      if (seq <= req.shown || (!alive && !flipping)) return
      req.shown = seq
      // 長押しでページを送っている間は、通り過ぎるページの文字を読み込まない（描くのが遅くなる）。止まったページで読み込む
      if (!flipping) prefetchText(p)
      setPage(p)
      setShownAspect(pageAspect(p))
      setBrokenPage(null)
    }, () => {
      // 長押しで通り過ぎるだけのページでは何も言わない。止まったら、もう一度ここへ来る
      if (!alive || flipping) return
      req.shown = seq
      // 前のページの絵と文字を残さない（見えている絵と、読む中身が食い違わないように）
      setPage(null)
      setBrokenPage(pageNumber)
      reportRef.current(brokenMessage(pageNumber))
    })
    return () => {
      alive = false
    }
  }, [doc, pageNumber, flipping])

  // 見ているページに式があれば、書き起こしを頼んでおく。すぐ次のページへ移ったら頼まない
  useEffect(() => {
    if (!page || flipping) return
    const timer = window.setTimeout(() => {
      void pageHasMath(page).then((has) => {
        if (has) void pageMath(page, docId, page.pageNumber)
      })
      // ページを通して読むなら、このページの話を作っておく（図の範囲は、押した所を読むときに使う）
      if (autoRead && doc) {
        void pageFigures(page, docId, page.pageNumber)
        prepareLecture(doc, docId, page.pageNumber)
      }
    }, MATH_PREFETCH_MS)
    return () => clearTimeout(timer)
  }, [page, doc, docId, flipping, autoRead])

  // ページを描く。100% のときはページ全体が表示領域にちょうど収まる大きさ。画素数は画面の解像度に合わせる
  const aspect = shownAspect ?? 1.414
  // 全画面のときの余りで帯の高さを決める。メニューを開いたときも同じ高さにして、ボタンの位置と大きさを変えない。
  // 段を増やしたときは、余りを段の数で分ける（1段ぶんの高さを返す）
  const spare = windowSize.height - windowSize.width * aspect
  const edgeBarHeight = shownAspect
    ? Math.round(Math.min(EDGE_BAR_MAX, Math.max(EDGE_BAR_MIN, spare / barRows)))
    : EDGE_BAR_MIN
  const fitWidth = Math.min(viewerSize.width, viewerSize.height / aspect)
  const cssWidth = Math.max(200, Math.floor(fitWidth * zoom))
  const cssHeight = Math.floor(cssWidth * aspect)
  const pageFits = cssWidth <= viewerSize.width + 1 && cssHeight <= viewerSize.height + 1
  const viewerWidth = viewerSize.width

  // 下の帯のボタンが今の並べ方で収まるかを、描いたあとに測る。収まらなければ、次の並べ方にする。
  // 並べ方が変わるとボタンの大きさも変わるので、「収まるようになったから前の並べ方に戻す」をすると、
  // 2つの並べ方を行き来し続ける（画面が固まって落ちる）。そこで戻すのは、画面の大きさやページなど、
  // ボタンの大きさが変わりうるときだけにし、そのときは最初の並べ方から測り直す
  const barKeyRef = useRef('')
  useLayoutEffect(() => {
    const bar = edgeBarRef.current
    if (!bar) return
    const key = `${windowSize.width}x${windowSize.height}|${aspect}|${pageNumber}|${doc?.numPages ?? 0}|${chromeHidden}`
    const changed = barKeyRef.current !== key
    barKeyRef.current = key
    const style = getComputedStyle(bar)
    const gap = parseFloat(style.columnGap) || 0
    const width = bar.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight)
    // ボタンの組（▲▼／くわしく・止める・質問／ページ送り）を左から詰めたとき、何段になるか
    let rows = 1
    let used = 0
    for (const group of bar.children) {
      const w = group.getBoundingClientRect().width
      if (used > 0 && used + gap + w > width) {
        rows++
        used = w
      } else used += (used > 0 ? gap : 0) + w
    }
    const fits = rows <= BAR_LAYOUTS[barLayout].rows || barLayout === BAR_LAYOUTS.length - 1
    const next = changed && barLayout !== 0 ? 0 : fits ? barLayout : barLayout + 1
    if (next !== barLayout) setBarLayout(next)
  }, [barLayout, windowSize, doc, page, pageNumber, aspect, chromeHidden])
  /** カメラで寄るときは、拡大してもぼやけないよう、そのぶん細かく描いておく */
  const cameraOn = autoZoom && pageFits
  const dpr = window.devicePixelRatio || 1
  const renderScale = cameraOn
    ? Math.max(1, Math.min(cameraMax, Math.sqrt(MAX_CANVAS_PIXELS / (cssWidth * dpr * cssHeight * dpr))))
    : 1
  useEffect(() => {
    const canvas = canvasRef.current
    if (!page && canvas) releaseCanvas(canvas)
    if (!page || !canvas || viewerWidth === 0) return
    const flip = flipPaintRef.current
    if (flipping) {
      const run = () => {
        const task = paintPage(page, canvas, cssWidth * FLIP_RENDER_SCALE)
        flip.task = task
        void task.promise
          .catch(() => undefined)
          .then(() => {
            if (flip.task !== task) return
            flip.task = null
            const next = flip.next
            flip.next = null
            next?.()
          })
      }
      if (flip.task) flip.next = run
      else run()
      return
    }
    // 長押しをやめたら、粗い絵の描きかけは捨てて、止まったページを細かく描く
    flip.next = null
    flip.task?.cancel()
    flip.task = null
    // 画面の解像度どおりに描くと、大きく拡大したときに canvas が上限（iPad の Safari は 1 枚およそ 1,670 万画素）を超えて
    // 描けなくなったり、表示が崩れたり、重くなったりする。上限より小さい画素数までにとどめる（そのぶん少し粗くなる）
    const pixelWidth = Math.min(cssWidth * dpr * renderScale, Math.sqrt(MAX_CANVAS_PIXELS / aspect))
    const task = paintPage(page, canvas, pixelWidth)
    task.promise.catch((e: unknown) => {
      if (!isCancelled(e)) reportRef.current('ページを表示できませんでした。')
    })
    return () => task.cancel()
  }, [page, cssWidth, viewerWidth, renderScale, dpr, aspect, flipping])

  /**
   * 読み終わったとき。声の途中で失敗が起きていたら、続けて声で伝える。
   * 止めたり、ほかの読み上げに切り替えたりしたあとに届いた「終わった」は無視する
   */
  const sayPartsRef = useRef<(segments: Segment[], startedAt?: number, then?: () => void) => void>(() => undefined)
  const voiceEnded = useCallback((gen: number, then?: () => void) => {
    if (gen !== speakGenRef.current) return
    voiceOnRef.current = false
    setFocus(null)
    const message = problemLaterRef.current
    if (message) {
      problemLaterRef.current = ''
      sayPartsRef.current([{ text: message, box: null }], undefined, then)
      return
    }
    // 続けて次を読むときは、then() が先に「読み取り中」にするので、引きに戻らずに次の場所を待つ
    then?.()
    // then() がもう次の声（先に届いていた、くわしい説明など）を始めていたら、「読み上げ中」のままにする（「止める」を押せるように）
    if (gen === speakGenRef.current) setStatus((s) => (s.kind === 'speaking' ? { kind: 'idle' } : s))
  }, [])

  /**
   * いくつかの部分に分けて読み上げ、読んでいる部分の範囲を光らせる。
   * 部分ごとに読み方に直してからつなぎ、つないだ文字列の何文字目からがどの部分かを覚えておく。
   * 読み上げ側が「今ここを読み始めた」と知らせてきたら、その位置を含む部分を光らせる
   */
  const sayParts = useCallback(
    (
      segments: Segment[],
      startedAt = performance.now(),
      /** 止められずに最後まで読み終えたときにすること（ページを通して読むときに、次のまとまりへ進む） */
      then?: () => void,
    ) => {
      const { parts, joined, starts } = joinSegments(segments)
      const gen = ++speakGenRef.current
      voiceOnRef.current = true
      setStatus({ kind: 'speaking' })
      setVoiceMs(null)
      setVoiceNotice('')
      // 読む場所はもう分かっているので、声が出る前から最初の部分を光らせて寄り始める
      // （声が届くまでの待ち時間に寄り終わり、読み始めと同時に見やすくなっている）
      setFocus(parts.find((part) => part.box)?.box ?? null)
      speak(joined, {
        engine,
        rate,
        speaker: currentSpeaker,
        azureVoice,
        marks: starts,
        onStart: () => setVoiceMs(performance.now() - startedAt),
        onProgress: (offset) => {
          let i = 0
          while (i + 1 < starts.length && starts[i + 1] <= offset) i++
          setFocus(parts[i]?.box ?? null)
        },
        onEnd: () => voiceEnded(gen, then),
        onFallback: (message) => setVoiceNotice(`${message}（ブラウザの声で読みます）`),
        onNotice: setVoiceNotice,
      })
    },
    [engine, rate, currentSpeaker, azureVoice, voiceEnded],
  )

  useEffect(() => {
    sayPartsRef.current = sayParts
  }, [sayParts])

  const say = useCallback(
    (t: string, startedAt = performance.now()) => sayParts([{ text: t, box: null }], startedAt),
    [sayParts],
  )

  /**
   * 少しずつ届く答え（質問の答え）を、届いた文から読む。話している文の場所を光らせ、文が進むと次の場所へ動かす。
   * 場所の分からない文は、前の文の場所のままにする。onVoice: 声が出始めたとき
   */
  const sayStreaming = useCallback(
    (startedAt: number, onVoice?: () => void) => {
      const gen = ++speakGenRef.current
      let places: AnswerPlace[] = []
      /** 今読んでいる所（答えの何文字目か） */
      let at = 0
      let shown: AnswerPlace | undefined
      const show = () => {
        const place = places.findLast((q) => q.start <= at)
        if (!place || place.start === shown?.start || gen !== speakGenRef.current) return
        shown = place
        setSelection(null)
        setHighlights(place.box ? [place.box] : [])
        setFocus(place.box)
      }
      voiceOnRef.current = true
      setStatus({ kind: 'speaking' })
      setVoiceMs(null)
      setVoiceNotice('')
      setFocus(null)
      const feed = speakStream({
        engine,
        rate,
        speaker: currentSpeaker,
        azureVoice,
        onStart: () => {
          setVoiceMs(performance.now() - startedAt)
          onVoice?.()
        },
        onProgress: (offset) => {
          at = offset
          show()
        },
        onEnd: () => voiceEnded(gen),
        onFallback: (message) => setVoiceNotice(`${message}（ブラウザの声で読みます）`),
        onNotice: setVoiceNotice,
      })
      return {
        update: (soFar: string, got: AnswerPlace[]) => {
          places = got
          show()
          feed.update(soFar)
        },
        end: (full: string, got: AnswerPlace[]) => {
          places = got
          show()
          feed.end(full)
        },
      }
    },
    [engine, rate, currentSpeaker, azureVoice, voiceEnded],
  )

  /** 図のくわしい説明を、届いた文から順に読む。読んでいる文が話している部品を光らせる */
  const saySteps = useCallback(
    (startedAt: number, then: () => void) => {
      const gen = ++speakGenRef.current
      let boxes: (Box | null)[] = []
      let starts: number[] = []
      voiceOnRef.current = true
      setStatus({ kind: 'speaking' })
      setVoiceMs(null)
      setVoiceNotice('')
      const feed = speakStream({
        engine,
        rate,
        speaker: currentSpeaker,
        azureVoice,
        onStart: () => setVoiceMs(performance.now() - startedAt),
        onProgress: (offset) => {
          let i = 0
          while (i + 1 < starts.length && starts[i + 1] <= offset) i++
          setFocus(boxes[i] ?? null)
        },
        onEnd: () => voiceEnded(gen, then),
        onFallback: (message) => setVoiceNotice(`${message}（ブラウザの声で読みます）`),
        onNotice: setVoiceNotice,
      })
      /** つないだ文。文が増えても、前の文の位置は変わらない */
      const join = (steps: ExplainStep[]) => {
        const all = joinSegments(steps.map((st) => ({ ...st, text: /[。！？!?]\s*$/.test(st.text) ? st.text : `${st.text}。` })))
        if (boxes.length === 0 && gen === speakGenRef.current) setFocus(all.parts.find((part) => part.box)?.box ?? null)
        boxes = all.parts.map((part) => part.box)
        starts = all.starts
        return all.joined
      }
      return { update: (steps: ExplainStep[]) => feed.update(join(steps)), end: (steps: ExplainStep[]) => feed.end(join(steps)) }
    },
    [engine, rate, currentSpeaker, azureVoice, voiceEnded],
  )

  /** 失敗を、画面と声で伝える。声が鳴っている間なら、それが終わってから言う */
  const report = (message: string) => {
    setProblem(message)
    if (voiceOnRef.current) problemLaterRef.current = message
    else say(message)
  }
  useEffect(() => {
    reportRef.current = report
  })

  /** アプリからの案内（「最後のページの終わりです。」など）を、下の欄にも出して声で言う */
  const announce = (message: string) => {
    setText(message)
    say(message)
  }

  /** 壊れたページを押したとき。もう一度、開けないことを伝える */
  const sayBroken = () => {
    unlockSpeech()
    stop()
    report(brokenMessage(pageNumber))
  }

  /** 読み上げる文を下の欄に出す（長い文を送って見ていても、新しい文は頭から見せる） */
  const showText = (t: string) => {
    const shown = showMarked(t)
    heardTextRef.current = shown
    setText(shown)
    // 「くわしく」や、声の終わりから続けて読むとき（ほかは begin で戻す）
    readerTextRef.current?.scrollTo(0, 0)
  }

  /** 次に読む部分の声を先に作っておく（ページを通して読むとき、まとまりの間を空けないため） */
  const prepareParts = useCallback(
    (segments: Segment[]) => prefetchSpeech(joinSegments(segments).joined, { engine, rate, speaker: currentSpeaker, azureVoice }),
    [engine, rate, currentSpeaker, azureVoice],
  )

  /**
   * 1つ読み終えたあと、「ページを通して読む」なら同じページの次のまとまりへ進む。
   * ページをめくったあとや、順に読む場所が決まっていないときは進まない
   */
  const readOn = () => {
    if (!autoReadRef.current) return
    const cur = cursorRef.current
    if (!cur || cur.pageNumber !== pageNumberRef.current) return
    setStatus({ kind: 'reading' })
    stepRef.current(1, true)
  }

  /** 前の読み取りと読み上げを止めて、新しい読み取りを始める */
  const begin = () => {
    unlockSpeech()
    cancelRecording()
    silence()
    const controller = new AbortController()
    abortRef.current = controller
    readerTextRef.current?.scrollTo(0, 0)
    setVoiceMs(null)
    setStatus({ kind: 'reading' })
    return { controller, startedAt: performance.now() }
  }

  const fail = (controller: AbortController, err: unknown) => {
    if (controller.signal.aborted) return
    setStatus({ kind: 'idle' })
    report(messageOf(err, '読み取りに失敗しました。'))
  }

  /**
   * 図を説明させ、まずひとこと（summary）を読む。ひとことはくわしい説明より先に届くので、届いた時点で読み始める。
   * 図の範囲は AI が答える（範囲を選んだときは、選んだ範囲）
   */
  const explain = async (
    p: PDFPageProxy,
    target: ExplainTarget,
    controller: AbortController,
    startedAt: number,
    opts: {
      pageNum?: number
      /** 読み上げの前に言う言葉（「5ページ目です。」など） */
      prefix?: string
      /** 利用者が囲んだ範囲 */
      picked?: boolean
    } = {},
  ) => {
    const pageNum = opts.pageNum ?? pageNumber
    const id = docId
    let spoken = false
    let saved = false
    let live = new LiveSteps()
    let waiting = false
    /** 読んだひとこと */
    let told: ExplainSummary | null = null
    /** 途中まで書けた図の説明 */
    const partOf = (from: LiveSteps, showing: Figure['showing']): Figure | null =>
      told && { pageNumber: pageNum, box: told.bbox, summary: told.summary, steps: from.steps, showing, partial: from.state === 'writing' }
    /** くわしい説明を読んでいる声の番号 */
    let detailGen = -1
    /** くわしい説明を、届いた文から読む。なければ none をする */
    const waitForDetail = (none: () => void) => {
      waiting = true
      const from = live
      let gen = speakGenRef.current
      let voice: ReturnType<typeof saySteps> | null = null
      // 最初の文が届くまで、引きに戻らずに待つ
      setStatus({ kind: 'reading' })
      from.watch(() => {
        // 止めた・別の所を押した
        if (gen !== speakGenRef.current) return false
        if (from.steps.length > 0) {
          const shown = showMarked(from.steps.map((st) => st.text).join(''))
          if (!voice) {
            voice = saySteps(performance.now(), readOn)
            gen = detailGen = speakGenRef.current
            setMarker(null)
            setSelection(null)
            showText(shown)
          } else {
            // 読んでいる途中なので、欄を頭に戻さずに書き足す
            heardTextRef.current = shown
            setText(shown)
          }
          setFigure(partOf(from, 'detail'))
          if (from.state === 'writing') voice.update(from.steps)
          else voice.end(from.steps)
        }
        if (from.state === 'writing') return true
        if (from.state === 'failed') {
          if (voice) report(from.problem)
          else {
            setProblem(from.problem)
            sayParts([{ text: from.problem, box: null }], undefined, readOn)
          }
        } else if (!voice) none()
        return false
      })
    }
    /** ひとことは読めたのに、くわしい説明の途中で失敗したとき */
    const detailFailed = (failed: string) => {
      explainingRef.current = null
      setFigure((f) => (f?.partial ? null : f))
      live.fail(failed)
      if (!waiting) report(failed)
    }
    /**
     * ひとことを読み終えたら。ページを通して読んでいて「図はくわしく読む」なら、くわしい説明を読んでから次へ進む
     * （くわしい説明はひとことと一緒に頼んであるので、AI への問い合わせは増えない）
     */
    const afterSummary = () => {
      if (!autoReadRef.current || !autoDetailRef.current) {
        readOn()
        return
      }
      waitForDetail(readOn)
    }
    /** 囲んだ範囲や図のところに「何もない」と答えたとき。読み落とさないよう、書き起こしに切り替える */
    const nothing = (ex: ExplainSummary) => ex.kind === 'none' && target.type === 'rect'
    const showSummary = (ex: ExplainSummary) => {
      if (controller.signal.aborted || spoken || nothing(ex)) return
      spoken = true
      told = ex
      setMarker(null)
      setSelection(null)
      setHighlights(ex.bbox ? [ex.bbox] : [])
      showText(ex.summary)
      explainingRef.current = {
        pageNumber: pageNum,
        box: ex.bbox,
        controller,
        // 読んでいるひとことは止め、AI への依頼は続ける
        waitForDetail: () => {
          speakGenRef.current++
          voiceOnRef.current = false
          stopSpeech()
          setFocus(null)
          // くわしい説明がなかったら、ひとことをもう一度読む
          waitForDetail(() => sayParts([{ text: ex.summary, box: null }], undefined, readOn))
        },
      }
      setResult({ source: 'figure', ms: performance.now() - startedAt, saved })
      const segments: Segment[] = [{ text: ex.summary, box: null }]
      if (opts.prefix) segments.unshift({ text: opts.prefix, box: null })
      sayParts(segments, startedAt, afterSummary)
    }
    // 同じ図を前に説明していれば、AI に聞き直さずにすぐ読む（速く、料金もかからず、説明の範囲も毎回同じになる）
    const hit = id ? findSaved(await savedExplanations(id, pageNum), target) : undefined
    if (controller.signal.aborted) return
    let ex = hit
    if (hit) saved = true
    // 先読みで頼んである説明があれば、それを使う。ひとことが届いたらすぐ読み始め、くわしい説明は届くのを待つ
    const pending = !hit && target.type === 'rect' ? pendingExplanationsRef.current.get(figureKey(id, pageNum, target)) : undefined
    /** くわしい説明の最初の文が届いたら、「くわしく」を押せるようにする */
    const showButton = (from: LiveSteps, ready: Promise<ExplainSummary>) => {
      void ready.then(() =>
        from.watch(() => {
          if (controller.signal.aborted || from !== live || !spoken) return false
          if (from.steps.length === 0) return from.state === 'writing'
          if (detailGen !== speakGenRef.current) setFigure(partOf(from, 'summary'))
          return false
        }),
      ).catch(() => undefined)
    }
    if (pending) {
      live = pending.live
      void pending.summary.then(showSummary)
      showButton(live, pending.summary)
      ex = await pending.full.catch(() => undefined)
      if (controller.signal.aborted) return
      if (!ex && spoken) {
        detailFailed('図のくわしい説明を作れませんでした。')
        return
      }
    }
    // 先読みが失敗していて、まだ何も読んでいなければ、ここで頼み直す
    if (!ex) {
      live = new LiveSteps()
      const mine = live
      const images = target.type === 'point' ? await captureAround(p, target.x, target.y) : await captureRegion(p, target)
      let summaryReady: (s: ExplainSummary) => void = () => undefined
      showButton(mine, new Promise<ExplainSummary>((resolve) => (summaryReady = resolve)))
      const onSummary = (sum: ExplainSummary) => {
        showSummary(sum)
        summaryReady(sum)
      }
      try {
        const context = await explainContext(p, (await contentNow(p, pageNum)).items, target)
        ex = await explainAt(images, target, controller.signal, onSummary, context, (step) => mine.add(step))
      } catch (err) {
        if (controller.signal.aborted) {
          // 止めたので、書きかけの説明はもう届かない
          setFigure((f) => (f?.partial ? null : f))
          mine.fail('')
        }
        if (!spoken || controller.signal.aborted) throw err
        detailFailed(messageOf(err, '図の説明を作れませんでした。'))
        return
      }
      if (controller.signal.aborted) return
      if (id && ex.steps.length > 0) void rememberExplanation(id, pageNum, opts.picked ? { ...ex, picked: true } : ex)
    }
    if (nothing(ex) && target.type === 'rect') {
      explainingRef.current = null
      live.finish([])
      await readByAI(p, 0, 0, controller, startedAt, { boxes: [target], prefix: opts.prefix })
      return
    }
    showSummary(ex)
    live.finish(ex.steps)
    // もう読み始めていれば、そのまま（止めていたら、もう一度「くわしく」を押せるように）
    const showing = detailGen === speakGenRef.current ? 'detail' : 'summary'
    setFigure(ex.steps.length > 0 ? { pageNumber: pageNum, box: ex.bbox, summary: ex.summary, steps: ex.steps, showing } : null)
    explainingRef.current = null
  }

  /** 図を説明するときの手がかり。図の中の字と位置、図の外の文 */
  const explainContext = async (p: PDFPageProxy, items: ReadingItem[], target: ExplainTarget): Promise<ExplainContext> => {
    const lines = target.type === 'rect' ? await pageLines(p).catch(() => []) : []
    const words = lines.filter((l) => {
      const x = (l.box.left + l.box.right) / 2
      const y = (l.box.top + l.box.bottom) / 2
      return target.type === 'rect' && x > target.left && x < target.right && y > target.top && y < target.bottom
    })
    return { pageText: textOf(items), words }
  }

  /** ページの読むものの並び。図の範囲と式の書き起こしは、もう分かっている分だけを使う（待たせない） */
  const contentNow = async (p: PDFPageProxy, n: number) =>
    pageContent(p, await pageFiguresIfKnown(p, docId, n), await pageMathIfReady(p, docId, n, SAVED_WAIT_MS))

  /** AI（VLM）で (x, y) の文字を書き起こして読む。スキャンした PDF や、文字化けしているとき */
  const readByAI = async (
    p: PDFPageProxy,
    x: number,
    y: number,
    controller: AbortController,
    startedAt: number,
    opts: {
      boxes?: Box[]
      prefix?: string
      /** 書き起こしが届いたときに true なら、読まずに終わる（ほかの方法で先に読み始めたとき） */
      unless?: () => boolean
    } = {},
  ) => {
    // どこを読むかが分かっていれば、その範囲をすべて書き起こす。分からなければ（スキャンした PDF）、押した所の近くを読む
    const area = opts.boxes ? bounds(opts.boxes) : null
    if (area) setHighlights([area])
    const read = await (opts.boxes
      ? readRegion(p, opts.boxes, controller.signal)
      : readAt(await captureAround(p, x, y), x, y, 'block', controller.signal))
    if (controller.signal.aborted || opts.unless?.()) return
    setFigure(null)
    showText(read)
    setResult({ source: 'ai', ms: performance.now() - startedAt })
    sayParts([{ text: (opts.prefix ?? '') + read, box: area }], startedAt, readOn)
  }

  /** PDF の文字データから取り出したまとまりを読む。読んでいる行を光らせる */
  const readHit = (hit: TextHit, startedAt: number, prefix = '', gist = '') => {
    setFigure(null)
    setMarker(null)
    setSelection(null)
    showText(displayText(hit))
    // 式は、切れはしごとではなく全体を 1 つの枠で囲む
    setHighlights(hit.formula ? [bounds(hit.boxes)] : hit.boxes)
    setResult({ source: hit.formula ? 'ai' : 'pdf', ms: performance.now() - startedAt })
    sayParts(hitSegments(hit, prefix, gist), startedAt, readOn)
  }

  /** 説明した図の、くわしい説明を読む。読んでいる文が話している部品を光らせる */
  const showDetail = (f: Figure, startedAt = performance.now()) => {
    setFigure({ ...f, showing: 'detail' })
    setMarker(null)
    setSelection(null)
    setHighlights(f.box ? [f.box] : [])
    showText(f.steps.map((st) => st.text).join(''))
    sayParts(f.steps, startedAt, readOn)
  }

  const onDetailButton = () => {
    if (!figure) return
    unlockSpeech()
    dropSteps()
    // まだ書いている途中なら、届いた文から読む
    if (figure.partial && explainingRef.current) {
      explainingRef.current.waitForDetail()
      return
    }
    silence()
    showDetail(figure)
  }

  const onPageClick = async (e: MouseEvent<HTMLCanvasElement>) => {
    if (!page) {
      if (brokenPage === pageNumber) sayBroken()
      return
    }
    if (suppressClickRef.current) {
      suppressClickRef.current = false
      return
    }
    const at = pointIn(e.currentTarget.getBoundingClientRect(), e.clientX, e.clientY)
    await readPoint(at.x, at.y)
  }

  /** ページの中の押した場所 (x, y)（0〜1）を読む */
  const readPoint = async (x: number, y: number) => {
    if (!page) return
    // 押した所を読むときは、触れた直後でも、その所へ寄る
    handAtRef.current = -Infinity

    dropSteps()
    // くわしい説明がまだ届いていない図をもう一度押したら、頼み直さずに、届くのを待って読む
    const explaining = explainingRef.current
    if (explaining?.pageNumber === pageNumber && explaining.box && inside(explaining.box, x, y)) {
      unlockSpeech()
      const label = await findTextAt(page, x, y, 'block').catch(() => null)
      if (!label && explainingRef.current === explaining && !explaining.controller.signal.aborted) {
        explaining.waitForDetail()
        return
      }
    }
    const { controller, startedAt } = begin()
    setMarker({ x, y })
    setHighlights([])
    setSelection(null)
    try {
      // 押した場所に文字があれば、PDF の文字データからまとまりを探して読む（一瞬で返る）。
      // 図の中のラベルを押したときも、そのラベルを読む（図全体の説明は、図の余白を押すかドラッグで囲む）
      const hit = await findTextAt(page, x, y, 'block').catch(() => null)
      if (controller.signal.aborted) return
      if (hit) {
        setCursor(pageNumber, hit.boxes[0])
        // 文字化けしていたら、場所はそのままに AI で書き起こす
        if (hit.garbled) {
          await readByAI(page, x, y, controller, startedAt, { boxes: hit.boxes })
          return
        }
        // 図の外を押したときは、図の中の行（表の中の数字など）は読まない（図の範囲が分かっているページだけ）
        const info = await pageFiguresIfKnown(page, docId, pageNumber)
        const symbols = hit.lines.some(needsAiReading)
        const line = (hit.math || symbols) && (await findTextAt(page, x, y, 'line').catch(() => null))
        /** 書き起こした式のうち、押した行が入っているまとまり */
        const itemAt = async (math: MathItem[] | undefined) => {
          if (!math?.length || !line) return undefined
          const { items } = await pageContent(page, info, math)
          const at = line.boxes[0]
          return items.find((it): it is Extract<ReadingItem, { type: 'text' }> => it.type === 'text' && (Boolean(it.formula) || !it.math) && it.boxes.some((b) => overlapRatio(b, at) > 0.99))
        }
        let math = line ? await pageMathIfReady(page, docId, pageNumber, SAVED_WAIT_MS) : undefined
        if (controller.signal.aborted) return
        let item = await itemAt(math)
        if (line && !item && hit.math) {
          // 式の文字データは当てにできない。ページ全体の書き起こしと、押した所だけの書き起こしの、早く届いた方で読む
          const whole = math ? null : pageMath(page, docId, pageNumber).then(itemAt)
          const near = readByAI(page, x, y, controller, startedAt, { boxes: hit.boxes, unless: () => item !== undefined })
          // 片方が失敗しても、もう片方を待つ
          near.catch(() => undefined)
          if (whole) item = await Promise.race([whole, near.then(() => undefined, () => whole)])
          if (!item) {
            await near
            return
          }
        } else if (line && !item && symbols && !math) {
          math = await pageMathIfReady(page, docId, pageNumber, MATH_WAIT_MS)
          item = await itemAt(math)
        }
        if (controller.signal.aborted) return
        readHit(item ?? (info?.figures.some((f) => inside(f, x, y)) ? hit : trimToOutsideFigures(hit, info?.figures ?? [])), startedAt)
        return
      }
      // 説明したばかりの図をもう一度押したら、くわしい説明を読む
      if (figure?.pageNumber === pageNumber && figure.showing === 'summary' && figure.box && inside(figure.box, x, y)) {
        showDetail(figure, startedAt)
        return
      }
      // 式の中の、字のない所（分数の線・行列のかっこ・画像で貼られた式）を押したときは、その式を読む
      const formulas = (await contentNow(page, pageNumber)).items.flatMap((it) => (it.type === 'text' && it.formula && inside(it.box, x, y) && nearLine(it, x, y) ? [it] : []))
      if (controller.signal.aborted) return
      if (formulas.length > 0) {
        const size = (b: Box) => (b.right - b.left) * (b.bottom - b.top)
        const formula = formulas.reduce((a, b) => (size(b.box) < size(a.box) ? b : a))
        setCursor(pageNumber, formula.boxes[0])
        readHit(formula, startedAt)
        return
      }
      // ↓を押したら、押した場所の次から読む
      setCursor(pageNumber, { left: x, top: y, right: x, bottom: y })
      // 文字データのあるページで文字のない場所（図の余白や、貼られた画像の上）を押したときは、図を説明する
      if (await pageHasText(page).catch(() => false)) {
        if (controller.signal.aborted) return
        await explain(page, { type: 'point', x, y }, controller, startedAt)
        return
      }
      // 文字データがない（スキャンした）PDF は VLM で書き起こす
      await readByAI(page, x, y, controller, startedAt)
    } catch (err) {
      fail(controller, err)
    }
  }

  // ---------- ドラッグで範囲を選ぶ ----------
  // マウスはいつでも。タッチは、ページが画面に収まっていてスクロールの必要がないときだけ
  // （拡大してはみ出しているときは、指のドラッグをスクロールに使う）

  const onPointerDown = (e: PointerEvent<HTMLCanvasElement>) => {
    // 2本目の指が触れたらピンチなので、範囲選択はやめる
    if (pinchRef.current || (dragRef.current && dragRef.current.id !== e.pointerId)) {
      if (dragRef.current?.active) setSelection(null)
      dragRef.current = null
      return
    }
    suppressClickRef.current = false
    if (!page || e.button !== 0) return
    if (e.pointerType !== 'mouse' && !pageFits) return
    const start = pointIn(e.currentTarget.getBoundingClientRect(), e.clientX, e.clientY)
    dragRef.current = { id: e.pointerId, x0: e.clientX, y0: e.clientY, start, active: false }
    // ページの縁で押して外へ動かしたときも、動きと離したことが届くようにする（指は、もともと届く）
    if (e.pointerType === 'mouse') e.currentTarget.setPointerCapture(e.pointerId)
  }

  const onPointerMove = (e: PointerEvent<HTMLCanvasElement>) => {
    const d = dragRef.current
    if (!d || d.id !== e.pointerId) return
    // 離したことが届いていなかった（ほかのアプリに切り替えたときなど）。枠がマウスに付いてこないようにやめる
    if (e.buttons === 0) {
      onPointerCancel()
      return
    }
    if (!d.active) {
      if (Math.hypot(e.clientX - d.x0, e.clientY - d.y0) < dragThreshold(e.pointerType)) return
      d.active = true
      e.currentTarget.setPointerCapture(e.pointerId)
      setMarker(null)
      setHighlights([])
    }
    setSelection(boxFrom(d.start, pointIn(e.currentTarget.getBoundingClientRect(), e.clientX, e.clientY)))
  }

  const onPointerUp = async (e: PointerEvent<HTMLCanvasElement>) => {
    const d = dragRef.current
    dragRef.current = null
    if (!page || !d || d.id !== e.pointerId) return
    const slipped = Math.hypot(e.clientX - d.x0, e.clientY - d.y0)
    const rect = e.currentTarget.getBoundingClientRect()
    // 動かしていなければ、このあとに届く click で読む（ページの外で離したときは click が届かないので、ここで読む）
    const outside = e.clientX < rect.left || e.clientX > rect.right || e.clientY < rect.top || e.clientY > rect.bottom
    if (!d.active && slipped < DRAG_THRESHOLD && !outside) return
    suppressClickRef.current = true
    const box = boxFrom(d.start, pointIn(rect, e.clientX, e.clientY))
    // 押した指が少しすべっただけのときと、囲んだ範囲が細すぎるとき（まっすぐなぞったなど）は、触れた所を読む
    // （指がすべると click が届かないことがあるので、ここで読む）
    const thin = Math.min((box.right - box.left) * rect.width, (box.bottom - box.top) * rect.height) < DRAG_THRESHOLD
    if (!d.active || thin) {
      setSelection(null)
      await readPoint(d.start.x, d.start.y)
      return
    }
    setSelection(box)
    handAtRef.current = -Infinity
    dropSteps()
    const { controller, startedAt } = begin()
    setCursor(pageNumber, box)
    try {
      await explain(page, { type: 'rect', ...box }, controller, startedAt, { picked: true })
    } catch (err) {
      fail(controller, err)
    }
  }

  const onPointerCancel = () => {
    if (dragRef.current?.active) setSelection(null)
    dragRef.current = null
  }

  const numPages = doc?.numPages ?? 0

  // ---------- 声で質問する ----------
  // 「質問」を押すと録音を始め、もう一度押す（「送る」）と、声を文字にしてページについて AI に聞き、答えを読み上げる。
  // 直前まで読んでいた場所があれば、「この図」「ここ」がそこを指すと分かるように、その場所を囲んだ画像を添える

  /** 録音はこの長さで打ち切って送る */
  const ASK_MAX_MS = 30000

  const onAskButton = async () => {
    if (asking === 'recording') {
      void sendQuestion()
      return
    }
    if (asking === 'thinking') return
    if (!page) {
      if (brokenPage === pageNumber) sayBroken()
      return
    }
    stop()
    unlockSpeech()
    const gen = ++micGenRef.current
    try {
      const rec = await startRecording()
      // マイクの準備を待つ間に、別の所を押した・止めた・もう一度「質問」を押した
      if (gen !== micGenRef.current) {
        rec.cancel()
        return
      }
      recordingRef.current = { rec, timer: window.setTimeout(() => void sendQuestion(), ASK_MAX_MS) }
      setAsking('recording')
      setMarker(null)
      setFigure(null)
      setResult(null)
      setText('質問をどうぞ。話し終えたら「送る」を押してください。')
    } catch (err) {
      if (gen !== micGenRef.current) return
      report(
        err instanceof DOMException && err.name === 'NotAllowedError'
          ? 'マイクの使用が許可されていません。設定でマイクを許可してください。'
          : messageOf(err, 'マイクを使えません。'),
      )
    }
  }

  const sendQuestion = async () => {
    const recording = recordingRef.current
    recordingRef.current = null
    if (!recording || !page) return
    clearTimeout(recording.timer)
    const p = page
    const n = pageNumber
    setAsking('thinking')
    const { controller, startedAt } = begin()
    // 答えは書いている途中から届くので、届いた文から読み始める（全部そろうのを待たない）
    const voice: { current: ReturnType<typeof sayStreaming> | null; soFar: string; places: AnswerPlace[] } = { current: null, soFar: '', places: [] }
    try {
      const question = await transcribe(await toWav16k(await recording.rec.stop()), controller.signal)
      if (controller.signal.aborted) return
      if (!question) {
        announce('聞き取れませんでした。もう一度「質問」を押して、聞いてください。')
        return
      }
      setText(`質問：${question}`)
      // 直前まで読んでいた場所（同じページのとき）。要点（ページの外）は場所がないので使わない
      const { items } = await contentNow(p, n)
      const cur = cursorRef.current
      const placed = cur && cur.pageNumber === n && cur.box.left >= 0
      // 講義の途中なら、今話していた所。書いてあるもののまとまりとは、範囲が合わない
      const item = !placed ? undefined : lectureRef.current ? (cur.box.right > cur.box.left ? { box: cur.box } : undefined) : items[locate(items, cur.box)]
      const images = item ? await captureRegion(p, item.box) : await capturePage(p)
      const history = askHistoryRef.current.pageNumber === n ? askHistoryRef.current.turns : []
      const res = await askAbout(
        {
          ...images,
          question,
          pageText: textOf(items),
          focusText: item ? heardTextRef.current : '',
          history,
        },
        await pageLines(p).catch(() => []),
        controller.signal,
        (soFar, places) => {
          if (controller.signal.aborted) return
          // 欄には 1〜2 行しか見えないことがあるので、答えを先に出す
          setText(`${soFar}\n\n質問：${question}`)
          voice.soFar = soFar
          voice.places = places
          // 声が出始めたら、「考え中」の光を消す
          voice.current ??= sayStreaming(startedAt, () => setAsking((a) => (a === 'thinking' ? 'idle' : a)))
          voice.current.update(soFar, places)
        },
      )
      if (controller.signal.aborted) return
      askHistoryRef.current = { pageNumber: n, turns: [...history, { question, answer: res.answer }].slice(-4) }
      setText(`${res.answer}\n\n質問：${question}`)
      setResult({ source: 'answer', ms: performance.now() - startedAt })
      voice.current ??= sayStreaming(startedAt)
      voice.current.end(res.answer, res.places)
    } catch (err) {
      if (voice.current && !controller.signal.aborted) {
        // 途中まで届いた答えは最後まで読み、そのあとで失敗を伝える
        voice.current.end(voice.soFar, voice.places)
        report(messageOf(err, '答えを最後まで作れませんでした。'))
      } else fail(controller, err)
    } finally {
      setAsking('idle')
    }
  }

  // ページを移ったり PDF を閉じたりしたら、録音中でもやめる
  useEffect(() => cancelRecording, [page, cancelRecording])

  // ---------- ↓↑キーで、次・前のまとまりを読む ----------

  /** 「読むもの」を1つ読む。文字ならそのまま、画像なら AI に説明させる */
  const readItem = async (p: PDFPageProxy, pageNum: number, item: ReadingItem, prefix: string) => {
    const { controller, startedAt } = begin()
    saidRef.current = item.type === 'overview' ? item.text : ''
    setMarker(null)
    setFigure(null)
    if (item.type === 'row') {
      // 表を枠で囲み、読んでいる行を強く光らせる
      setSelection(null)
      setHighlights([item.table])
      showText(item.text)
      setResult({ source: 'table', ms: performance.now() - startedAt })
      const segments: Segment[] = [{ text: item.text, box: item.box }]
      if (prefix) segments.unshift({ text: prefix, box: null })
      sayParts(segments, startedAt, readOn)
      return
    }
    if (item.type === 'overview') {
      setHighlights([])
      setSelection(null)
      showText(item.text)
      setResult({ source: 'overview', ms: performance.now() - startedAt })
      const segments: Segment[] = [{ text: item.text, box: null }]
      if (prefix) segments.unshift({ text: prefix, box: null })
      sayParts(segments, startedAt, readOn)
      return
    }
    if (item.type === 'text' && (item.formula || !(item.garbled || item.math))) {
      // 式と長いコードは、意味で読む（記号どおりの読みは、その式を押したときに読む）
      const gist = await gistFor(p, docId, pageNum, item, GIST_WAIT_MS)
      if (controller.signal.aborted) return
      saidRef.current = gist
      readHit(item, startedAt, prefix, gist)
      return
    }
    try {
      if (item.type === 'text') {
        // 文字化けしたまとまりと、書き起こしがまだない式は、その範囲を AI で書き起こす
        const first = item.boxes[0]
        const x = (item.box.left + item.box.right) / 2
        await readByAI(p, x, (first.top + first.bottom) / 2, controller, startedAt, { boxes: item.boxes, prefix })
        return
      }
      setHighlights([])
      setSelection(item.box)
      await explain(p, { type: 'rect', ...item.box }, controller, startedAt, { pageNum, prefix })
    } catch (err) {
      fail(controller, err)
    }
  }

  /**
   * ページの図（AI が見つけた図と、貼られた画像）の説明を、着く前に頼んでおく（先読み）。
   * 順に読み始めたページで1回だけ動き、図の範囲が分かるのを待ってから、まだ説明のない図をまとめて頼む。
   * できた説明は端末に覚えるので、図に着いたときや、あとで図を押したときに待たずに読める
   */
  const prefetchExplanations = async (p: PDFPageProxy, n: number) => {
    const id = docId
    void pageGists(p, id, n)
    const [info, math] = await Promise.all([pageFigures(p, id, n), pageMath(p, id, n)])
    const { items, figures, kinds } = await pageContent(p, info, math)
    // 表は、1行ずつ読む文も作っておく
    figures.forEach((box, i) => {
      if (kinds[i] === 'table') void tableRows(p, id, n, box)
    })
    const saved = id ? await savedExplanations(id, n) : []
    const pending = pendingExplanationsRef.current
    for (const item of items) {
      if (item.type !== 'figure' && item.type !== 'image') continue
      const target: ExplainTarget = { type: 'rect', ...item.box }
      const key = figureKey(id, n, target)
      if (pending.has(key) || failedExplanationsRef.current.has(key) || findSaved(saved, target)) continue
      let summaryReady: (s: ExplainSummary) => void = () => undefined
      const summary = new Promise<ExplainSummary>((resolve) => (summaryReady = resolve))
      const live = new LiveSteps()
      const full = Promise.all([captureRegion(p, item.box), explainContext(p, items, target)])
        .then(([images, context]) => explainAt(images, target, new AbortController().signal, summaryReady, context, (step) => live.add(step)))
        .then((ex) => {
          summaryReady(ex)
          live.finish(ex.steps)
          if (id && ex.steps.length > 0) void rememberExplanation(id, n, ex)
          return ex
        })
      // 失敗したら忘れて、図に着いたときに頼み直す（▼ のたびに先読みし直すと、失敗するたびに料金がかかる）
      full.catch(() => {
        pending.delete(key)
        failedExplanationsRef.current.add(key)
        live.fail('図のくわしい説明を作れませんでした。')
      })
      pending.set(key, { summary, full, live })
    }
  }

  /**
   * ページの「読むもの」の並び。図の範囲（AI に聞く）が分かっていれば、図をまとめて1つにする。
   * wait: 図の範囲が分かるまで待つ。ページの最初のまとまりは待たずに読み始め（たいていタイトル）、
   * それを読んでいる間に図の範囲を聞いておく。途中で止められたら（別の所を押したなど）null
   */
  const itemsOf = async (
    p: PDFPageProxy,
    n: number,
    wait: boolean,
    alive: () => boolean,
  ): Promise<{ items: ReadingItem[]; tables: Box[] } | null> => {
    const gen = speakGenRef.current
    let info = await pageFiguresIfReady(p, docId, n)
    // 題のないページは、最初に何を読むかが位置だけでは決めにくい。少しだけ待つ
    if (!info && !wait && !startsWithTitle((await pageContent(p)).items)) {
      setStatus({ kind: 'reading' })
      info = await pageFiguresIfReady(p, docId, n, START_WAIT_MS)
      if (gen !== speakGenRef.current) return null
    }
    if (!info && wait) {
      setStatus({ kind: 'reading' })
      info = await pageFiguresForStep(p, docId, n)
      if (gen !== speakGenRef.current) return null
    }
    // 式の書き起こし。まだなら、図の範囲と同じように待つ（届かなければ、式の所に来たときにそこだけ聞く）
    let math = await pageMathIfReady(p, docId, n, SAVED_WAIT_MS)
    if (!math && wait) {
      setStatus({ kind: 'reading' })
      math = await pageMathIfReady(p, docId, n, STEP_MATH_WAIT_MS)
      if (gen !== speakGenRef.current) return null
    }
    const content = await pageContent(p, info, math)
    let { items } = content
    // 表の行が分かっていれば、表のすぐ後ろに入れる（▼ で表の中を1行ずつたどる）
    const tables = content.figures.filter((_, i) => content.kinds[i] === 'table')
    const withRowsReady = await Promise.all(
      tables.map(async (box) => ({ box, rows: (await tableRowsIfReady(p, docId, n, box, 0)) ?? [] })),
    )
    items = withRows(items, withRowsReady)
    // ページの要点は、タイトルの次に読む（タイトルを読んでいる間に AI から届く）
    // 題しかないページでは、要点も言わない
    if (overviewRef.current && info?.summary && items.length > 1) {
      const told = withOverview(items, info.summary, content.title)
      const read = readRef.current?.pageNumber === n ? readRef.current : null
      if (told[0].type !== 'overview' || !read || read.steps === 0) items = told
      else {
        // 要点がページの頭に来るのに、もう本文を読み始めていた。最初のまとまりを読んでいるところなら、それを読み終えてから言う
        // （文の途中で切れているとき・もっと先まで進んでいるときは、途中に割り込むので言わない）
        const cur = cursorRef.current
        const first = cur && items[locate(items, cur.box, cur.line)]
        if (read.steps === 1 && first?.type === 'text' && !/(?:[、,，をがはにのとで]|から|まで)\s*$/.test(first.formula?.text ?? first.text)) read.overviewAfter = first.boxes[0]
        const after = read.overviewAfter ? locate(items, read.overviewAfter) : -1
        if (after >= 0) items = [...items.slice(0, after + 1), told[0], ...items.slice(after + 1)]
      }
    }
    if (!alive()) return null
    return { items, tables }
  }

  /** 順に読む場所を覚える。ページを通して読むときは、そのページの図の範囲を今のうちに聞いておく */
  const setCursor = (n: number, box: Box) => {
    cursorRef.current = { pageNumber: n, box }
    lectureRef.current = null
    readRef.current = null
    heardTextRef.current = ''
    if (autoReadRef.current && doc && !noLectureRef.current.has(n)) prepareLecture(doc, docId, n)
    else if (autoReadRef.current && doc) {
      void getPage(doc, n)
        .then((p) => prefetchExplanations(p, n))
        .catch(() => undefined)
    }
  }

  const sayNothingToRead = (dir: 1 | -1, prefix = '') =>
    announce(`${prefix}このページは順に読めません。読みたい場所を押すか、もう一度${dir === 1 ? '「次」で次' : '「前」で前'}のページへ進んでください。`)

  // ---------- ページを通して読む（1ページを1本の講義として話す） ----------

  /**
   * 講義の声を始める。話がまだ届いていなくても、lead（ページ番号と題）を先に読み、attach で渡された話を、同じ声のまま続ける。
   * from: 何番目の文から話すか。prefix: 最初の文の前に付ける言葉。書けた文から話し始め、話している文を画面の下に出す
   */
  const openLecture = (n: number, from: number, lead: Segment | null, prefix: string, startedAt: number) => {
    begin()
    const gen = ++speakGenRef.current
    lectureVoiceRef.current = gen
    readRef.current = null
    voiceOnRef.current = true
    setMarker(null)
    setFigure(null)
    setSelection(null)
    setStatus({ kind: 'speaking' })
    setVoiceNotice('')
    setResult({ source: 'lecture', ms: performance.now() - startedAt })
    let live: LiveSteps | null = null
    let leadOver: () => void = () => undefined
    let starts: number[] = []
    let shown = -1
    const show = (i: number) => {
      const step = live?.steps[i]
      if (!step || shown === i || !lectureRef.current) return
      shown = lectureRef.current.index = i
      lectureRef.current.begun = true
      cursorRef.current = { pageNumber: n, box: step.box ?? NOWHERE }
      setHighlights(step.box ? [step.box] : [])
      setFocus(step.box)
      showText(step.text)
    }
    if (lead) {
      setHighlights(lead.box ? [lead.box] : [])
      setFocus(lead.box)
      showText(lead.text)
    }
    const feed = speakStream({
      engine,
      rate,
      speaker: currentSpeaker,
      azureVoice,
      onStart: () => setVoiceMs(performance.now() - startedAt),
      onProgress: (offset) => {
        let i = 0
        while (i + 1 < starts.length && starts[i + 1] <= offset) i++
        if (lead) i--
        if (i >= 0) show(from + i)
      },
      onEnd: () => {
        const now = live
        if (!now) return leadOver()
        voiceEnded(gen, () => {
          setHighlights([])
          if (now.state === 'failed') report(now.problem || 'このページの話を、最後まで作れませんでした。')
          else announce('このページはここまでです。')
        })
      },
      onFallback: (message) => setVoiceNotice(`${message}（ブラウザの声で読みます）`),
      onNotice: setVoiceNotice,
    })
    if (lead) feed.update(joinSegments([lead]).joined)
    return {
      gen,
      /** 届いた話を、続けて話す */
      attach: (got: LiveSteps) => {
        live = got
        lectureRef.current = { pageNumber: n, live: got, index: from, paused: false, begun: !lead }
        got.watch(() => {
          if (gen !== speakGenRef.current) return false
          const steps = got.steps.slice(from).map((st, i) => ({ ...st, text: (i === 0 ? prefix : '') + (/[。！？!?]\s*$/.test(st.text) ? st.text : `${st.text}。`) }))
          const all = joinSegments(lead ? [lead, ...steps] : steps)
          starts = all.starts
          // 声が出る前から、最初の場所へ寄り始める
          if (steps.length > 0 && shown < 0 && !lead) show(from)
          if (got.state === 'writing') feed.update(all.joined)
          else feed.end(all.joined)
          return got.state === 'writing'
        })
        // 読んでいる間に、先のページの話を作っておく。短いページのあとでも間に合うよう 2 ページ先まで（それより先は、勝手に頼まない）
        if (doc) for (let k = 1; k <= LECTURES_AHEAD; k++) prepareLecture(doc, docId, n + k)
      },
      /** 話を作れなかった。先に読んだ lead を言い終えるまで待つ */
      giveUp: () =>
        new Promise<void>((resolve) => {
          leadOver = resolve
          feed.end(lead ? joinSegments([lead]).joined : '')
        }),
    }
  }

  /** live の from 番目の文から、ページの終わりまで続けて話す */
  const sayLecture = (n: number, live: LiveSteps, from: number, prefix: string, startedAt = performance.now()) =>
    openLecture(n, from, null, prefix, startedAt).attach(live)

  /** 話が届く前に読む、ページ番号と題。題がすぐに分からないページでは、番号だけ */
  const leadOf = async (n: number): Promise<Segment> => {
    const title = async (): Promise<Segment | null> => {
      const { items } = await pageContent(await getPage(doc!, n))
      const first = items[0]
      if (first?.type !== 'text' || first.garbled || !startsWithTitle(items)) return null
      // 折り返した英語の題は、行の間に空白を入れる
      const text = hitSegments(first).reduce((all, { text: line }) => all + (/[A-Za-z0-9]$/.test(all) && /^[A-Za-z0-9]/.test(line) ? ' ' : '') + line, '')
      return text.length <= LEAD_TITLE_MAX ? { text: `${n}ページ目。${text}${/[。！？!?]\s*$/.test(text) ? '' : '。'}`, box: anchorOf(first) } : null
    }
    const got = await Promise.race([title().catch(() => null), new Promise<null>((resolve) => setTimeout(() => resolve(null), LEAD_TITLE_WAIT_MS))])
    return got ?? { text: `${n}ページ目。`, box: null }
  }

  /**
   * n ページ目の講義を始める。from: 何番目の文からか、押した場所（その場所の話をしている文から）。
   * 話がまだできていなければ、待つ間にページ番号と題を読む。
   * 講義を作れなければ false（呼んだ側で、書いてある順に読む）。取りやめになったときは、することがないので true
   */
  const startLecture = async (n: number, from: number | Box, turned: boolean, alive: () => boolean): Promise<boolean> => {
    if (!doc || noLectureRef.current.has(n)) return false
    let gen = speakGenRef.current
    const startedAt = performance.now()
    setStatus({ kind: 'reading' })
    const turn = () => {
      if (!turned) return
      pageNumberRef.current = n
      setPageNumber(n)
    }
    const coming = lectureNow(doc, docId, n, LECTURE_WAIT_MS)
    // ブラウザの声は、文章がそろってから読むので、先に題を読めない
    if (from === 0 && engine !== 'browser') {
      const late = await Promise.race([coming.then(() => false), new Promise<boolean>((resolve) => setTimeout(() => resolve(true), LEAD_AFTER_MS))])
      const lead = late ? await leadOf(n) : null
      if (gen !== speakGenRef.current || !alive()) return true
      if (lead) {
        // 題を読み始めたら、もうそのページにいる。止めて ▼ を押したら、このページの始めから
        lectureRef.current = null
        cursorRef.current = null
        turn()
        const voice = openLecture(n, 0, lead, '', startedAt)
        gen = voice.gen
        const live = await coming
        if (gen !== speakGenRef.current || !alive()) return true
        if (live) {
          voice.attach(live)
          return true
        }
        noLectureRef.current.add(n)
        await voice.giveUp()
        if (gen !== speakGenRef.current || !alive()) return true
        // 題はもう読んだので、書いてある順に読むときは、その次から
        if (lead.box) cursorRef.current = { pageNumber: n, box: lead.box }
        return false
      }
    }
    const live = await coming
    if (gen !== speakGenRef.current || !alive()) return true
    if (!live) {
      noLectureRef.current.add(n)
      return false
    }
    if (typeof from !== 'number') await lectureWritten(live)
    if (gen !== speakGenRef.current || !alive()) return true
    const index = typeof from === 'number' ? from : talkAt(live.steps, from)
    if (index < 0) {
      announce('このページはここまでです。')
      return true
    }
    turn()
    sayLecture(n, live, index, turned ? `${n}ページ目です。` : '', startedAt)
    return true
  }

  /** ページを通して読むときの ▼▲。講義の次（前）の文から続ける。講義で読まないページなら false */
  const lectureStep = async (dir: 1 | -1, samePage: boolean, alive: () => boolean): Promise<boolean> => {
    if (!doc) return false
    const at = lectureRef.current
    const cur = cursorRef.current
    const n = at?.pageNumber ?? cur?.pageNumber ?? pageNumberRef.current
    if (noLectureRef.current.has(n)) return false
    if (samePage && n !== pageNumberRef.current) return true
    if (!at) return startLecture(n, cur && cur.box !== NOWHERE ? cur.box : 0, false, alive)
    // 途中で止めた文と、題を読んでいてまだ話していない文は、その文から
    let index = at.index + ((at.paused || !at.begun) && dir === 1 ? 0 : dir)
    if (index >= at.live.steps.length && at.live.state === 'writing') {
      const gen = speakGenRef.current
      setStatus({ kind: 'reading' })
      await lectureWritten(at.live, index + 1)
      if (gen !== speakGenRef.current || !alive()) return true
    }
    if (index >= 0 && index < at.live.steps.length) {
      sayLecture(n, at.live, index, '')
      return true
    }
    // 話し終わっていれば次のページへ、最初の文より前なら前のページの始めへ
    const next = n + dir
    index = 0
    if (next < 1 || next > doc.numPages) {
      announce(dir === 1 ? '最後のページの終わりです。' : '最初のページの始めです。')
      return true
    }
    if (await startLecture(next, index, true, alive)) return true
    // 次のページの講義を作れなかった。そのページを、書いてある順に読む
    lectureRef.current = null
    if (cursorRef.current?.pageNumber !== next) cursorRef.current = null
    pageNumberRef.current = next
    setPageNumber(next)
    return false
  }

  /**
   * samePage: ページを通して読むときの「次」。ページの終わりで止まり、次のページへは進まない。
   * alive: 押したあとに止めたり、別の所を押したりしていないか。取りやめになっていたら、何も変えずに終わる
   */
  const stepNow = async (dir: 1 | -1, samePage: boolean, alive: () => boolean) => {
    if (!doc || !alive()) return
    if (autoReadRef.current && (await lectureStep(dir, samePage, alive))) return
    if (!alive()) return
    const cur = cursorRef.current
    if (samePage && (!cur || cur.pageNumber !== pageNumberRef.current)) return
    let n = cur?.pageNumber ?? pageNumberRef.current
    // 壊れていて開けないページは null。読むもののないページと同じように、もう一度押されたら次（前）へ進む
    let p = await getPage(doc, n).catch(() => null)
    let got = p ? await itemsOf(p, n, Boolean(cur), alive) : { items: [], tables: [] }
    if (!got || !alive()) return
    let items = got.items
    // 読むものがないページ（白紙や写真だけ）。まずそう言い、もう一度押されたら次（前）のページへ進む
    if (items.length === 0 && !cur) {
      cursorRef.current = { pageNumber: n, box: NOWHERE }
      if (p) sayNothingToRead(dir)
      else sayBroken()
      return
    }
    // 表の上で ▼ を押したら、表の中へ入る。行がまだ分かっていなければ、分かるのを待つ（たいてい先読みで分かっている）
    if (p && cur && dir === 1 && !samePage) {
      const at = locate(items, cur.box)
      const here = items[at]
      if (here?.type === 'figure' && got.tables.includes(here.box) && items[at + 1]?.type !== 'row') {
        const gen = speakGenRef.current
        setStatus({ kind: 'reading' })
        await tableRowsIfReady(p, docId, n, here.box, TABLE_WAIT_MS)
        if (gen !== speakGenRef.current || !alive()) return
        got = await itemsOf(p, n, true, alive)
        if (!got) return
        items = got.items
      }
    }
    let index = cur ? locate(items, cur.box, cur.line) + dir : dir === 1 ? 0 : items.length - 1
    const read = readRef.current?.pageNumber === n ? readRef.current : null
    const isRead = (item: ReadingItem) => {
      const parts = partsOf(item)
      return parts.filter((x) => read!.parts.has(x)).length > parts.length / 2
    }
    if (cur && dir === 1 && read) {
      // 最初のまとまりを読んでいる間に順番が分かったときは、まだ読んでいない一番前のものへ
      const first = read.steps === 1 ? items.findIndex((it) => it.type !== 'row' && !isRead(it)) : -1
      if (first >= 0 && first < index) index = first
      // 通して読むときは、もう読んだものを飛ばす（先に進めずに同じ所をくり返すことがないように）
      if (samePage) {
        for (let item = items[index]; item; item = items[index]) {
          // すぐ前の説明が、次の行の話まで言い終えていたら、同じことを 2 回言わない
          const repeated = item.type === 'text' && isSaid(saidRef.current, item)
          if (repeated) for (const part of partsOf(item)) read.parts.add(part)
          else if (item.type !== 'row' && !isRead(item)) break
          index += 1
        }
      }
    }
    // ページを通して読むときは、表の中の行は読まずに表の次へ進む（行が多い表で長く止まらないように）
    if (samePage) while (items[index]?.type === 'row') index += 1
    let turned = false
    // ページの終わりまで来たら、次（前）のページへ進む
    while (index < 0 || index >= items.length) {
      if (samePage) {
        announce('このページはここまでです。')
        return
      }
      n += dir
      if (n < 1 || n > doc.numPages) {
        announce(dir === 1 ? '最後のページの終わりです。' : '最初のページの始めです。')
        return
      }
      if (autoReadRef.current && (await startLecture(n, 0, true, alive))) return
      if (!alive()) return
      p = await getPage(doc, n).catch(() => null)
      got = p ? await itemsOf(p, n, false, alive) : { items: [], tables: [] }
      if (!got || !alive()) return
      items = got.items
      turned = true
      if (items.length === 0) {
        cursorRef.current = { pageNumber: n, box: NOWHERE }
        setSelection(null)
        setHighlights([])
        setPageNumber(n)
        if (!p) {
          // 開けないことは、ページを切り替えるところで伝える（上の setPage(null)）
          silence()
          setStatus({ kind: 'idle' })
          setMarker(null)
          setFigure(null)
          setResult(null)
          setText('')
          return
        }
        sayNothingToRead(dir, `${n}ページ目です。`)
        return
      }
      index = dir === 1 ? 0 : items.length - 1
    }
    if (!p) return // 読むものがあれば、ページは開けている
    const chosen = items[index]
    cursorRef.current = { pageNumber: n, box: anchorOf(chosen), line: chosen.type === 'text' ? chosen.lines[0] : undefined }
    // ページの始めから読み始めたら、読んだものを覚えていく。前へ戻ったら、もう一度読めるように忘れる
    if (dir === -1) readRef.current = null
    else if (index === 0 && (!cur || turned)) readRef.current = { pageNumber: n, parts: new Set(), steps: 0 }
    if (readRef.current?.pageNumber === n) {
      for (const part of partsOf(chosen)) readRef.current.parts.add(part)
      readRef.current.steps++
    }
    heardTextRef.current = ''
    void prefetchExplanations(p, n).catch(() => undefined)
    if (turned) {
      setSelection(null)
      setPageNumber(n)
    }
    void readItem(p, n, items[index], turned ? `${n}ページ目です。` : '')
    // ページを通して読むときは、次のまとまりの声を今のうちに作っておく
    const next = items[index + 1]
    if (autoReadRef.current && dir === 1 && next?.type === 'text' && !next.garbled) {
      if (next.formula || !next.math) void gistFor(p, docId, n, next, GIST_WAIT_MS).then((gist) => prepareParts(hitSegments(next, '', gist)))
    }
    if (autoReadRef.current && dir === 1 && next?.type === 'overview') prepareParts([{ text: next.text, box: null }])
    // 次が図なら、説明のひとことができしだい、その声も作っておく
    if (autoReadRef.current && dir === 1 && (next?.type === 'figure' || next?.type === 'image')) {
      void summaryOf(n, next.box).then((summary) => summary && prepareParts([{ text: summary, box: null }]))
    }
  }

  /** 図の説明のひとこと。端末に覚えてあればそれを、先読み中なら届くのを待って返す */
  const summaryOf = async (n: number, box: Box): Promise<string | undefined> => {
    const target: ExplainTarget = { type: 'rect', ...box }
    const saved = docId ? findSaved(await savedExplanations(docId, n), target) : undefined
    if (saved) return saved.summary
    const pending = pendingExplanationsRef.current.get(figureKey(docId, n, target))
    return pending?.summary.then((s) => s.summary).catch(() => undefined)
  }

  const step = (dir: 1 | -1, samePage = false) => {
    unlockSpeech()
    // ▲▼ を押して次を読むときは、自分で動かした直後でも、読む所へ合わせる（ページを通して読む途中の自動の一歩は除く）
    if (!samePage) {
      handAtRef.current = -Infinity
      cancelRecording()
    }
    const gen = navGenRef.current
    const alive = () => gen === navGenRef.current
    navRef.current = navRef.current.then(() => stepNow(dir, samePage, alive)).catch(() => undefined)
  }
  const stepRef = useRef(step)
  useEffect(() => {
    stepRef.current = step
  })

  // 読む場所へカメラを寄せる（声が出る前から）。声が終わったらその瞬間に引きに戻す。
  // ただし次の読み取りの途中（↓ を続けて押したときなど）は、今の位置のまま次の場所が分かるのを待つ
  // （いったん戻りかけてまた寄ると、揺れて見えるため）
  const readingNext = status.kind === 'reading'
  useEffect(() => {
    const move = (next: Camera, sec: number) => {
      cameraRef.current = next
      setCameraSec(sec)
      setCamera(next)
    }
    // ピンチの途中は、カメラを動かさない
    if (pinchRef.current) return
    if (!cameraOn) {
      move(CAMERA_HOME, zoomOutSec)
      return
    }
    // 自分で動かしている間も、カメラを動かさない（動かし終えたら handEnd が増えて、ここをもう一度通る）
    if (touchCountRef.current > 0 || performance.now() - handAtRef.current < HAND_SETTLE_MS) return
    if (!focus) {
      if (!readingNext) move(CAMERA_HOME, zoomOutSec)
      return
    }
    const next = cameraFor(focus, cameraMax)
    const current = cameraRef.current
    // 次の行がもう真ん中近くに見えていて、寄り具合もほぼ同じなら動かさない（細かく動くと酔うため）
    if (cameraKeeps(current, next, focus)) return
    move(next, zoomInSec)
  }, [focus, cameraOn, cameraMax, zoomInSec, zoomOutSec, readingNext, handEnd])

  useEffect(() => {
    localStorage.setItem('autoZoom', autoZoom ? 'on' : 'off')
  }, [autoZoom])

  // 使っている間に「視差効果を減らす」をオンにしたら、寄る動きを切る。オフに戻しても、勝手には動かさない（ボタンでオンにできる）
  useEffect(() => {
    const query = window.matchMedia('(prefers-reduced-motion: reduce)')
    const remember = () => localStorage.setItem('reducedMotion', query.matches ? 'on' : 'off')
    const onChange = () => {
      remember()
      if (query.matches) setAutoZoom(false)
    }
    remember()
    query.addEventListener('change', onChange)
    return () => query.removeEventListener('change', onChange)
  }, [])

  // ---------- ピンチで拡大・縮小する ----------
  // iPad は2本指、Mac はトラックパッド（Safari はジェスチャー、Chrome などは Ctrl+ホイールとして届く）。
  // 指を動かしている間はページを CSS で拡大して見せるだけにし（描き直すと重くてカクつく）、
  // 指を離したときに拡大率を決めて、細かく描き直す。

  useEffect(() => {
    zoomRef.current = zoom
  }, [zoom])

  useEffect(() => {
    const viewer = viewerRef.current
    if (!viewer) return

    // 自分で動かした。動きが HAND_SETTLE_MS 止まって、指も離れていたら、動かし終えたと知らせる
    let settleTimer = 0
    const touched = () => {
      handAtRef.current = performance.now()
      window.clearTimeout(settleTimer)
      const check = () => {
        const busy = pinchRef.current || touchCountRef.current > 0
        const rest = HAND_SETTLE_MS - (performance.now() - handAtRef.current)
        if (busy || rest > 0) {
          settleTimer = window.setTimeout(check, Math.max(100, rest))
          return
        }
        setHandEnd((n) => n + 1)
      }
      settleTimer = window.setTimeout(check, HAND_SETTLE_MS)
    }

    const preview = () => {
      const p = pinchRef.current
      const el = pageRef.current
      if (!p || !el) return
      const t = pinchTarget(p, clampZoom(p.shown0 * p.scale) / p.shown0)
      el.style.transformOrigin = '0 0'
      // 枠の幅はピンチの途中でも変わることがある（拡大してスクロールバーが出たとき）ので、今の幅から倍率を出す
      el.style.transform = `translate(${t.left - p.base.left}px, ${t.top - p.base.top}px) scale(${t.width / (el.offsetWidth || p.base.width)})`
    }

    const begin = (source: Pinch['source'], x: number, y: number) => {
      const el = pageRef.current
      if (!el) return
      followStopRef.current?.()
      const base = el.getBoundingClientRect()
      // カメラで寄っていたら、寄って見えていた大きさのままピンチを始める。カメラの寄りはすぐ外し、
      // 同じ見え方をページの枠の拡大で作る（指を離したあとにカメラが引いて、見ていた所がずれないように）
      const zoomEl = el.querySelector<HTMLElement>('.page-zoom')
      const r = zoomEl?.getBoundingClientRect() ?? base
      if (zoomEl) {
        zoomEl.style.transitionDuration = '0s'
        zoomEl.style.transform = 'translate(0%, 0%) scale(1)'
        // 寄る・戻る途中の動きも止める（秒数を 0 にしても、動いている途中の動きは止まらない）
        for (const a of zoomEl.getAnimations()) a.cancel()
        cameraRef.current = CAMERA_HOME
        setCameraSec(0)
        setCamera(CAMERA_HOME)
      }
      touched()
      const v = viewer.getBoundingClientRect()
      const cs = getComputedStyle(viewer)
      const padX = parseFloat(cs.paddingLeft) || 0
      const padY = parseFloat(cs.paddingTop) || 0
      const innerLeft = v.left + viewer.clientLeft
      const innerTop = v.top + viewer.clientTop
      pinchRef.current = {
        source,
        x,
        y,
        fx: Math.min(1, Math.max(0, (x - r.left) / r.width)),
        fy: Math.min(1, Math.max(0, (y - r.top) / r.height)),
        zoom0: zoomRef.current,
        shown0: zoomRef.current * (r.width / base.width),
        scale: 1,
        page: { left: r.left, top: r.top, width: r.width, height: r.height },
        base: { left: base.left, top: base.top, width: base.width, height: base.height },
        area: {
          left: innerLeft + padX,
          top: innerTop + padY,
          right: innerLeft + viewer.clientWidth - padX,
          bottom: innerTop + viewer.clientHeight - padY,
        },
      }
      if (dragRef.current?.active) setSelection(null)
      dragRef.current = null
      suppressClickRef.current = true
      preview()
    }

    /** shift: 置いたあとにさらにスクロールする量（自動で寄った所から、2本指のスクロールで動かし始めたとき） */
    const end = (shift = { dx: 0, dy: 0 }) => {
      const p = pinchRef.current
      pinchRef.current = null
      if (!p) return
      touched()
      let next = clampZoom(p.shown0 * p.scale)
      if (Math.abs(next - 1) < ZOOM_SNAP) next = 1
      // 指を離した時点で見えていた位置に、ページを置く（拡大率が同じでも、2本指で動かした分はスクロールに変える）
      const t = pinchTarget(p, next / p.shown0)
      if (Math.abs(next - p.zoom0) < 0.01) {
        if (pageRef.current) pageRef.current.style.transform = ''
        viewer.scrollLeft += p.base.left - t.left + shift.dx
        viewer.scrollTop += p.base.top - t.top + shift.dy
        return
      }
      pendingScrollRef.current = { left: t.left - shift.dx, top: t.top - shift.dy }
      setZoom(next)
    }

    const twoFingers = (t: TouchList) => ({
      x: (t[0].clientX + t[1].clientX) / 2,
      y: (t[0].clientY + t[1].clientY) / 2,
      d: Math.hypot(t[0].clientX - t[1].clientX, t[0].clientY - t[1].clientY),
    })
    let d0 = 1
    const onTouchStart = (e: TouchEvent) => {
      // 指で触れたら、読んでいる所へのスクロールをやめる（指の動きとぶつからないように）
      touchCountRef.current = e.touches.length
      followStopRef.current?.()
      touched()
      if (e.touches.length !== 2) return
      if (e.cancelable) e.preventDefault()
      const f = twoFingers(e.touches)
      begin('touch', f.x, f.y)
      d0 = Math.max(1, f.d)
    }
    const onTouchMove = (e: TouchEvent) => {
      const p = pinchRef.current
      if (p?.source !== 'touch' || e.touches.length < 2) return
      if (e.cancelable) e.preventDefault()
      const f = twoFingers(e.touches)
      p.scale = f.d / d0
      p.x = f.x
      p.y = f.y
      preview()
    }
    const onTouchEnd = (e: TouchEvent) => {
      touchCountRef.current = e.touches.length
      touched()
      if (pinchRef.current?.source === 'touch' && e.touches.length < 2) end()
    }

    // Safari だけのジェスチャーイベント。iPad では2本指のタッチと一緒に届くので、そちらに任せる
    type GestureEvent = Event & { scale: number; clientX: number; clientY: number }
    const onGestureStart = (e: Event) => {
      e.preventDefault()
      const g = e as GestureEvent
      if (!pinchRef.current) begin('gesture', g.clientX, g.clientY)
    }
    const onGestureChange = (e: Event) => {
      e.preventDefault()
      const p = pinchRef.current
      if (p?.source !== 'gesture') return
      p.scale = (e as GestureEvent).scale
      preview()
    }
    const onGestureEnd = (e: Event) => {
      e.preventDefault()
      if (pinchRef.current?.source === 'gesture') end()
    }

    let wheelTimer = 0
    const onWheel = (e: WheelEvent) => {
      followStopRef.current?.()
      touched()
      if (!e.ctrlKey) {
        scrollFromCamera(e)
        return
      }
      e.preventDefault()
      if (!pinchRef.current) begin('wheel', e.clientX, e.clientY)
      const p = pinchRef.current
      if (p?.source !== 'wheel') return
      p.scale = Math.min(ZOOM_MAX / p.shown0, Math.max(ZOOM_MIN / p.shown0, p.scale * Math.exp(-e.deltaY * 0.01)))
      preview()
      window.clearTimeout(wheelTimer)
      wheelTimer = window.setTimeout(end, 250)
    }

    /**
     * 自動で寄っている（カメラで拡大している）ときの2本指のスクロールやマウスのホイール。
     * カメラの拡大は見た目だけで、ページはスクロールできる大きさになっていないので、そのままでは動かない。
     * 見えている大きさのまま自分で拡大した状態に切り替えて（ピンチを始めてすぐ終えるのと同じ）、その分スクロールする
     */
    const scrollFromCamera = (e: WheelEvent) => {
      const el = pageRef.current
      const zoomEl = el?.querySelector<HTMLElement>('.page-zoom')
      if (pinchRef.current || !el || !zoomEl) return
      const scrollable = viewer.scrollWidth > viewer.clientWidth + 1 || viewer.scrollHeight > viewer.clientHeight + 1
      if (scrollable || zoomEl.getBoundingClientRect().width <= el.getBoundingClientRect().width + 0.5) return
      e.preventDefault()
      const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? viewer.clientHeight : 1
      begin('wheel', e.clientX, e.clientY)
      end({ dx: e.deltaX * unit, dy: e.deltaY * unit })
    }

    const opts = { passive: false }
    viewer.addEventListener('touchstart', onTouchStart, opts)
    viewer.addEventListener('touchmove', onTouchMove, opts)
    viewer.addEventListener('touchend', onTouchEnd)
    viewer.addEventListener('touchcancel', onTouchEnd)
    viewer.addEventListener('gesturestart', onGestureStart)
    viewer.addEventListener('gesturechange', onGestureChange)
    viewer.addEventListener('gestureend', onGestureEnd)
    viewer.addEventListener('wheel', onWheel, opts)
    // スクロールバーをつかんだときも、読んでいる所へのスクロールをやめる
    const onPointerDown = () => {
      followStopRef.current?.()
      touched()
    }
    viewer.addEventListener('pointerdown', onPointerDown)
    // 指を離したあとの惰性のスクロールや、キーでのスクロールも、自分で動かしたものとして扱う
    const onScroll = () => {
      if (performance.now() > autoScrollUntilRef.current) touched()
    }
    viewer.addEventListener('scroll', onScroll, { passive: true })
    // 指を離したのが PDF の外でも、触れている指の本数を正しく数える
    const onWindowTouchEnd = (e: TouchEvent) => {
      touchCountRef.current = e.touches.length
    }
    window.addEventListener('touchend', onWindowTouchEnd)
    window.addEventListener('touchcancel', onWindowTouchEnd)
    return () => {
      window.clearTimeout(settleTimer)
      viewer.removeEventListener('pointerdown', onPointerDown)
      viewer.removeEventListener('scroll', onScroll)
      window.removeEventListener('touchend', onWindowTouchEnd)
      window.removeEventListener('touchcancel', onWindowTouchEnd)
      window.clearTimeout(wheelTimer)
      viewer.removeEventListener('touchstart', onTouchStart)
      viewer.removeEventListener('touchmove', onTouchMove)
      viewer.removeEventListener('touchend', onTouchEnd)
      viewer.removeEventListener('touchcancel', onTouchEnd)
      viewer.removeEventListener('gesturestart', onGestureStart)
      viewer.removeEventListener('gesturechange', onGestureChange)
      viewer.removeEventListener('gestureend', onGestureEnd)
      viewer.removeEventListener('wheel', onWheel)
    }
  }, [])

  /** 画面の真ん中に見えている位置を測って覚える */
  const rememberCenter = useCallback(() => {
    const el = pageRef.current
    const viewer = viewerRef.current
    if (!el || !viewer || pinchRef.current) return
    const r = el.getBoundingClientRect()
    const v = viewer.getBoundingClientRect()
    if (r.width === 0 || r.height === 0) return
    // メニューを出して一時的にはみ出さなくなった向きは、前に見ていた位置を残しておく（隠したら、そこへ戻る）
    const old = centerRef.current
    const keepX = old && viewer.scrollWidth <= viewer.clientWidth + 1
    const keepY = old && viewer.scrollHeight <= viewer.clientHeight + 1
    centerRef.current = {
      x: keepX ? old.x : (v.left + v.width / 2 - r.left) / r.width,
      y: keepY ? old.y : (v.top + v.height / 2 - r.top) / r.height,
      atLeft: keepX ? old.atLeft : viewer.scrollLeft < 1,
      atTop: keepY ? old.atTop : viewer.scrollTop < 1,
      size: `${v.width}x${v.height}`,
    }
  }, [])
  useEffect(() => {
    const viewer = viewerRef.current
    if (!viewer) return
    const onScroll = () => {
      // 表示領域の大きさが変わった直後の、ブラウザが勝手に動かしたスクロールでは覚え直さない（下で元の所へ戻す）
      const v = viewer.getBoundingClientRect()
      if (!centerRef.current || centerRef.current.size === `${v.width}x${v.height}`) rememberCenter()
    }
    viewer.addEventListener('scroll', onScroll, { passive: true })
    return () => viewer.removeEventListener('scroll', onScroll)
  }, [rememberCenter])

  // 拡大率が変わったら、ピンチ中の仮の拡大を外し、指を離した時点で見えていた位置にページが来るようスクロールする
  useLayoutEffect(() => {
    const el = pageRef.current
    const viewer = viewerRef.current
    // ピンチの途中に枠の大きさが変わっても（スクロールバーが出たときなど）、仮の拡大は外さない
    if (!el || pinchRef.current) return
    el.style.transform = ''
    const s = pendingScrollRef.current
    pendingScrollRef.current = null
    if (!viewer) return
    const r = el.getBoundingClientRect()
    const center = centerRef.current
    if (s) {
      viewer.scrollLeft += r.left - s.left
      viewer.scrollTop += r.top - s.top
    } else if (center) {
      // 表示領域の大きさが変わった。見ていた所が真ん中に来るように戻す
      const v = viewer.getBoundingClientRect()
      autoScrollUntilRef.current = performance.now() + 200
      if (center.atLeft) viewer.scrollLeft = 0
      else viewer.scrollLeft += r.left + center.x * r.width - (v.left + v.width / 2)
      if (center.atTop) viewer.scrollTop = 0
      else viewer.scrollTop += r.top + center.y * r.height - (v.top + v.height / 2)
    }
    rememberCenter()
  }, [zoom, cssWidth, cssHeight, viewerSize, rememberCenter])

  // 別の PDF の最初のページが出た。前の PDF で見ていた所ではなく、左上から見せる（上の「見ていた所へ戻す」より後に動かす）
  useLayoutEffect(() => {
    if (!fromTopRef.current) return
    fromTopRef.current = false
    followStopRef.current?.()
    autoScrollUntilRef.current = performance.now() + 200
    viewerRef.current?.scrollTo(0, 0)
    centerRef.current = null
    rememberCenter()
  }, [page, brokenPage, rememberCenter])

  // 自分で拡大しているときは、読んでいる所が画面の縁の近くや外へ出たら、そこが真ん中に来るまでスクロールする。
  // 見えている間は動かさない（行ごとに少しずつ動くと酔いやすいため）。動きの速さは「寄る」の秒数に合わせる。
  // 自分で動かし終えたとき（handEnd が増えたとき）も、読み上げ中なら読んでいる所へ戻る
  useEffect(() => {
    const viewer = viewerRef.current
    const el = pageRef.current
    const afterHand = handEnd !== handEndSeenRef.current
    handEndSeenRef.current = handEnd
    // 今読んでいる部分を優先して見せる。動かし終えたときは、読み上げ中（光らせている所がある）ときだけ戻る
    const shown: Box | null =
      highlights.length > 0
        ? {
            left: Math.min(...highlights.map((b) => b.left)),
            top: Math.min(...highlights.map((b) => b.top)),
            right: Math.max(...highlights.map((b) => b.right)),
            bottom: Math.max(...highlights.map((b) => b.bottom)),
          }
        : selection
    const target = afterHand ? focus : (focus ?? shown)
    if (!viewer || !el || !target || target.left < 0) return
    // 指で触れている間やピンチの途中、スクロールしている間は、指の動きを優先する（動かし終えたらもう一度ここを通る）
    if (pinchRef.current || touchCountRef.current > 0 || el.style.transform) return
    if (performance.now() - handAtRef.current < HAND_SETTLE_MS) return
    const r = el.getBoundingClientRect()
    const v = viewer.getBoundingClientRect()
    const cs = getComputedStyle(viewer)
    const areaLeft = v.left + viewer.clientLeft + (parseFloat(cs.paddingLeft) || 0)
    const areaTop = v.top + viewer.clientTop + (parseFloat(cs.paddingTop) || 0)
    const areaWidth = viewer.clientWidth - (parseFloat(cs.paddingLeft) || 0) - (parseFloat(cs.paddingRight) || 0)
    const areaHeight = viewer.clientHeight - (parseFloat(cs.paddingTop) || 0) - (parseFloat(cs.paddingBottom) || 0)
    // 横・縦それぞれ、読む所が真ん中に来るスクロール位置（画面より大きいときは、始まり（左・上）が縁の少し内側に来る位置）。
    // ページの端ではそれ以上スクロールできないので、行ける所まで。
    // もう縁から少し内側に見えていて、その位置とのずれも小さければ、今のまま
    const clampTo = (value: number, max: number) => Math.min(Math.max(0, max), Math.max(0, value))
    const scrollFor = (
      from: number,
      maxScroll: number,
      start: number,
      size: number,
      areaStart: number,
      areaSize: number,
    ) => {
      const margin = areaSize * CAMERA_MARGIN
      const shift =
        size > areaSize - 2 * margin ? start - (areaStart + margin) : start + size / 2 - (areaStart + areaSize / 2)
      const to = clampTo(from + shift, maxScroll)
      const inside = start >= areaStart + margin && start + size <= areaStart + areaSize - margin
      return inside && Math.abs(to - from) < areaSize * CAMERA_CENTER_SLACK ? from : to
    }
    const fromLeft = viewer.scrollLeft
    const fromTop = viewer.scrollTop
    const toLeft = scrollFor(
      fromLeft,
      viewer.scrollWidth - viewer.clientWidth,
      r.left + target.left * r.width,
      (target.right - target.left) * r.width,
      areaLeft,
      areaWidth,
    )
    const toTop = scrollFor(
      fromTop,
      viewer.scrollHeight - viewer.clientHeight,
      r.top + target.top * r.height,
      (target.bottom - target.top) * r.height,
      areaTop,
      areaHeight,
    )
    if (Math.abs(toLeft - fromLeft) < 1 && Math.abs(toTop - fromTop) < 1) return
    followStopRef.current?.()
    if (prefersReducedMotion()) {
      autoScrollUntilRef.current = performance.now() + 200
      viewer.scrollTo(toLeft, toTop)
      return
    }
    // カメラと同じく、動き始めと止まる前をゆっくりにする
    const ms = zoomInSecRef.current * 1000
    const start = performance.now()
    const ease = (t: number) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2)
    let frame = 0
    const tick = (now: number) => {
      const t = Math.min(1, (now - start) / ms)
      const k = ease(t)
      autoScrollUntilRef.current = now + 200
      viewer.scrollTo(fromLeft + (toLeft - fromLeft) * k, fromTop + (toTop - fromTop) * k)
      frame = t < 1 ? requestAnimationFrame(tick) : 0
      if (!frame) followStopRef.current = null
    }
    frame = requestAnimationFrame(tick)
    followStopRef.current = () => {
      cancelAnimationFrame(frame)
      followStopRef.current = null
    }
    // 読む所が変わったときと、自分で動かし終えたときだけ動かす（「寄る」の秒数を変えただけでは動かさない）
  }, [highlights, selection, focus, handEnd])

  const goTo = useCallback(
    (n: number) => {
      if (n < 1 || n > numPages) return
      stop()
      followStopRef.current?.()
      cursorRef.current = null
      lectureRef.current = null
      noLectureRef.current.clear()
      setMarker(null)
      setHighlights([])
      setFigure(null)
      setSelection(null)
      setPageNumber(n)
      autoScrollUntilRef.current = performance.now() + 200
      // 前のページで見ていた所には戻さない
      centerRef.current = null
      viewerRef.current?.scrollTo({ top: 0 })
    },
    [numPages, stop],
  )

  // キーボード: スペースでメニューを出し入れ、←→ でページ移動、Esc で読み上げを止める
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // 止めるのは、つまみや声の一覧を使っている間でも効くようにする
      if (e.key === 'Escape') {
        stop()
        return
      }
      if (e.target instanceof HTMLSelectElement) return
      if (e.key === ' ' && !e.repeat) {
        e.preventDefault()
        // ボタンにフォーカスがあると、スペースでそのボタンも押されてしまうので外す。
        // 上のメニューの中にあったときは、いっしょに消えるので、残る「メニュー」のボタンへ移す
        if (e.target instanceof HTMLElement) {
          const inToolbar = e.target.closest('.toolbar')
          e.target.blur()
          if (inToolbar) menuButtonRef.current?.focus({ preventScroll: true })
        }
        setChromeHidden((h) => !h)
        return
      }
      if (e.target instanceof HTMLInputElement) return
      if (e.key === 'ArrowLeft' || e.key === 'PageUp') goTo(pageNumber - 1)
      else if (e.key === 'ArrowRight' || e.key === 'PageDown') goTo(pageNumber + 1)
      else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        // 矢印キーでページがスクロールしないようにする（読む場所へは自動でスクロールする）
        e.preventDefault()
        stepRef.current(e.key === 'ArrowDown' ? 1 : -1)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [goTo, pageNumber, stop])

  /**
   * メニューを隠す。中のボタンや「隠す」にフォーカスがあったら、いっしょに消えて画面の先頭へ戻ってしまうので、
   * 残るボタン（「メニュー」）へ移す
   */
  const hideChrome = () => {
    setChromeHidden(true)
    if (document.activeElement?.closest('.toolbar')) menuButtonRef.current?.focus({ preventScroll: true })
  }

  /** 止められるものがあるか（読み取り・読み上げ・録音） */
  const busy = status.kind === 'reading' || status.kind === 'speaking' || asking === 'recording'

  const openPicker = () => {
    // 開けなかったときに声で伝えられるよう、押したときに音を出せるようにしておく
    unlockSpeech()
    fileInputRef.current?.click()
  }

  // ◀▶ は長押しで速くページを送る（Mac のキーリピートと同じことを iPad でもできるように）
  const hold = useHoldRepeat(setFlipping)
  const pageStepper = (dir: 1 | -1) => () => {
    let n = pageNumber
    return () => {
      if (n + dir < 1 || n + dir > numPages) return false
      n += dir
      goTo(n)
      return true
    }
  }

  /** 下の帯の右端。全画面とメニューを開いたときで、同じ場所・同じ大きさのまま文字だけ変わる */
  const menuButton = (
    <button ref={menuButtonRef} type="button" className="btn menu-toggle" aria-expanded={!chromeHidden} onClick={() => setChromeHidden((h) => !h)}>
      {chromeHidden ? 'メニュー' : '閉じる'}
    </button>
  )

  return (
    <div
      className={`app ${chromeHidden ? 'chrome-hidden' : ''}`}
      style={{ '--edge-bar-height': `${edgeBarHeight}px`, '--bar-rows': barRows } as CSSProperties}
      onDragOver={(e) => {
        e.preventDefault()
        setDragging(true)
      }}
      onDragLeave={() => setDragging(false)}
      onDrop={(e) => {
        e.preventDefault()
        setDragging(false)
        const file = e.dataTransfer.files[0]
        if (file) void loadFile(file)
      }}
    >
      {/* 質問の答えを考えている間、画面の外枠を光らせる */}
      <div className={`thinking-glow ${asking === 'thinking' ? 'on' : ''}`} aria-hidden="true">
        <span className="glow-ring r0" />
        <span className="glow-ring r1" />
        <span className="glow-ring r2" />
      </div>
      <input
        ref={fileInputRef}
        type="file"
        accept="application/pdf,.pdf"
        hidden
        onChange={(e) => {
          const file = e.target.files?.[0]
          if (file) void loadFile(file)
          e.target.value = ''
        }}
      />

      {!chromeHidden && (
        <header className="toolbar">
          <button type="button" className="btn primary" onClick={openPicker}>
            PDFを開く
          </button>

          {doc && (
            <button
              type="button"
              className={`btn toggle ${autoZoom ? 'on' : ''}`}
              aria-pressed={autoZoom}
              onClick={() => setAutoZoom((z) => !z)}
            >
              読む所に寄る
            </button>
          )}
          {doc && (
            <button
              type="button"
              className={`btn toggle ${autoRead ? 'on' : ''}`}
              aria-pressed={autoRead}
              title="▼ 次 で、このページ全体を先生の話のように続けて説明します（次のページへは進みません）。押した所は、書いてある通りに読みます"
              onClick={() => setAutoRead((on) => !on)}
            >
              ページを通して読む
            </button>
          )}
          {doc && autoRead && (
            <button
              type="button"
              className={`btn toggle ${autoDetail ? 'on' : ''}`}
              aria-pressed={autoDetail}
              title="図を押したとき、「ひとこと」のあと「くわしく」まで読んでから次へ進みます"
              onClick={() => setAutoDetail((on) => !on)}
            >
              図はくわしく読む
            </button>
          )}
          {doc && (
            <button
              type="button"
              className={`btn toggle ${overview ? 'on' : ''}`}
              aria-pressed={overview}
              title="▼ で順に読むとき、ページのタイトルの次に、何のページかをひとことで言います"
              onClick={() => setOverview((on) => !on)}
            >
              ページの要点を言う
            </button>
          )}
          {doc && autoZoom && (
            <>
              <label className="rate">
                <span>寄る倍率 {cameraMax.toFixed(1)}倍</span>
                <input
                  type="range"
                  aria-label="読む所に寄るときの拡大の上限"
                  min={CAMERA_MAX_MIN}
                  max={CAMERA_MAX_LIMIT}
                  step={0.1}
                  value={cameraMax}
                  onChange={(e) => setCameraMax(Number(e.target.value))}
                />
              </label>
              <label className="rate">
                <span>寄る {zoomInSec.toFixed(1)}秒</span>
                <input
                  type="range"
                  aria-label="読む所に寄るのにかける時間"
                  min={CAMERA_SEC_MIN}
                  max={CAMERA_SEC_MAX}
                  step={0.1}
                  value={zoomInSec}
                  onChange={(e) => setZoomInSec(Number(e.target.value))}
                />
              </label>
              <label className="rate">
                <span>戻る {zoomOutSec.toFixed(1)}秒</span>
                <input
                  type="range"
                  aria-label="ページ全体に戻るのにかける時間"
                  min={CAMERA_SEC_MIN}
                  max={CAMERA_SEC_MAX}
                  step={0.1}
                  value={zoomOutSec}
                  onChange={(e) => setZoomOutSec(Number(e.target.value))}
                />
              </label>
            </>
          )}

          <label className="rate">
            <span>速さ {rate.toFixed(1)}</span>
            <input
              type="range"
              min={RATE_MIN}
              max={RATE_MAX}
              step={0.1}
              value={rate}
              onChange={(e) => setRate(Number(e.target.value))}
            />
          </label>

          <div className="group" role="group" aria-label="声">
            <button
              type="button"
              className={`btn toggle ${engine === 'browser' ? 'on' : ''}`}
              aria-pressed={engine === 'browser'}
              onClick={() => setEngine('browser')}
            >
              標準の声
            </button>
            <button
              type="button"
              className={`btn toggle ${engine === 'azure' ? 'on' : ''}`}
              aria-pressed={engine === 'azure'}
              onClick={() => setEngine('azure')}
            >
              Azure
            </button>
            {engine === 'azure' && azureVoices.length > 0 && (
              <select
                className="select"
                aria-label="Azure の声"
                value={azureVoice}
                onChange={(e) => setAzureVoice(e.target.value)}
              >
                {azureVoices.map((v) => (
                  <option key={v.id} value={v.id}>
                    {v.label}
                  </option>
                ))}
              </select>
            )}
            {LOCAL_ENGINES_AVAILABLE &&
              (['voicevox', 'aivis'] as const).map((local) => (
                <button
                  key={local}
                  type="button"
                  className={`btn toggle ${engine === local ? 'on' : ''}`}
                  aria-pressed={engine === local}
                  onClick={() => setEngine(local)}
                >
                  {ENGINE_NAMES[local]}
                </button>
              ))}
            {isLocalEngine(engine) && styles.length > 0 && (
              <select
                className="select"
                aria-label={`${ENGINE_NAMES[engine]} の話者`}
                value={currentSpeaker}
                onChange={(e) => setCurrentSpeaker(Number(e.target.value))}
              >
                {styles.map((st) => (
                  <option key={st.id} value={st.id}>
                    {st.speaker}（{st.style}）
                  </option>
                ))}
              </select>
            )}
          </div>

          <button type="button" className="btn hide-chrome" onClick={hideChrome}>
            隠す（スペース）
          </button>
        </header>
      )}

      {/* 全画面のときのエラーは、PDF の上の真ん中に出す（消えるまでの間だけ） */}
      {/* ログインが切れたら、どの画面でも一番上に大きく出す */}
      {loginExpired && (
        <div className="login-banner" role="alert">
          <span>ログインの期限が切れました。</span>
          <button type="button" className="btn primary" onClick={() => window.location.reload()}>
            ログインし直す
          </button>
        </div>
      )}

      {chromeHidden && problem && (
        <div className="floating-status" role="alert">
          <span className="badge error">{problem}</span>
        </div>
      )}
      {/* 全画面で返事を待っている間。すぐ読み始めるときにちらつかないよう、少し待ってから出す（App.css） */}
      {chromeHidden && !problem && status.kind === 'reading' && asking !== 'thinking' && (
        <div className="floating-status waiting" role="status">
          <span className="badge">読み取り中…</span>
        </div>
      )}

      <main ref={viewerRef} className={`viewer ${dragging ? 'dragging' : ''}`}>
        {doc ? (
          <div ref={pageRef} className="page" style={{ width: cssWidth, height: cssHeight }}>
            <div
              className="page-zoom"
              style={{
                transform: `translate(${camera.x * 100}%, ${camera.y * 100}%) scale(${camera.scale})`,
                transitionDuration: `${cameraSec}s`,
              }}
            >
              <canvas
                ref={canvasRef}
                className={`page-canvas ${pageFits ? 'touch-select' : ''}`}
                style={{ width: cssWidth, height: cssHeight }}
                onClick={onPageClick}
                onPointerDown={onPointerDown}
                onPointerMove={onPointerMove}
                onPointerUp={onPointerUp}
                onPointerCancel={onPointerCancel}
                aria-label={`${fileName} の ${pageNumber} ページ目。読みたい場所をクリックしてください`}
              />
              {highlights.map((b, i) => (
                <div
                  key={i}
                  className={`highlight ${result?.source === 'figure' ? 'figure' : ''} ${focus ? 'dim' : ''}`}
                  style={{
                    left: `${b.left * 100}%`,
                    top: `${b.top * 100}%`,
                    width: `${(b.right - b.left) * 100}%`,
                    height: `${(b.bottom - b.top) * 100}%`,
                  }}
                  aria-hidden="true"
                />
              ))}
              {focus && (
                <div
                  className="highlight focus"
                  style={{
                    left: `${focus.left * 100}%`,
                    top: `${focus.top * 100}%`,
                    width: `${(focus.right - focus.left) * 100}%`,
                    height: `${(focus.bottom - focus.top) * 100}%`,
                  }}
                  aria-hidden="true"
                />
              )}
              {selection && (
                <div
                  className={`selection ${status.kind === 'reading' ? 'pulse' : ''}`}
                  style={{
                    left: `${selection.left * 100}%`,
                    top: `${selection.top * 100}%`,
                    width: `${(selection.right - selection.left) * 100}%`,
                    height: `${(selection.bottom - selection.top) * 100}%`,
                  }}
                  aria-hidden="true"
                />
              )}
              {marker && highlights.length === 0 && !selection && (
                <div
                  className={`marker ${status.kind === 'reading' ? 'pulse' : ''}`}
                  style={{ left: `${marker.x * 100}%`, top: `${marker.y * 100}%` }}
                  aria-hidden="true"
                />
              )}
            </div>
          </div>
        ) : (
          <div className="empty">
            {recent.length > 0 && (
              <section className="recent" aria-label="最近開いた PDF">
                <h2>続きから読む</h2>
                {recent.map((f) => (
                  <button key={f.id} type="button" className="btn recent-item" onClick={() => void openRecent(f)}>
                    <span className="recent-name">{f.name.replace(/\.pdf$/i, '')}</span>
                    <span className="recent-page">{f.page} ページ目</span>
                  </button>
                ))}
              </section>
            )}
            <p>講義資料のPDFを開いてください。</p>
            <p>ここにファイルを落としても開けます。</p>
            <p>開いたら、読みたい場所をクリック（タップ）すると読み上げます。</p>
            <p>図やグラフの文字のない所を押すと、何の図かをひとことで説明します。もう一度押すと、くわしく説明します。</p>
            <p>説明してほしい所をドラッグで囲むと、その範囲だけを説明します。</p>
            <p>↓キー（▼ 次）で次のまとまり、↑キー（▲ 前）で前のまとまりを読みます。</p>
            <p>スペースキーで、上と下のメニューを隠して画面を広く使えます。</p>
          </div>
        )}
      </main>

      {!chromeHidden && (
        <footer className="reader" aria-live="polite">
          <div className="reader-status">
            {status.kind === 'reading' && <span className="badge">読み取り中…</span>}
            {status.kind === 'speaking' && <span className="badge speaking">読み上げ中</span>}
            {problem && <span className="badge error">{problem}</span>}
            {result && !problem && status.kind !== 'reading' && (
              <span className="badge source">
                {result.source === 'pdf'
                  ? 'PDFの文字'
                  : result.source === 'figure'
                    ? result.saved
                      ? '保存した図の説明'
                      : 'AIで図を説明'
                    : result.source === 'overview'
                      ? 'ページの要点'
                      : result.source === 'answer'
                        ? '質問への答え'
                        : result.source === 'table'
                          ? '表の行'
                          : result.source === 'lecture'
                            ? 'ページの話'
                            : 'AIで読み取り'}・{(result.ms / 1000).toFixed(1)}秒
                {voiceMs !== null && `／声まで ${(voiceMs / 1000).toFixed(1)}秒`}
              </span>
            )}
            {voiceNotice && <span className="badge error">{voiceNotice}</span>}
            {!speechSupported && <span className="badge error">このブラウザは読み上げに対応していません</span>}
          </div>
          <p ref={readerTextRef} className="reader-text">{text || '読み取った文字がここに大きく表示されます。'}</p>
          {isLocalEngine(engine) && styles.length > 0 && (
            <p className="credit">
              音声：{ENGINE_NAMES[engine]}:{styles.find((st) => st.id === currentSpeaker)?.speaker ?? ''}
            </p>
          )}
        </footer>
      )}

      {/* 全画面のときは PDF の上に何も重ねず、操作は下の帯 1 本にまとめる。
          帯を上下 2 本にすると、4:3 の資料では PDF がかなり小さくなるため。
          ボタンの位置は読み上げ中かどうかでも、メニューを開いても変えない（見えにくい人が場所で覚えられるように）。
          メニューを開いたときは、読み取り欄がこの帯の上に出る */}
      <div ref={edgeBarRef} className={`edge-bar ${barRows > 1 ? 'rows' : ''} ${barCompact ? 'compact' : ''}`}>
        {doc ? (
          <>
            <div className="edge-group">
              <button type="button" className="btn" onClick={() => step(-1)}>
                ▲ 前
              </button>
              <button type="button" className="btn" onClick={() => step(1)}>
                ▼ 次
              </button>
            </div>
            <div className="edge-group">
              <button
                type="button"
                className="btn primary"
                onClick={onDetailButton}
                // 押せないときも場所は取っておき、ほかのボタンがずれないようにする
                style={{ visibility: figure?.showing === 'summary' ? 'visible' : 'hidden' }}
              >
                くわしく
              </button>
              <button type="button" className="btn stop" onClick={stop} disabled={!busy}>
                ■ 止める
              </button>
              <button
                type="button"
                className={`btn ask ${asking === 'idle' ? '' : asking}`}
                onClick={() => void onAskButton()}
                disabled={asking === 'thinking'}
                aria-label={asking === 'recording' ? '質問を送る' : asking === 'thinking' ? '答えを考え中' : '声で質問する'}
              >
                {asking === 'recording' ? '● 送る' : asking === 'thinking' ? '考え中' : '質問'}
              </button>
            </div>
            <div className="edge-group">
              <button type="button" className="btn page-step" aria-label="前のページ" {...hold(pageStepper(-1))} disabled={pageNumber <= 1}>
                ◀
              </button>
              {/* ページ番号のけたが増えても、◀ の場所が変わらないよう、一番長いとき（100/100 など）の幅を取っておく */}
              <span className="page-count" aria-live="polite" style={{ '--page-digits': String(numPages).length } as CSSProperties}>
                {pageNumber}/{numPages}
              </span>
              <button type="button" className="btn page-step" aria-label="次のページ" {...hold(pageStepper(1))} disabled={pageNumber >= numPages}>
                ▶
              </button>
              {menuButton}
            </div>
          </>
        ) : (
          <div className="edge-menu">{menuButton}</div>
        )}
      </div>

    </div>
  )
}
