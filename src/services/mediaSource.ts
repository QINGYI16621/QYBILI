export function isMediaUrl(value: string) {
  try {
    const url = new URL(value)
    return url.protocol === 'https:' && !url.username && !url.password && !url.port &&
      /(^|\.)(bilivideo\.com|bilivideo\.cn|akamaized\.net)$/.test(url.hostname)
  } catch { return false }
}

export class RelayError extends Error {
  readonly status: number
  constructor(status: number) {
    super(status === 509 ? '本月中转额度已用完或不足，仍可使用直连画质'
      : status === 429 ? '中转任务已满，请稍后重试或换直连画质'
      : status === 403 ? '中转凭证无效或已过期，请重新获取'
      : '视频源中转失败，请稍后重试或换直连画质')
    this.status = status
  }
}

// 先用尽直连备选。仅可读的 HTTP 403 触发回退，取消、超时、CORS 错误均不触发。
// 中转请求只带凭证、轨道及序号，浏览器无法指定服务端的目标 URL。
export function* mediaAttempts(urls: string[], track: 'file' | 'video' | 'audio',
  token: string | undefined, notify?: () => void) {
  const denied = new Set<number>()
  for (const [index, url] of urls.entries()) {
    if (!isMediaUrl(url)) continue
    // 部分分轨节点接受指定起止位置的请求，却拒绝开放范围。完整 MP4 保持流式读取。
    const media = new URL(url)
    const bounded = track !== 'file' && /\.m4s$/i.test(media.pathname)
      && /(^|\.)bilivideo\.(com|cn)$/.test(media.hostname)
    let unsupported = false
    const fetchFn: typeof fetch = async (input, init) => {
      const response = await fetch(input, init)
      if (response.status === 403) denied.add(index)
      if (bounded && (response.status === 200 || (response.status === 206 && !response.headers.has('Content-Range')))) {
        unsupported = true
      }
      return response
    }
    yield { url, fetchFn, relayed: false, bounded }
    // 跨域未公开 Content-Range 或节点忽略 Range 时，交给浏览器的普通流式读取器。
    if (unsupported) yield { url, fetchFn, relayed: false, bounded: false }
  }
  if (!token || !denied.size) return
  notify?.()
  for (const index of denied) {
    const fetchFn: typeof fetch = async (_input, init) => {
      const range = new Headers(init?.headers).get('range')
      const response = await fetch('/api/media-relay', {
        method: 'POST', mode: 'same-origin', credentials: 'omit', redirect: 'error',
        cache: 'no-store', signal: init?.signal,
        headers: {
          'X-QY-Relay': token, 'X-QY-Track': track, 'X-QY-Source': String(index), 'X-QY-Status': '403',
          ...(range ? { Range: range } : {}),
        },
      })
      if (!response.ok) {
        await response.body?.cancel()
        throw new RelayError(response.status)
      }
      return response
    }
    yield { url: urls[index]!, fetchFn, relayed: true }
  }
}
