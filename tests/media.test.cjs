const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const http = require('node:http')
const { spawnSync, execFileSync } = require('node:child_process')
const { once } = require('node:events')
const { setTimeout: delay } = require('node:timers/promises')
const service = require('../server/services/bilibiliService')
const app = require('../server/index')
app.locals.desktop = true
const hasFFmpeg = spawnSync('ffmpeg', ['-version'], { windowsHide: true }).status === 0
const ffmpeg = (...args) => execFileSync('ffmpeg', ['-v', 'error', '-nostdin', ...args], { windowsHide: true })

test('同名任务并发、MP4 双轨、MP3 音轨、重下和临时文件回收', {
  skip: hasFFmpeg ? false : '需要 FFmpeg', timeout: 30000
}, async t => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'qybili-test-'))
  const original = service.downloadDir
  service.downloadDir = folder
  const source = http.createServer((req, res) => {
    if (req.url === '/broken') {
      res.writeHead(200, { 'Content-Length': 100 })
      res.end('x')
      res.socket?.destroy()
      return
    }
    const data = fs.readFileSync(path.join(folder, req.url === '/audio' ? 'a.m4a' : 'v.mp4'))
    res.writeHead(200, { 'Content-Length': data.length })
    res.end(data)
  })
  source.listen(0, '127.0.0.1')
  const server = app.listen(0, '127.0.0.1')
  t.after(() => {
    source.close()
    server.close()
    service.downloadDir = original
    service.progressTracker.destroy()
    fs.rmSync(folder, { recursive: true, force: true, maxRetries: 3 })
  })
  await Promise.all([once(server, 'listening'), once(source, 'listening')])
  const base = 'http://127.0.0.1:' + server.address().port
  const upstream = 'http://127.0.0.1:' + source.address().port
  ffmpeg('-f', 'lavfi', '-i', 'color=c=blue:s=160x90:d=0.6', '-c:v', 'mpeg4', path.join(folder, 'v.mp4'))
  ffmpeg('-f', 'lavfi', '-i', 'sine=frequency=440:duration=0.6', '-c:a', 'aac', path.join(folder, 'a.m4a'))
  const links = { videoUrl: upstream + '/video', audioUrl: upstream + '/audio', title: '测试 100%', quality: '360P', qn: 16 }
  t.mock.method(service, 'getDirectLinks', async () => links)
  const submit = async format => {
    const response = await fetch(base + '/api/bilibili/download-task', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url: 'av170001', format })
    })
    assert.equal(response.status, 200)
    const { taskId } = await response.json()
    for (let i = 0; i < 120; i++) {
      const { data } = await (await fetch(base + '/api/download-progress/' + taskId)).json()
      if (data.status === 'error') assert.fail(data.error)
      if (data.status === 'completed') {
        assert.ok(!data.filePath)
        assert.equal(data.qn, format === 'mp3' ? null : 16)
        assert.ok(data.fileName.endsWith('.' + format))
        assert.ok(Number(data.totalMB) > 0)
        return data.downloadUrl
      }
      await delay(100)
    }
    assert.fail('下载超时')
  }
  const paths = await Promise.all(['mp4', 'mp4', 'mp3'].map(submit))
  assert.equal(new Set(paths).size, 3)
  for (const [i, uri] of paths.entries()) {
    const res = await fetch(base + uri)
    assert.equal(res.status, 200)
    assert.match(res.headers.get('content-disposition'), /attachment/)
    const file = path.join(folder, 'result' + i)
    fs.writeFileSync(file, Buffer.from(await res.arrayBuffer()))
    const maps = i < 2 ? ['-map', '0:v', '-map', '0:a'] : ['-map', '0:a']
    ffmpeg('-i', file, ...maps, '-f', 'null', '-')
    if (i === 2) assert.equal(fs.readFileSync(file).subarray(0, 3).toString(), 'ID3')
    const retry = await fetch(base + uri, { headers: { range: 'bytes=0-19' } })
    assert.equal(retry.status, 206)
    assert.equal((await retry.arrayBuffer()).byteLength, 20)
  }
  const count = () => fs.readdirSync(folder).filter(f => f.startsWith('qy-')).length
  assert.equal(count(), 3)
  const direct = await fetch(base + '/api/bilibili/download?url=av170001&format=mp4')
  assert.equal(direct.status, 200)
  await direct.arrayBuffer()
  links.audioBackups = [links.audioUrl]
  links.audioUrl = upstream + '/broken'
  const fallback = await service.downloadWithQualityAsync('av170001', 16, null, 'mp3')
  assert.ok(fallback.size > 0)
  fallback.dispose()
  links.videoUrl = upstream + '/broken'
  await assert.rejects(service.downloadWithQualityAsync('av170001'))
  for (let i = 0; i < 50 && count() !== 3; i++) await delay(50)
  assert.equal(service.activeDownloads.size, 0)
  assert.equal(count(), 3)
})
