import {
  AppendOnlyStreamTarget, BlobSource, CustomSource, EncodedAudioPacketSource, EncodedPacketSink,
  EncodedVideoPacketSource, Input, MP4, Mp4OutputFormat, Output, UrlSource,
} from 'mediabunny'
import { mediaAttempts, RelayError } from './mediaSource'

export type MuxPlan =
  | { mode: 'mux'; relayToken?: string; video: string[]; audio: string[]; duration: number; qn: number; fileName: string; alternativeQn?: number }
  | { mode: 'files'; files: [File, File]; fileName: string; qn: 0 }

type Finish = (state: 'done' | 'error' | 'cancelled', message?: string, bytes?: number) => void
const MiB = 1024 * 1024

// 首块保持小范围探测。确认支持 Range 后并行预读后续块，收费的中转仍按需读取。
function rangeSource(url: string, fetchFn: typeof fetch, onData: () => void, relayed: boolean) {
  const controller = new AbortController()
  const blockSize = relayed ? 2 * MiB : MiB
  const first = relayed ? blockSize : MiB / 4
  const position = (start: number) => start < first ? 0 : first + Math.floor((start - first) / blockSize) * blockSize
  const nextBlock = (pos: number) => pos ? pos + blockSize : first
  const blocks = new Map<number, Promise<Uint8Array>>()
  let size = 0
  async function download(pos: number) {
    let data: Uint8Array | undefined
    let offset = 0
    for (let attempt = 0; ; attempt++) {
      const start = pos + offset
      const last = Math.min(nextBlock(pos), size || Infinity) - 1
      // 中转保留原有的低速超时策略。直连无响应时断开该次请求，保留已收到的字节。
      const attemptController = new AbortController()
      const abort = () => attemptController.abort()
      const reset = () => {
        clearTimeout(timer)
        if (!relayed) timer = setTimeout(abort, 9000)
      }
      let timer: ReturnType<typeof setTimeout> | undefined
      controller.signal.addEventListener('abort', abort, { once: true })
      reset()
      try {
        const response = await fetchFn(url, {
          mode: 'cors', credentials: 'omit', referrerPolicy: 'no-referrer', cache: 'no-store', redirect: 'error',
          signal: attemptController.signal,
          headers: { Range: 'bytes=' + start + '-' + last },
        })
        const m = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(response.headers.get('content-range') || '')
        const total = Number(m?.[3])
        if (!response.body || response.status !== 206 || !m || !Number.isSafeInteger(total) || total <= start ||
            (size && size !== total) || Number(m[1]) !== start || Number(m[2]) !== Math.min(last, total - 1)) {
          await response.body?.cancel()
          throw new Error('音视频分块范围不正确')
        }
        size = total
        data ??= new Uint8Array(Number(m[2]) + 1 - pos)
        const reader = response.body.getReader()
        try {
          while (offset < data.length) {
            const next = await reader.read()
            if (next.done) throw new TypeError('音视频分块不完整')
            data.set(next.value, offset)
            offset += next.value.length
            if (next.value.length) { reset(); onData() }
          }
        } finally { reader.releaseLock() }
        return data
      } catch (error) {
        // 只续传断线分块的剩余部分。限额、权限、取消、范围错误均不重试。
        controller.signal.throwIfAborted()
        const retryable = attemptController.signal.aborted || (error instanceof TypeError && (relayed || size > 0))
          || (error instanceof RelayError && error.status === 502)
        if (attempt >= (relayed ? 2 : 4) || !retryable) throw error
      } finally {
        clearTimeout(timer)
        controller.signal.removeEventListener('abort', abort)
        abort()
      }
      await new Promise(resolve => setTimeout(resolve, (attempt + 1) * 400))
      controller.signal.throwIfAborted()
    }
  }
  let frontier = 0
  function request(pos: number) {
    const existing = blocks.get(pos)
    if (existing) return existing
    const pending = download(pos)
    // 预读错误在消费时传递。
    void pending.catch(() => {})
    blocks.set(pos, pending)
    return pending
  }
  function block(start: number) {
    controller.signal.throwIfAborted()
    const pos = position(start)
    const pending = request(pos)
    if (size && !relayed && pos >= frontier && pos <= nextBlock(frontier)) {
      frontier = pos
      let ahead = nextBlock(pos)
      for (let i = 0; i < 2 && ahead < size; i++, ahead = nextBlock(ahead)) request(ahead)
    }
    // 保留尾部索引、当前块、预读块和最近访问的块。
    blocks.delete(pos)
    blocks.set(pos, pending)
    const cap = relayed ? 3 : 8
    for (const candidate of blocks.keys()) {
      if (blocks.size <= cap) break
      if (candidate === pos || nextBlock(candidate) >= size) continue
      if (!relayed && (!candidate || (candidate >= frontier && candidate < nextBlock(frontier) + 2 * blockSize))) continue
      blocks.delete(candidate)
    }
    return pending
  }
  return new CustomSource({
    async getSize() {
      await block(0)
      return size
    },
    async read(start, end) {
      const bytes = new Uint8Array(end - start)
      for (let offset = start; offset < end;) {
        const data = await block(offset)
        const from = offset - position(offset)
        const length = Math.min(end - offset, data.length - from)
        bytes.set(data.subarray(from, from + length), offset - start)
        offset += length
      }
      return bytes
    },
    prefetchProfile: 'fileSystem',
    maxCacheSize: 2 * MiB,
    handleUnhandledError: () => {},
    dispose() { controller.abort(); blocks.clear() },
  })
}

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
  let timeout: ReturnType<typeof setTimeout> | undefined
  let failure = '合并中断，请检查文件或网络后重试'
  const pipe = new TransformStream<Uint8Array, Uint8Array>()
  const writer = pipe.writable.getWriter()
  const reader = pipe.readable.getReader()
  const stop = () => {
    stopped = true
    clearTimeout(timeout)
    signal.removeEventListener('abort', abort)
    inputs.forEach(release)
  }
  // 只对连续收不到数据的时段计时，低带宽设备接收一个分块可能需要超过 45 秒。
  function armTimeout() {
    clearTimeout(timeout)
    timeout = setTimeout(() => {
      failure = '读取音视频轨超时，请重试'
      stop()
      void writer.abort(new Error(failure)).catch(() => {})
    }, 45000)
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
    for (const candidate of sources) {
      const { url: src, fetchFn, relayed } = candidate
      signal.throwIfAborted()
      if (stopped) break
      const options = { maxCacheSize: 8 * MiB, handleUnhandledError: () => {} }
      let timer: ReturnType<typeof setTimeout> | undefined
      const progress = () => {
        if (stopped) return
        if (timer !== undefined) {
          clearTimeout(timer)
          timer = setTimeout(() => release(input), 45000)
        } else if (timeout !== undefined) armTimeout()
      }
      const chunked = relayed || ('bounded' in candidate && candidate.bounded)
      const source = typeof src === 'string'
        ? chunked && fetchFn ? rangeSource(src, fetchFn, progress, relayed) : new UrlSource(src, {
          ...options, parallelism: 1, getRetryDelay: () => null, fetchFn,
          requestInit: { mode: 'cors', credentials: 'omit', referrerPolicy: 'no-referrer', cache: 'no-store', redirect: 'error' },
        })
        : new BlobSource(src, options)
      const input = new Input({ formats: [MP4], source })
      inputs.add(input)
      timer = setTimeout(() => release(input), chunked ? 45000 : 12000)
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
      } finally {
        clearTimeout(timer)
        timer = undefined
      }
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
  void run().catch(async (error: unknown) => {
    if (error instanceof RelayError) failure = error.message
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
      armTimeout()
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
      } finally {
        clearTimeout(timeout)
        timeout = undefined
      }
    },
    cancel() {
      abort()
      finish('cancelled')
    },
  })
}
