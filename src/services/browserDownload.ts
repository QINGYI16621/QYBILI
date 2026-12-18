import api from './api'

type Direct = { mode: 'direct'; urls: string[]; fileName: string; qn: number; size: number; desktop: boolean }
type Plan = Direct | { mode: 'native' } | { mode: 'alternative'; qn: number }

export async function requestDownload(url: string, qn: number, format: string, nameFormat: string, signal?: AbortSignal): Promise<Plan> {
  const result = await api.post('/api/bilibili/local-download', { url, qn, format, nameFormat }, { signal })
  return result.data.data
}

// 只读取 MP4 盒头，跳过 mdat 视频数据。检查 moov/trak/mdia/hdlr 的轨道类型。
export async function verifyMp4(blob: Blob) {
  const tracks = new Set<string>()
  const levels = ['moov', 'trak', 'mdia', 'hdlr']
  let remaining = 2048
  const scan = async (pos: number, end: number, level: number): Promise<void> => {
    while (pos + 8 <= end && remaining-- > 0) {
      const header = new DataView(await blob.slice(pos, Math.min(pos + 28, end)).arrayBuffer())
      const tag = (off: number) => String.fromCharCode(...new Uint8Array(header.buffer, off, 4))
      const large = header.getUint32(0) === 1
      const head = large ? 16 : 8
      if (pos + head > end) return
      const size = large ? Number(header.getBigUint64(8)) : header.getUint32(0) || end - pos
      if (!Number.isSafeInteger(size) || size < head || size > end - pos) return
      if (tag(4) === levels[level]) {
        if (level < 3) await scan(pos + head, pos + size, level + 1)
        else if (size >= head + 12) tracks.add(tag(head + 8))
      }
      if (tracks.has('vide') && tracks.has('soun')) return
      pos += size
    }
  }
  await scan(0, blob.size, 0)
  if (!tracks.has('vide') || !tracks.has('soun')) throw new Error('未检测到完整的音视频双轨')
}

export async function receiveMp4(plan: Direct, signal: AbortSignal, report: (bytes: number) => void): Promise<Blob> {
  let error = '当前网络无法直连视频源'
  for (const url of plan.urls) {
    signal.throwIfAborted()
    const controller = new AbortController()
    const cancel = () => controller.abort()
    signal.addEventListener('abort', cancel, { once: true })
    let timer = setTimeout(cancel, 20000)
    try {
      const response = await fetch(url, {
        signal: controller.signal, mode: 'cors', credentials: 'omit',
        referrerPolicy: 'no-referrer', cache: 'no-store'
      })
      if (!response.ok || !response.body) throw new Error('视频源暂不可用')
      const length = Number(response.headers.get('content-length'))
      if (length && length !== plan.size) throw new Error('视频源长度不匹配')
      let received = 0
      let last = 0
      const stream = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, sink) {
          received += chunk.byteLength
          if (received > plan.size) throw new Error('收到的数据超过视频大小')
          const now = Date.now()
          if (now - last >= 150 || received === plan.size) {
            clearTimeout(timer)
            timer = setTimeout(cancel, 20000)
            report(received)
            last = now
          }
          sink.enqueue(chunk)
        }
      }))
      const blob = await new Response(stream, { headers: { 'Content-Type': 'video/mp4' } }).blob()
      if (blob.size !== plan.size) throw new Error('下载不完整')
      await verifyMp4(blob)
      signal.throwIfAborted()
      return blob
    } catch (e) {
      signal.throwIfAborted()
      if (e instanceof Error && !(e instanceof TypeError)) error = controller.signal.aborted ? '视频源响应超时' : e.message
    } finally {
      clearTimeout(timer)
      signal.removeEventListener('abort', cancel)
      controller.abort()
    }
  }
  throw new Error(error + '，请重试或使用 Windows 本机版')
}
