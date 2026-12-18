import { openMux } from './mux'
import { attachmentHeaders, openMp4 } from './mp4Stream'

// 只接收同源页面的一次性下载任务。媒体地址留在内存中，不写入导航 URL 或缓存。
const jobs = new Map()
self.addEventListener('install', event => event.waitUntil(self.skipWaiting()))
self.addEventListener('message', event => {
  const port = event.ports[0]
  const plan = event.data?.plan
  if (!port || event.origin !== self.location.origin || typeof plan?.fileName !== 'string') return
  const valid = (plan.mode === 'direct' && Array.isArray(plan.urls) && Number.isSafeInteger(plan.size) && plan.size > 0)
    || (plan.mode === 'mux' && Array.isArray(plan.video) && Array.isArray(plan.audio)
        && [plan.video, plan.audio].every(list => list.length && list.every(url => typeof url === 'string'))
        && Number.isFinite(plan.duration) && plan.duration > 0)
    || (plan.mode === 'files' && Array.isArray(plan.files) && plan.files.length === 2 && plan.files.every(f => f instanceof Blob))
  if (!valid) return
  const path = new URL(crypto.randomUUID(), self.registration.scope).pathname
  const controller = new AbortController()
  const timer = setTimeout(() => {
    jobs.delete(path)
    port.postMessage({ state: 'unavailable' })
    port.close()
  }, 12000)
  const job = { port, plan, controller, timer }
  jobs.set(path, job)
  port.onmessage = ({data}) => {
    if (data === 'abort') {
      clearTimeout(timer)
      jobs.delete(path)
      controller.abort()
    }
  }
  port.postMessage({ state: 'ready', path })
})

self.addEventListener('fetch', event => {
  const url = new URL(event.request.url)
  if (url.origin !== self.location.origin || !url.href.startsWith(self.registration.scope)) return
  const job = jobs.get(url.pathname)
  if (!job || event.request.method !== 'GET' || event.request.mode !== 'navigate') {
    event.respondWith(new Response(null, { status: 404 }))
    return
  }
  jobs.delete(url.pathname)
  const { port, plan, controller, timer } = job
  clearTimeout(timer)
  port.postMessage({ state: 'claimed' })
  let resolve
  event.waitUntil(new Promise(done => { resolve = done }))
  const pulse = setInterval(() => port.postMessage({ state: 'alive' }), 10000)
  let finished = false
  const finish = (state, message, bytes) => {
    if (finished) return
    finished = true
    clearInterval(pulse)
    port.postMessage({ state, message, bytes })
    port.close()
    resolve()
  }
  controller.signal.addEventListener('abort', () => finish('cancelled'), { once: true })
  event.respondWith((async () => {
    try {
      const notify = () => port.postMessage({ state: 'relay' })
      const stream = plan.mode === 'direct'
        ? await openMp4(plan, controller.signal, () => {}, finish, notify)
        : await openMux(plan, controller.signal, () => {}, finish, Infinity, notify)
      port.postMessage({ state: 'streaming' })
      return new Response(stream, { headers: attachmentHeaders(plan) })
    } catch (err) {
      finish(controller.signal.aborted ? 'cancelled' : 'error', err.message)
      return new Response(null, { status: 502 })
    }
  })())
})
