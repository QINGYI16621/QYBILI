const { test } = require('node:test')
const assert = require('node:assert/strict')
const { once } = require('node:events')
const { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const express = require('express')
const { createBudget } = require('../server/services/relayBudget')
const { createMediaRelay, fromEnvironment } = require('../server/services/mediaRelay')

const origin = 'https://example.org'
const page = 'https://www.bilibili.com/video/BV1Wv4y1P7xi'
const cdn = 'https://test.bilivideo.com/'
const plan = { mode: 'mux', video: [cdn + 'v'], audio: [cdn + 'a'] }
function budgetFor(t, overrides = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'qy-meter-'))
  t.after(() => rmSync(dir, { force: true, recursive: true }))
  const file = join(dir, 'traffic.json')
  const config = { file, limit: 1000, warn: 900, ...overrides }
  return { dir, file, config, budget: createBudget(config) }
}

test('月流量跨重启保留、预警、封顶、北京时间跨月重置及损坏时停用', t => {
  let now = Date.parse('2026-12-31T15:59:59Z')
  const events = []
  const { file, budget, config } = budgetFor(t, { now: () => now, log: msg => events.push(msg) })
  assert.equal(budget.charge(890), true)
  assert.equal(events.length, 0)
  budget.flush()
  const next = createBudget(config)
  assert.equal(next.available(), 110)
  assert.equal(next.charge(10), true)
  assert.equal(events.length, 1)
  assert.equal(next.charge(101), false)
  assert.equal(next.charge(100), true)
  assert.equal(next.charge(1), false)
  assert.equal(createBudget(config).available(), 0)
  now += 1000
  assert.equal(next.available(), 1000)
  assert.equal(JSON.parse(readFileSync(file)).month, '2027-01')
  writeFileSync(file, 'broken')
  assert.equal(createBudget(config).charge(1), false)
  assert.equal(fromEnvironment({}), null)
})

async function fixture(t, request, options = {}) {
  const meter = budgetFor(t, { limit: 1e6, warn: 9e5, ...options })
  const relay = createMediaRelay({ origin, request, budget: meter.budget, speed: 1024 ** 3, now: options.now })
  const app = express()
  app.set('trust proxy', 1)
  app.post('/api/media-relay', relay.serve)
  const server = app.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { server.closeAllConnections(); server.close() })
  const issue = (ip = '192.0.2.1', media = plan) => relay.issue({ ip, get: () => origin }, media, page).relayToken
  const post = (key, headers = {}, signal) => fetch('http://127.0.0.1:' + server.address().port + '/api/media-relay', {
    method: 'POST', signal, headers: {
      origin, 'X-Forwarded-For': '192.0.2.1', 'X-QY-Track': 'video', 'X-QY-Relay': key, 'X-QY-Status': '403',
      'X-QY-Source': '0', ...headers,
    },
  })
  return { ...meter, issue, post }
}
const response = (data = 'test', extra = {}) => new Response(data, {
  status: 206, headers: { 'Content-Type': 'video/mp4', 'Content-Length': '4', 'Content-Range': 'bytes 0-3/4', ...extra },
})

test('仅接受已签发、同源、同 IP 的轨道和单一 Range，拒绝未知地址及过期凭证', async t => {
  let now = Date.now()
  let calls = 0
  const { issue, post } = await fixture(t, () => { calls++; return response() }, { now: () => now })
  const id = issue()
  assert.equal((await post('fake')).status, 403)
  for (const headers of [{ origin: 'https://evil.example' }, { 'X-Forwarded-For': '192.0.2.2' },
    { 'X-QY-Status': '500' }, { 'X-QY-Track': '__proto__' }, { 'X-QY-Source': 2 }, { range: 'bytes=0-1,4-6' },
    { range: 'bytes=3-1' }, { 'Sec-Fetch-Site': 'cross-site' }]) {
    assert.ok((await post(id, headers)).status >= 400)
  }
  assert.equal((await post(issue(undefined, { ...plan, video: ['https://localhost/'] }))).status, 403)
  now += 601000
  assert.equal((await post(id)).status, 403)
  assert.equal(calls, 0)
})

test('原样流式转发范围，只持久化字节数，拒绝超额、错误类型和错位内容', async t => {
  const upstream = []
  const { post, issue, dir, file, budget } = await fixture(t, async (url, options) => {
    upstream.push([url, options])
    if (upstream.length === 1) return response('bad!', { 'Content-Type': 'text/html' })
    if (upstream.length === 2) return response('bad!', { 'Content-Range': 'bytes 1-4/6' })
    return response('data', { 'Content-Range': 'bytes 0-3/8' })
  }, { limit: 7, warn: 6 })
  const id = issue()
  const get = () => post(id, { range: 'bytes=0-3', cookie: 'secret=local', authorization: 'discard' })
  assert.equal((await get()).status, 502)
  assert.equal((await get()).status, 502)
  const r = await get()
  assert.equal(r.status, 206)
  assert.match(r.headers.get('cache-control'), /no-store/)
  assert.equal(r.headers.get('content-range'), 'bytes 0-3/8')
  assert.equal(await r.text(), 'data')
  assert.equal(budget.available(), 3)
  assert.equal((await get()).status, 509)
  for (const [url, init] of upstream) {
    assert.equal(url, cdn + 'v')
    assert.equal(init.redirect, 'error')
    assert.equal(init.headers.referer, page)
    assert.equal(init.headers.cookie, undefined)
    assert.equal(init.headers.authorization, undefined)
  }
  assert.deepEqual(readdirSync(dir), ['traffic.json'])
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(file))), ['month', 'bytes'])
  assert.equal(JSON.parse(readFileSync(file)).bytes, 4)
})

test('并发按任务计数，双轨共用槽位，全站 3 个、每 IP 1 个，取消释放上游', { timeout: 6000 }, async t => {
  let cancelled = 0
  const { issue, post } = await fixture(t, async (_, { signal }) => {
    return response(new ReadableStream({
      start(c) {
        c.enqueue(new Uint8Array([1]))
        signal.addEventListener('abort', () => { cancelled++; c.error(signal.reason) })
      },
    }))
  })
  const controller = new AbortController()
  const headers = n => ({ 'X-Forwarded-For': '192.0.2.' + n })
  const id = issue()
  const open = (key, h) => post(key, h, controller.signal).then(r => assert.equal(r.status, 200))
  await open(id, {})
  await open(id, { 'X-QY-Track': 'audio' })
  assert.equal((await post(issue())).status, 429)
  await open(issue('192.0.2.2'), headers(2))
  await open(issue('192.0.2.3'), headers(3))
  assert.equal((await post(issue('192.0.2.4'), headers(4))).status, 429)
  controller.abort()
  for (let i = 0; i < 100 && cancelled !== 4; i++) await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(cancelled, 4)
})

test('中转满员可提示，回执只能释放同一来源 IP 的名额', () => {
  const relay = createMediaRelay({ origin, budget: {} })
  const req = { ip: '192.0.2.1', get: () => origin }
  const issue = () => relay.issue(req, plan, page)
  const keys = Array.from({ length: 512 }, () => issue().relayToken)
  assert.equal(new Set(keys).size, 512)
  assert.equal(issue().relayBusy, true)
  relay.release({ ip: '192.0.2.2' }, keys[0])
  assert.equal(issue().relayBusy, true)
  relay.release(req, keys[0])
  assert.ok(issue().relayToken)
})
