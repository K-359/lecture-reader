import { apiFetch, withTimeout } from './apiFetch'
import { renewAudio } from './speech'

/**
 * 声で質問するときの録音と聞き取り。
 * 録音はブラウザの MediaRecorder で取り（iPad の Safari は AAC、Chrome は Opus になる）、
 * Azure の音声認識が受け付ける 16kHz・16bit・モノラルの WAV に、ブラウザの中で直してから送る。
 * ブラウザの音声認識（SpeechRecognition）は、iPad のホーム画面に追加したアプリで使えないことがあるので使わない。
 */

const RATE = 16000

export type Recording = {
  /** 録音をやめて、録った声を返す */
  stop: () => Promise<Blob>
  /** 録音をやめて捨てる */
  cancel: () => void
}

/** マイクを使っている録音（準備中のものも）の数 */
let micUsers = 0
/** マイクを使ったあと、まだふつうの音に戻していない */
let callAudio = false

/**
 * マイクを使う間だけ、音の種類をブラウザに任せる。返した関数を、マイクを離したあとで呼ぶ（used: 実際にマイクを使えたか）。
 * iPad の Safari は、マイクを使うと「通話用」の音（小さい）に切り替える。種類を指定し直すだけでは戻らないので、
 * 声の出口（AudioContext）を閉じて作り直し（renewAudio）、その間に、ふつうの音（playback）を指定する。
 * 種類を指定したままだとマイクを使えず、出口を閉じても戻らないことがあるので、使う前から閉じるまでは、任せる設定（auto）にしておく
 */
function borrowMic(): (used: boolean) => void {
  const session = (navigator as Navigator & { audioSession?: { type: string } }).audioSession
  micUsers++
  if (session) session.type = 'auto'
  let returned = false
  return (used) => {
    if (returned) return
    returned = true
    micUsers--
    callAudio ||= used
    // 押し直した「質問」が、もう次の録音を準備しているときは、そちらが終わってから戻す
    if (!session || !callAudio || micUsers > 0) return
    renewAudio(
      () => micUsers === 0,
      () => {
        callAudio = false
        session.type = 'playback'
      },
    )
  }
}

/** マイクで録音を始める。マイクを使えない（許可されていない・http で開いている）ときは例外 */
export async function startRecording(): Promise<Recording> {
  if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
    throw new Error('この画面ではマイクを使えません。')
  }
  const giveBack = borrowMic()
  let stream: MediaStream | undefined
  const release = () => {
    stream?.getTracks().forEach((t) => t.stop())
    giveBack(!!stream)
  }
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true },
    })
    return record(stream, release)
  } catch (e) {
    release()
    throw e
  }
}

function record(stream: MediaStream, release: () => void): Recording {
  const recorder = new MediaRecorder(stream)
  const chunks: Blob[] = []
  recorder.ondataavailable = (e) => {
    if (e.data.size > 0) chunks.push(e.data)
  }
  // 録音の途中でマイクが切れると、録音は自分で終わる。そのあと stop() しても「終わった」は届かないので、はじめから待っておく
  const ended = new Promise<void>((resolve) => {
    recorder.onstop = () => {
      release()
      resolve()
    }
  })
  recorder.start()
  return {
    stop: async () => {
      if (recorder.state !== 'inactive') recorder.stop()
      await ended
      return new Blob(chunks, { type: recorder.mimeType })
    },
    cancel: () => {
      if (recorder.state !== 'inactive') recorder.stop()
      release()
    },
  }
}

/** 録った声（どの形式でも、ブラウザが鳴らせるもの）を、16kHz・16bit・モノラルの WAV にする */
export async function toWav16k(audio: Blob): Promise<ArrayBuffer> {
  // 読み込みに使うだけの入れ物。ブラウザによって作れる周波数が違うので、どこでも使える 44.1kHz にする
  const ctx = new OfflineAudioContext(1, 1, 44100)
  const buffer = await ctx.decodeAudioData(await audio.arrayBuffer())
  // 左右があれば混ぜる
  const mono = new Float32Array(buffer.length)
  for (let ch = 0; ch < buffer.numberOfChannels; ch++) {
    const data = buffer.getChannelData(ch)
    for (let i = 0; i < data.length; i++) mono[i] += data[i] / buffer.numberOfChannels
  }
  // 16kHz へ間引く（前後の点の間を線でつなぐ）
  const ratio = buffer.sampleRate / RATE
  const length = Math.floor(mono.length / ratio)
  const pcm = new Int16Array(length)
  for (let i = 0; i < length; i++) {
    const pos = i * ratio
    const j = Math.floor(pos)
    const v = mono[j] + (mono[Math.min(j + 1, mono.length - 1)] - mono[j]) * (pos - j)
    pcm[i] = Math.max(-32768, Math.min(32767, Math.round(v * 32767)))
  }
  return wav(pcm)
}

function wav(pcm: Int16Array): ArrayBuffer {
  const out = new ArrayBuffer(44 + pcm.byteLength)
  const v = new DataView(out)
  const text = (at: number, s: string) => [...s].forEach((c, i) => v.setUint8(at + i, c.charCodeAt(0)))
  text(0, 'RIFF')
  v.setUint32(4, 36 + pcm.byteLength, true)
  text(8, 'WAVE')
  text(12, 'fmt ')
  v.setUint32(16, 16, true)
  v.setUint16(20, 1, true) // PCM
  v.setUint16(22, 1, true) // モノラル
  v.setUint32(24, RATE, true)
  v.setUint32(28, RATE * 2, true)
  v.setUint16(32, 2, true)
  v.setUint16(34, 16, true)
  text(36, 'data')
  v.setUint32(40, pcm.byteLength, true)
  new Int16Array(out, 44).set(pcm)
  return out
}

/** WAV の声を文字にする（サーバー経由で Azure）。聞き取れなければ空文字 */
export async function transcribe(wavData: ArrayBuffer, signal?: AbortSignal): Promise<string> {
  const res = await apiFetch('/api/stt', {
    method: 'POST',
    headers: { 'Content-Type': 'audio/wav' },
    body: wavData,
    signal: withTimeout(signal),
  })
  const data = (await res.json().catch(() => ({}))) as { text?: string; error?: string }
  if (!res.ok || typeof data.text !== 'string') throw new Error(data.error ?? '声を聞き取れませんでした。')
  return data.text
}
