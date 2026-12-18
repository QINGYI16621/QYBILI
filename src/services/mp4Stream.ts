import { mediaAttempts, RelayError } from './mediaSource'

export interface Direct {
  relayToken?: string
  mode: 'direct'
  urls: string[]
  fileName: string
  qn: number
  size: number
  desktop: boolean
}

type ReadHeader = (offset: number, length: number) => Promise<Uint8Array>

// 读取盒头即可判断是否含有视频和音轨，跳过 mdat 媒体数据。
async function verifyTracks(size: number, read: ReadHeader) {
  const tracks = new Set<string>()
  const levels = ['moov', 'trak', 'mdia', 'hdlr']
  let remaining = 2048
  const scan = async (pos: number, end: number, level: number): Promise<void> => {
    while (pos + 8 <= end && remaining-- > 0) {
      const bytes = await read(pos, Math.min(28, end - pos))
      const header = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
      const tag = (off: number) => String.fromCharCode(...bytes.subarray(off, off + 4))
      const large = header.getUint32(0) === 1
      const head = large ? 16 : 8
      if (pos + head > end) return
      const length = large ? Number(header.getBigUint64(8)) : header.getUint32(0) || end - pos
      if (!Number.isSafeInteger(length) || length < head || length > end - pos) return
      if (tag(4) === levels[level]) {
        if (level < 3) await scan(pos + head, pos + length, level + 1)
        else if (length >= head + 12) tracks.add(tag(head + 8))
      }
      if (tracks.has('vide') && tracks.has('soun')) return
      pos += length
    }
  }
  await scan(0, size, 0)
  if (!tracks.has('vide') || !tracks.has('soun')) throw new Error('未检测到完整的音视频双轨')
}

export function attachmentHeaders(plan: { fileName: string; size?: number }) {
  const clean = plan.fileName.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').replace(/\.mp4$/i, '')
  const encoded = encodeURIComponent(clean).replace(/['()*]/g, c => '%' + c.charCodeAt(0).toString(16))
  return {
    'Content-Disposition': "attachment; filename=\"video.mp4\"; filename*=UTF-8''" + encoded + '.mp4',
    'Content-Type': 'application/octet-stream',
    ...(plan.size ? { 'Content-Length': String(plan.size) } : {}),
    'Cache-Control': 'private, no-store',
    'X-Content-Type-Options': 'nosniff',
    'Cross-Origin-Embedder-Policy': 'credentialless',
  }
}

// 浏览器按需拉取下一块。只预读 MP4 头；元数据在文件尾部时单独读取小范围。
export async function openMp4(plan: Direct, signal: AbortSignal, report: (bytes: number) => void,
  end: (state: 'done' | 'error' | 'cancelled') => void, notifyRelay?: () => void) {
  let error = '当前网络无法直连视频源'
  let relayError: RelayError | undefined
  for (const { url, fetchFn } of mediaAttempts(plan.urls, 'file', plan.relayToken, notifyRelay)) {
    signal.throwIfAborted()
    const controller = new AbortController()
    const abort = () => controller.abort()
    signal.addEventListener('abort', abort, { once: true })
    const options: RequestInit = {
      signal: controller.signal, mode: 'cors', credentials: 'omit',
      referrerPolicy: 'no-referrer', cache: 'no-store', redirect: 'error'
    }
    let timer = setTimeout(abort, 20000)
    const release = () => {
      clearTimeout(timer)
      signal.removeEventListener('abort', abort)
      abort()
    }
    try {
      const response = await fetchFn(url, options)
      if (response.status !== 200 || !response.body) {
        await response.body?.cancel()
        throw new Error('视频源暂不可用')
      }
      const length = Number(response.headers.get('content-length'))
      if (length && length !== plan.size) throw new Error('视频源长度不匹配')
      const reader = response.body.getReader()
      const ahead: Uint8Array[] = []
      let buffered = 0
      let rangeStart = -1
      let extra: Uint8Array = new Uint8Array(0)
      let ranges = 0
      await verifyTracks(plan.size, async (pos, count) => {
        if (pos + count > 512 * 1024) {
          if (pos < rangeStart || pos + count > rangeStart + extra.length) {
            if (++ranges > 16) throw new Error('视频头过大')
            const last = Math.min(pos + 65535, plan.size - 1)
            const part = await fetchFn(url, { ...options, headers: { Range: 'bytes=' + pos + '-' + last } })
            if (part.status !== 206 || Number(part.headers.get('content-length')) > 65536) {
              await part.body?.cancel()
              throw new Error('无法读取文件尾部的音视频信息')
            }
            rangeStart = pos
            extra = new Uint8Array(await part.arrayBuffer())
            if (extra.length !== last - pos + 1) throw new Error('视频头不完整')
          }
          return extra.subarray(pos - rangeStart, pos - rangeStart + count)
        }
        while (buffered < pos + count) {
          const chunk = await reader.read()
          if (chunk.done) throw new Error('视频头不完整')
          buffered += chunk.value.length
          ahead.push(chunk.value)
        }
        const bytes = new Uint8Array(count)
        let offset = 0
        for (const chunk of ahead) {
          const from = Math.max(pos, offset)
          const to = Math.min(pos + count, offset + chunk.length)
          if (to > from) bytes.set(chunk.subarray(from - offset, to - offset), from - pos)
          offset += chunk.length
          if (offset >= pos + count) break
        }
        return bytes
      })
      clearTimeout(timer)
      signal.throwIfAborted()
      let received = 0
      let finished = false
      const finish = (state: Parameters<typeof end>[0]) => {
        if (finished) return
        finished = true
        release()
        end(state)
      }
      return new ReadableStream<Uint8Array>({
        async pull(sink) {
          try {
            timer = setTimeout(abort, 30000)
            const chunk = ahead.shift() ?? (await reader.read()).value
            clearTimeout(timer)
            if (finished) return
            signal.throwIfAborted()
            if (!chunk) {
              if (received !== plan.size) throw new Error('下载不完整')
              sink.close()
              finish('done')
              return
            }
            received += chunk.length
            if (received > plan.size) throw new Error('收到的数据超过视频大小')
            sink.enqueue(chunk)
            report(received)
          } catch (e) {
            if (!finished) sink.error(e)
            finish(signal.aborted ? 'cancelled' : 'error')
          }
        },
        cancel() {
          finish('cancelled')
        }
      })
    } catch (e) {
      if (e instanceof RelayError) relayError = e
      const timeout = controller.signal.aborted
      release()
      signal.throwIfAborted()
      if (e instanceof Error && !(e instanceof TypeError)) error = timeout ? '视频源响应超时' : e.message
    }
  }
  if (relayError) throw relayError
  throw new Error(error + '，请重试或使用 Windows 本机版')
}
