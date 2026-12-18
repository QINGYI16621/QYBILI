const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const vm = require('node:vm')
const { once } = require('node:events')
const SessionStore = require('../server/sessionStore')

test('会话写入顺序固定，关停前刷新未到期的保存，不在目标目录遗留临时文件', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qy-session-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const dest = path.join(dir, 'state.json')
  const link = path.join(dir, 'sessions.json')
  const linked = process.platform !== 'win32'
  if (linked) fs.symlinkSync(dest, link)
  const store = new SessionStore(linked ? link : dest)
  const entry = { createdAt: Date.now() }
  store.set('old', entry)
  const first = store.flush()
  store.delete('old')
  store.set('new', entry)
  await Promise.all([first, store.flush()])
  assert.deepEqual(JSON.parse(fs.readFileSync(dest)), { new: entry })
  if (linked) assert.ok(fs.lstatSync(link).isSymbolicLink())
  assert.equal(fs.readdirSync(dir).filter(n => n.endsWith('.tmp')).length, 0)
})

test('日志空间不足不抛到进程，限制记录量，写入失败后冷却', async () => {
  let save, attempts = 0, visits = 0, size, failure
  const mock = {
    existsSync: () => false, readdirSync: () => [], mkdirSync() {},
    promises: {
      readdir: async () => [],
      writeFile: async (_, data) => {
        attempts++
        size = JSON.parse(data)
        throw Object.assign(Error(), { code: 'ENOSPC' })
      },
      unlink: async () => {}
    }
  }
  const env = { __dirname: 'memory', require: n => n === 'fs' ? mock : require(n),
    Buffer, module: {}, console: { warn: (_, code) => { failure = code } },
    setTimeout: f => { save = f; return 1 } }
  vm.runInNewContext(fs.readFileSync('server/analytics.js', 'utf8'), env)
  const stats = env.module.exports
  const track = stats.accessLogger(new Map())
  const req = { method: 'POST', headers: {}, ip: '192.0.2.1', path: '/api/parse' }
  for (let i = 0; i < 1400; i++) track(req, {}, () => visits++)
  stats.logDownload(req, { title: 'test' }, new Map())
  await save()
  assert.equal(failure, 'ENOSPC')
  assert.equal(size.downloadCount, 1)
  assert.equal(size.pageViews, 1400)
  assert.equal(size.visits.length, 1200)
  track(req, {}, () => visits++)
  assert.equal(visits, 1401)
  assert.equal(attempts, 1)
})

test('下载计数仅接受一次成功回执，复制、取消和重复回执均不计入', async t => {
  const express = require('express')
  const axios = require('axios')
  const createDownloadRoutes = require('../server/routes/download')
  const app = express()
  const saved = []
  app.use(express.json(), createDownloadRoutes({ loginSessions: new Map(), logDownload: (_, data) => saved.push(data) }))
  const server = app.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => server.close())
  const base = 'http://127.0.0.1:' + server.address().port + '/bilibili/'
  const post = (what, body) => fetch(base + what, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body)
  }).then(r => r.json())
  const url = 'BV17x411w7KC'
  t.mock.method(axios, 'get', async path => ({ data: { code: 0, data: path.endsWith('/view')
    ? { bvid: url, title: 'movie', cid: 1, duration: 5 }
    : { quality: 80, timelength: 5000, durl: [{ length: 5000, size: 200, url: 'https://test.bilivideo.com/movie.mp4' }] }
  } }))
  const copy = await post('local-download', { url, intent: 'copy' })
  assert.equal(copy.data.receipt, undefined)
  for (const completed of [false, true]) {
    const { data } = await post('local-download', { url, intent: 'save' })
    assert.ok(data.receipt)
    assert.equal(saved.length, 0)
    await post('save-result', { receipt: data.receipt, completed })
    await post('save-result', { receipt: data.receipt, completed: true })
  }
  assert.equal(saved.length, 1)
  assert.equal(saved[0].title, 'movie')
  require('../server/services/bilibiliService').progressTracker?.destroy?.()
})
