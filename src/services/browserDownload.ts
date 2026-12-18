import type { MuxPlan } from './mux'
import api from './api'
import { openMp4, type Direct } from './mp4Stream'
import workerScript from './save.worker.js?worker&url'

type BrowserPlan = Direct | MuxPlan
type Plan = ((Direct | Extract<MuxPlan, { mode: 'mux' }>) & { receipt?: string; relayBusy?: boolean }) | { mode: 'native' } | { mode: 'alternative'; qn: number }

export async function requestDownload(url: string, qn: number, format: string, nameFormat: string, signal?: AbortSignal, separate = false, intent: 'save' | 'copy' = 'save'): Promise<Plan> {
  const result = await api.post('/api/bilibili/local-download', { url, qn, format, nameFormat, intent, relay: intent === 'save', browserMux: separate ? 'only' : true }, { signal, timeout: 45000 })
  return result.data.data
}

export function finishDownload(receipt: string, completed: boolean) {
  void api.post('/api/bilibili/save-result', { receipt, completed }, { timeout: 5000 }).catch(() => {})
}

// 独立的下载路径，不接管页面、登录、API 或站内其他资源。
async function activeWorker() {
  const script = new URL(workerScript, location.href)
  const scope = new URL('./qy-save/', script)
  const registration = await navigator.serviceWorker.register(script, { scope: scope.href, type: 'module' })
  const worker = registration.installing || registration.waiting || registration.active
  if (!worker) throw new Error('下载组件不可用')
  if (worker.state !== 'activated') {
    await new Promise<void>((resolve, reject) => {
      const end = (ok: boolean) => {
        clearTimeout(timeout)
        worker.removeEventListener('statechange', changed)
        if (ok) resolve()
        else reject(new Error('下载组件启动失败'))
      }
      const changed = () => {
        if (worker.state === 'activated') end(true)
        else if (worker.state === 'redundant') end(false)
      }
      const timeout = setTimeout(() => end(false), 7000)
      worker.addEventListener('statechange', changed)
      changed()
    })
  }
  return { worker, scope }
}

// 返回 false 只表示浏览器尚未接手。已发起的下载失败或被取消时禁止自动重复保存。
export async function saveInBrowser(plan: BrowserPlan, signal: AbortSignal, started: () => void, notifyRelay?: () => void): Promise<number | false> {
  if (!globalThis.isSecureContext || !globalThis.navigator?.serviceWorker) return false
  const active = await activeWorker().catch(() => null)
  signal.throwIfAborted()
  if (!active) return false
  const { worker, scope } = active
  return new Promise<number | false>((resolve, reject) => {
    const channel = new MessageChannel()
    const port = channel.port1
    const frame = document.createElement('iframe')
    frame.hidden = true
    frame.title = '浏览器保存视频'
    let claimed = false
    const close = () => {
      clearTimeout(timer)
      signal.removeEventListener('abort', cancel)
      port.close()
      frame.remove()
    }
    const cancel = () => {
      port.postMessage('abort')
      close()
      reject(new DOMException('已取消', 'AbortError'))
    }
    let timer = setTimeout(() => {
      port.postMessage('abort')
      close()
      resolve(false)
    }, 10000)
    const watch = () => {
      clearTimeout(timer)
      timer = setTimeout(() => {
        port.postMessage('abort')
        close()
        reject(new Error('浏览器下载组件已失去响应，请先检查下载记录再重试'))
      }, 90000)
    }
    signal.addEventListener('abort', cancel, { once: true })
    port.onmessage = ({ data }) => {
      switch (data.state) {
        case 'ready':
          if (!data.path?.startsWith(scope.pathname)) return
          frame.src = data.path
          document.body.appendChild(frame)
          break
        case 'claimed':
          claimed = true
          watch()
          break
        case 'alive':
          if (claimed) watch()
          break
        case 'relay':
          notifyRelay?.()
          break
        case 'streaming':
          started()
          break
        case 'done':
          close()
          resolve(plan.mode === 'direct' ? plan.size : data.bytes)
          break
        case 'cancelled':
          close()
          reject(new DOMException('已取消', 'AbortError'))
          break
        default:
          close()
          if (claimed) reject(new Error(data.message || '浏览器下载中断，请重试'))
          else resolve(false)
      }
    }
    // Pinia 内的响应式对象不能直接经 MessageChannel 传送。
    const copy = plan.mode === 'direct' ? { ...plan, urls: [...plan.urls] }
      : plan.mode === 'files' ? { ...plan, files: [...plan.files] }
      : { ...plan, audio: [...plan.audio], video: [...plan.video] }
    worker.postMessage({ plan: copy }, [channel.port2])
  })
}

export async function receiveMp4(plan: BrowserPlan, signal: AbortSignal, report: (bytes: number) => void, notifyRelay?: () => void): Promise<Blob> {
  const limit = 256 * 1024 * 1024
  if (plan.mode === 'direct' && (!Number.isSafeInteger(plan.size) || plan.size <= 0 || plan.size > limit)) {
    throw new Error('兼容下载仅支持大小已知且不超过 256 MB 的文件，请换用支持流式保存的浏览器或 Windows 本机版')
  }
  const stream = plan.mode === 'direct'
    ? await openMp4(plan, signal, report, () => {}, notifyRelay)
    : await (await import('./mux')).openMux(plan, signal, report, () => {}, limit, notifyRelay)
  return new Response(stream, { headers: { 'Content-Type': 'video/mp4' } }).blob()
}
