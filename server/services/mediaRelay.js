const { randomBytes } = require('node:crypto')
const { once } = require('node:events')
const { setTimeout: sleep } = require('node:timers/promises')
const { ipKeyGenerator } = require('express-rate-limit')
const { BILIBILI_HEADERS } = require('../helpers/bilibili')
const { createBudget } = require('./relayBudget')

const GB = 1_000_000_000
const MAX_TRACK = 16 * 1024 ** 3
const fail = status => Object.assign(new Error('中转失败'), { status })
function mediaUrl(value) {
  try {
    const u = new URL(value)
    return u.protocol === 'https:' && !u.username && !u.password && !u.port &&
      /\.(bilivideo\.com|bilivideo\.cn|akamaized\.net)$/.test(u.hostname)
  } catch { return false }
}

function parseRange(value) {
  const m = /^bytes=(\d{1,11})-(\d{0,11})$/.exec(value || 'bytes=0-')
  if (!m) throw fail(416)
  const start = Number(m[1]), end = m[2] ? Number(m[2]) : MAX_TRACK - 1
  if (start > end || end >= MAX_TRACK) throw fail(416)
  return { start, end, header: value || 'bytes=0-' }
}

// 不透传上游响应头或错误正文。严格校验实际范围，防止把登录页或不完整内容保存成视频。
function verify(response, range, expected) {
  const header = key => response.headers.get(key)
  if (![200, 206].includes(response.status) || !response.body ||
      !/^(video\/mp4|audio\/mp4|application\/octet-stream)(;|$)/i.test(header('content-type')) ||
      ![null, 'identity'].includes(header('content-encoding'))) throw fail(502)
  const length = Number(header('content-length'))
  let total = length
  if (response.status === 206) {
    const m = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(header('content-range'))
    if (!m || Number(m[1]) !== range.start || Number(m[2]) !== Math.min(range.end, Number(m[3]) - 1) ||
        Number(m[2]) - range.start + 1 !== length) throw fail(502)
    total = Number(m[3])
  } else if (range.start || range.end < length - 1) throw fail(502)
  if (!Number.isSafeInteger(length) || length < 1 || !Number.isSafeInteger(total) ||
      total > MAX_TRACK || (expected && expected !== total)) throw fail(502)
  return { total, length }
}

function createMediaRelay({ origin, budget, speed = 1024 ** 2, now = Date.now, request = fetch }) {
  if (!origin || !Number.isSafeInteger(speed) || speed < 1) throw new Error('无效的中转配置')
  const tickets = new Map()
  const active = new Map()
  function issue(req, plan, page) {
    if (req.get('origin') !== origin || plan.desktop || !['direct', 'mux'].includes(plan.mode) ||
        !/^https:\/\/www\.bilibili\.com\/(video\/BV[A-Za-z0-9]{10}|bangumi\/play\/ep\d+)$/.test(page)) return plan
    for (const [id, job] of tickets) {
      if (job.expires <= now() && !job.streams) tickets.delete(id)
    }
    if (tickets.size >= 512) return { ...plan, relayBusy: true }
    const tracks = plan.mode === 'mux' ? { video: plan.video, audio: plan.audio } : { file: plan.urls }
    const key = randomBytes(24).toString('hex')
    tickets.set(key, {
      ip: ipKeyGenerator(req.ip), page, tracks, streams: 0, calls: 0, next: 0,
      expires: now() + 10 * 60000, deadline: now() + 2 * 3600000,
      sizes: { file: plan.size }, sent: { file: 0, audio: 0, video: 0 },
    })
    return { ...plan, relayToken: key }
  }

  async function serve(req, res) {
    res.set({ 'Cache-Control': 'private, no-store, no-transform', 'X-Content-Type-Options': 'nosniff',
      'Cross-Origin-Resource-Policy': 'same-origin', 'X-Accel-Buffering': 'no' })
    const controller = new AbortController()
    const { signal } = controller
    let timer, job
    const abort = () => controller.abort()
    const arm = ms => { clearTimeout(timer); timer = setTimeout(abort, ms) }
    res.once('close', abort)
    const ip = ipKeyGenerator(req.ip)
    try {
      const ticket = tickets.get(req.get('x-qy-relay'))
      if (req.get('x-qy-status') !== '403' || req.get('origin') !== origin || (req.get('sec-fetch-site') && req.get('sec-fetch-site') !== 'same-origin') ||
          !ticket || ticket.ip !== ip || ticket.expires <= now()) throw fail(403)
      const track = req.get('x-qy-track')
      const index = req.get('x-qy-source')
      if (!Object.hasOwn(ticket.tracks, track) || !/^[0-3]$/.test(index)) throw fail(400)
      const source = ticket.tracks[track][Number(index)]
      if (!mediaUrl(source)) throw fail(403)
      const range = parseRange(req.get('range'))
      if (!budget.available()) throw fail(509)
      // 两条 DASH 轨及文件尾部小范围请求共享同一任务槽位和限速。
      if ((active.has(ip) ? active.get(ip) !== ticket : active.size >= 3) ||
          ticket.streams >= 4 || ticket.calls >= 4096) throw fail(429)
      job = ticket
      active.set(ip, job)
      job.streams++
      job.calls++
      job.expires = job.deadline
      // 访客与服务器的 CDN 出口可能不同。403 只作切换信号，授权由服务端签发的 IP 绑定凭证和额度决定。
      const headers = { 'user-agent': BILIBILI_HEADERS['User-Agent'], 'accept-encoding': 'identity' }
      arm(15000)
      const upstream = await request(source, {
        headers: { ...headers, referer: job.page, range: range.header }, signal, redirect: 'error',
      })
      const { total, length } = verify(upstream, range, job.sizes[track])
      if (length > budget.available()) throw fail(509)
      job.sizes[track] = total
      if (job.sent[track] + length > total * 2 + 1024 ** 2) throw fail(429)
      if (req.get('range')) {
        res.status(206).set('Content-Range', 'bytes ' + range.start + '-' + (range.start + length - 1) + '/' + total)
      }
      res.set({ 'Content-Type': 'application/octet-stream', 'Accept-Ranges': 'bytes', 'Content-Length': String(length) })
      let sent = 0
      arm(30000)
      for await (const data of upstream.body) {
        if (!data.byteLength) continue
        if (sent + data.byteLength > length) throw fail(502)
        for (let offset = 0; offset < data.byteLength; offset += 65536) {
          const chunk = data.subarray(offset, offset + 65536)
          const start = Math.max(now(), job.next)
          job.next = start + chunk.length * 1000 / speed
          const wait = start - now()
          if (wait > 0) await sleep(wait, undefined, { signal })
          signal.throwIfAborted()
          if (job.sent[track] + chunk.length > total * 2 + 1024 ** 2) throw fail(429)
          if (!budget.charge(chunk.length)) throw fail(509)
          sent += chunk.length
          job.sent[track] += chunk.length
          if (!res.write(chunk)) await once(res, 'drain', { signal })
          arm(30000)
        }
      }
      if (sent !== length) throw fail(502)
      res.end()
    } catch (error) {
      if (res.headersSent || res.destroyed) res.destroy()
      else {
        res.removeHeader('Content-Length')
        res.removeHeader('Content-Range')
        res.status(error.status || 502).end()
      }
    } finally {
      abort()
      clearTimeout(timer)
      res.off('close', abort)
      if (job && --job.streams === 0) {
        active.delete(ip)
        budget.flush()
      }
    }
  }
  // 由下载计划的完成回执释放。进行中的请求持有自己的引用，直到 finally 结算。
  function release(req, key) {
    const job = tickets.get(key)
    if (job && job.ip === ipKeyGenerator(req.ip)) tickets.delete(key)
  }
  return { issue, serve, release }
}

function fromEnvironment(env) {
  if (env.QY_RELAY !== '1') return null
  const limit = Number(env.QY_RELAY_GB || 1000) * GB
  return createMediaRelay({
    origin: env.CORS_ORIGIN,
    speed: Number(env.QY_RELAY_KIB || 1024) * 1024,
    budget: createBudget({ file: env.QY_RELAY_LEDGER, limit, warn: Math.floor(limit * 0.9) }),
  })
}
module.exports = { createMediaRelay, fromEnvironment }
