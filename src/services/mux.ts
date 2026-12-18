import {
  AppendOnlyStreamTarget, BlobSource, EncodedAudioPacketSource, EncodedPacketSink,
  EncodedVideoPacketSource, Input, MP4, Mp4OutputFormat, Output, UrlSource,
} from 'mediabunny'
import { mediaAttempts, RelayError } from './mediaSource'

export type MuxPlan =
  | { mode: 'mux'; relayToken?: string; video: string[]; audio: string[]; duration: number; qn: number; fileName: string; alternativeQn?: number }
  | { mode: 'files'; files: [File, File]; fileName: string; qn: 0 }

type Finish = (state: 'done' | 'error' | 'cancelled', message?: string, bytes?: number) => void
const MiB = 1024 * 1024

// 两条轨道都能读到首包才开始保存。此后按时间交错复制压缩包，避免整部视频常驻内存。
export async function openMux(plan: MuxPlan, signal: AbortSignal, report: (bytes: number) => void,
  end: Finish, maxBytes = Infinity, notifyRelay?: () => void) {
  signal.throwIfAborted()
  const inputs = new Set<Input>()
  const release = (input: Input) => {
    inputs.delete(input)
    input.dispose()
  }
  let stopped = false
  let timeout: ReturnType<typeof setTimeout>
  const pipe = new TransformStream<Uint8Array, Uint8Array>()
  const writer = pipe.writable.getWriter()
  const reader = pipe.readable.getReader()
  const stop = () => {
    stopped = true
    clearTimeout(timeout)
    signal.removeEventListener('abort', abort)
    inputs.forEach(release)
  }
  const abort = () => {
    stop()
    void reader.cancel().catch(() => {})
  }
  signal.addEventListener('abort', abort, { once: true })

  async function prepare(kind: 'video' | 'audio') {
    const label = kind === 'video' ? '视频' : '音频'
    const sources = plan.mode === 'files'
      ? [{ url: plan.files[kind === 'video' ? 0 : 1], fetchFn: undefined, relayed: false }]
      : mediaAttempts(plan[kind].slice(0, 4), kind, plan.relayToken, notifyRelay)
    let relayError: RelayError | undefined
    for (const { url: src, fetchFn, relayed } of sources) {
      signal.throwIfAborted()
      if (stopped) break
      const options = { maxCacheSize: 8 * MiB, handleUnhandledError: () => {} }
      const source = typeof src === 'string'
        ? new UrlSource(src, {
          ...options, parallelism: 1, getRetryDelay: () => null, fetchFn,
          requestInit: { mode: 'cors', credentials: 'omit', referrerPolicy: 'no-referrer', cache: 'no-store', redirect: 'error' },
        })
        : new BlobSource(src, options)
      const input = new Input({ formats: [MP4], source })
      inputs.add(input)
      const timer = setTimeout(() => release(input), 12000)
      try {
        const track = kind === 'video' ? await input.getPrimaryVideoTrack() : await input.getPrimaryAudioTrack()
        if (!track || await track.getCodec() !== (kind === 'video' ? 'avc' : 'aac')) throw new Error()
        const config = await track.getDecoderConfig()
        const sink = new EncodedPacketSink(track)
        const first = await sink.getFirstPacket()
        if (!config || !first || !first.data.byteLength) throw new Error()
        const rotation = track.isVideoTrack() ? await track.getRotation() : 0
        return { packets: sink.packets(first), config, rotation }
      } catch (error) {
        if (relayed && error instanceof RelayError) relayError = error
        release(input)
      } finally { clearTimeout(timer) }
    }
    signal.throwIfAborted()
    if (relayError) throw relayError
    if (plan.mode === 'files') throw new Error('请检查' + label + '文件，需包含可读取的 ' + (kind === 'video' ? 'H.264 视频轨' : 'AAC 音轨'))
    throw new Error('网页无法读取' + label + '轨，可能是视频源限制或网络异常。可换直连画质或使用 Windows 本机版')
  }

  const [video, audio] = await Promise.all([prepare('video'), prepare('audio')]).catch(error => {
    stop()
    throw error
  })
  let bytes = 0
  let failure = '合并中断，请检查文件或网络后重试'
  // 等待下游接收每一块数据，避免慢速写盘时无限累积。
  const target = new AppendOnlyStreamTarget(new WritableStream<Uint8Array>({
    async write(chunk) {
      if (bytes + chunk.byteLength > maxBytes) {
        failure = '文件超过兼容模式的 256 MB 限制，请用支持流式保存的浏览器打开'
        throw new Error(failure)
      }
      await writer.write(chunk)
      bytes += chunk.byteLength
      report(bytes)
    },
  }))
  const output = new Output({ target, format: new Mp4OutputFormat({ fastStart: 'fragmented', minimumFragmentDuration: 1 }) })
  const vs = new EncodedVideoPacketSource('avc')
  const as = new EncodedAudioPacketSource('aac')
  output.addVideoTrack(vs, { rotation: video.rotation })
  output.addAudioTrack(as)
  const run = async () => {
    await output.start()
    let v = await video.packets.next()
    let a = await audio.packets.next()
    let vEnd = 0, aEnd = 0
    let firstVideo = true, firstAudio = true
    while (!v.done || !a.done) {
      if (stopped) return
      if (!v.done && (a.done || v.value.timestamp <= a.value.timestamp)) {
        vEnd = Math.max(vEnd, v.value.timestamp + v.value.duration)
        await vs.add(v.value, firstVideo ? { decoderConfig: video.config as VideoDecoderConfig } : undefined)
        firstVideo = false
        v = await video.packets.next()
        if (v.done) vs.close()
      } else if (!a.done) {
        aEnd = Math.max(aEnd, a.value.timestamp + a.value.duration)
        await as.add(a.value, firstAudio ? { decoderConfig: audio.config as AudioDecoderConfig } : undefined)
        firstAudio = false
        a = await audio.packets.next()
        if (a.done) as.close()
      }
    }
    if (!aEnd || !vEnd || Math.abs(vEnd - aEnd) > 2 ||
        (plan.mode === 'mux' && Math.min(vEnd, aEnd) + 1.5 < plan.duration)) {
      failure = '音视频时长不匹配或轨道不完整，请重试或更换文件'
      throw new Error(failure)
    }
    await output.finalize()
    await writer.close()
  }
  void run().catch(async () => {
    await writer.abort(new Error(failure)).catch(() => {})
    await output.cancel().catch(() => {})
  }).finally(stop)
  let finished = false
  const finish: Finish = (state, message) => {
    if (finished) return
    finished = true
    stop()
    end(state, message, bytes)
  }
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      timeout = setTimeout(() => {
        failure = '读取音视频轨超时，请重试'
        stop()
        void writer.abort(new Error(failure)).catch(() => {})
      }, 45000)
      try {
        const part = await reader.read()
        if (signal.aborted) throw signal.reason
        if (part.done) {
          controller.close()
          finish('done')
        } else controller.enqueue(part.value)
      } catch {
        controller.error(signal.aborted ? signal.reason : new Error(failure))
        finish(signal.aborted ? 'cancelled' : 'error', failure)
      } finally { clearTimeout(timeout) }
    },
    cancel() {
      abort()
      finish('cancelled')
    },
  })
}
