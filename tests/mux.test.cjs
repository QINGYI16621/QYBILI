const { before, after, test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const { spawnSync, execFileSync } = require('node:child_process')
const hasFFmpeg = spawnSync('ffmpeg', ['-version'], { windowsHide: true }).status === 0
const ffmpeg = (...args) => execFileSync('ffmpeg', ['-v', 'error', '-nostdin', ...args], { windowsHide: true })
const options = { skip: hasFFmpeg ? false : '需要 FFmpeg', timeout: 20000 }

let vite, dir, openMux, video, audio
before(async () => {
  const { createServer } = await import('vite')
  vite = await createServer({ server: { middlewareMode: true, hmr: false, watch: null }, optimizeDeps: { noDiscovery: true } })
  ;({ openMux } = await vite.ssrLoadModule('/src/services/mux.ts'))
  if (!hasFFmpeg) return
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qybili-mux-'))
  const make = (name, filter, args) => {
    const file = path.join(dir, name)
    ffmpeg('-f', 'lavfi', '-i', filter, ...args, '-movflags', '+dash+frag_keyframe+empty_moov+default_base_moof', '-f', 'mp4', file)
    return new File([fs.readFileSync(file)], name)
  }
  video = make('video.m4s', 'testsrc2=size=640x360:rate=25:duration=3', ['-c:v', 'libx264', '-preset', 'ultrafast', '-g', '25', '-bf', '2'])
  audio = make('audio.m4s', 'sine=frequency=440:sample_rate=48000:duration=3', ['-c:a', 'aac'])
})
after(async () => {
  if (dir) fs.rmSync(dir, { recursive: true, force: true })
  await vite?.close()
})
const signal = () => new AbortController().signal
const noop = () => {}
const url = 'https://test.bilivideo.com/'
const plan = { mode: 'mux', video: [url + 'blocked', url + 'v'], audio: [url + 'a'], duration: 3, fileName: 'out.mp4', qn: 80 }

test('浏览器合并本地分轨不请求网络，输出包含全部画面和可解码的非静音 AAC', options, async t => {
  const calls = t.mock.method(global, 'fetch', () => { throw new Error('unexpected network') })
  const ends = []
  const { attachmentHeaders } = await vite.ssrLoadModule('/src/services/mp4Stream.ts')
  assert.equal(attachmentHeaders(plan)['Content-Length'], undefined)
  const stream = await openMux({ mode: 'files', files: [video, audio] }, signal(), noop, (...args) => ends.push(args))
  const buffer = Buffer.from(await new Response(stream).arrayBuffer())
  assert.deepEqual(ends, [['done', undefined, buffer.length]])
  assert.equal(calls.mock.callCount(), 0)
  const file = path.join(dir, 'out.mp4')
  fs.writeFileSync(file, buffer)
  const frames = ffmpeg('-i', file, '-map', '0:v', '-f', 'framemd5', '-').toString().split('\n').filter(line => line.startsWith('0,'))
  assert.equal(frames.length, 75)
  const pcm = ffmpeg('-i', file, '-map', '0:a', '-f', 's16le', '-')
  assert.ok(pcm.length >= 3 * 48000 * 2 && pcm.some(value => value !== 0))
})

test('网页读取跨域分轨，主地址 403 时用备用地址，跳过非 CDN 地址且不带凭据', options, async t => {
  const calls = []
  t.mock.method(global, 'fetch', async (input, init) => {
    const request = new Request(input, init)
    calls.push([request.url, request.credentials, request.redirect, request.referrerPolicy])
    if (request.url.endsWith('blocked')) return new Response(null, { status: 403 })
    const file = request.url.endsWith('v') ? video : audio
    const range = request.headers.get('range')
    const start = range ? Number(range.split('=')[1].split('-')[0]) : 0
    return new Response(file.slice(start), { status: 206, headers: {
      'Content-Length': String(file.size - start), 'Content-Range': 'bytes ' + start + '-' + (file.size - 1) + '/' + file.size,
    } })
  })
  const body = await openMux({ ...plan, video: ['https://localhost/private', ...plan.video] }, signal(), noop, noop)
  assert.ok((await new Response(body).arrayBuffer()).byteLength > video.size)
  assert.deepEqual(new Set(calls.map(c => c[0])), new Set([...plan.video, ...plan.audio]))
  for (const call of calls) assert.deepEqual(call.slice(1), ['omit', 'error', 'no-referrer'])
  const short = await openMux({ ...plan, duration: 100 }, signal(), noop, noop)
  await assert.rejects(new Response(short).arrayBuffer(), /时长/)
})

test('已直连的分轨遇到网络中断从缺失字节续读，不重复下载音频或启动中转', options, async t => {
  const calls = { video: [], audio: [] }
  const bytes = new Uint8Array(await video.arrayBuffer())
  t.mock.method(global, 'fetch', async (input, init) => {
    assert.notEqual(input, '/api/media-relay')
    const kind = String(input) === url + 'a.m4s' ? 'audio' : 'video'
    assert.equal(init.credentials, 'omit')
    assert.equal(init.redirect, 'error')
    const range = new Headers(init.headers).get('range')
    const [, first, last] = /^bytes=(\d+)-(\d+)$/.exec(range)
    const start = Number(first)
    assert.ok(Number(last) - start < (start < 256 * 1024 ? 256 : 1024) * 1024)
    calls[kind].push(start)
    const file = kind === 'audio' ? audio : video
    let sent = false
    const body = kind === 'video' && !start ? new ReadableStream({
      pull(controller) {
        if (sent) controller.error(new TypeError('connection reset'))
        else controller.enqueue(bytes.slice(0, 8192))
        sent = true
      },
    }) : file.slice(start, Number(last) + 1)
    return new Response(body, { status: 206, headers: {
      'Content-Range': 'bytes ' + start + '-' + Math.min(Number(last), file.size - 1) + '/' + file.size,
    } })
  })
  const stream = await openMux({ ...plan, audio: [url + 'a.m4s'], video: [url + 'v.m4s?x=1'], relayToken: 'temporary' }, signal(), noop, noop)
  assert.ok((await new Response(stream).arrayBuffer()).byteLength > video.size)
  assert.deepEqual(calls.audio, [0])
  assert.deepEqual(calls.video.slice(0, 2), [0, 8192])
  assert.ok(calls.video.includes(256 * 1024))
})

test('跨域未公开 Content-Range 时回到普通直连，不能将第一块误判为完整视频', options, async t => {
  const ranges = []
  t.mock.method(global, 'fetch', async (input, init) => {
    assert.notEqual(input, '/api/media-relay')
    const file = String(input).endsWith('a.m4s') ? audio : video
    const range = new Headers(init.headers).get('Range')
    ranges.push(range)
    const [, start, end] = /^bytes=(\d+)-(\d*)$/.exec(range)
    const body = file.slice(Number(start), end ? Number(end) + 1 : undefined)
    return new Response(body, { status: 206, headers: { 'Content-Length': String(body.size) } })
  })
  const stream = await openMux({ ...plan, audio: [url + 'a.m4s'], video: [url + 'v.m4s'], relayToken: 'temporary' }, signal(), noop, noop)
  assert.ok((await new Response(stream).arrayBuffer()).byteLength > video.size)
  assert.equal(ranges.filter(r => r === 'bytes=0-262143').length, 2)
  assert.equal(ranges.filter(r => r === 'bytes=0-').length, 2)
})

test('直连分块等待期间取消，立即停止两个请求，不重试也不中转', options, async t => {
  const controller = new AbortController()
  let started = 0, aborted = 0
  const ready = Promise.withResolvers()
  t.mock.method(global, 'fetch', async (input, init) => {
    assert.notEqual(input, '/api/media-relay')
    return new Promise((_, reject) => {
      init.signal.addEventListener('abort', () => {
        aborted++
        reject(init.signal.reason)
      }, { once: true })
      if (++started === 2) ready.resolve()
    })
  })
  const pending = openMux({ ...plan, audio: [url + 'a.m4s'], video: [url + 'v.m4s'], relayToken: 'temporary' },
    controller.signal, noop, noop)
  await ready.promise
  controller.abort()
  await assert.rejects(pending, { name: 'AbortError' })
  assert.equal(started, 2)
  assert.equal(aborted, 2)
})

test('仅被拒绝的轨道使用流式中转，音频保持直连，超额时反馈用户', options, async t => {
  const relays = []
  let exceeded = false
  t.mock.method(global, 'fetch', async (input, init) => {
    const relay = input === '/api/media-relay'
    const headers = new Headers(init.headers)
    if (!relay && String(input) !== url + 'a') return new Response(null, { status: 403 })
    if (relay) {
      assert.equal(headers.get('X-QY-Relay'), 'temporary')
      assert.equal(headers.get('X-QY-Status'), '403')
      relays.push(headers.get('X-QY-Track'))
      if (exceeded) return new Response(null, { status: 509 })
    }
    const file = relay ? video : audio
    const start = Number(headers.get('Range').split('=')[1].split('-')[0])
    return new Response(file.slice(start), { status: 206, headers: {
      'Content-Length': String(file.size - start), 'Content-Range': 'bytes ' + start + '-' + (file.size - 1) + '/' + file.size,
    } })
  })
  const start = () => openMux({ ...plan, relayToken: 'temporary' }, signal(), noop, noop)
  const result = await new Response(await start()).arrayBuffer()
  assert.ok(result.byteLength > video.size)
  assert.deepEqual(new Set(relays), new Set(['video']))
  exceeded = true
  await assert.rejects(start(), /额度/)
})

test('中转按固定范围读取，跨块、头尾跳转和重复读不重复计费', options, async t => {
  const file = path.join(dir, 'large.m4s')
  ffmpeg('-f', 'lavfi', '-i', 'testsrc2=size=1920x1080:rate=40:duration=3',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '25', '-bf', '2',
    '-movflags', '+dash+frag_keyframe+empty_moov+default_base_moof', '-f', 'mp4', file)
  const videoBytes = fs.readFileSync(file)
  const audioBytes = Buffer.from(await audio.arrayBuffer())
  const totals = { video: 0, audio: 0 }
  const ranges = new Set()
  t.mock.method(global, 'fetch', async (input, init) => {
    if (input !== '/api/media-relay') return new Response(null, { status: 403 })
    const headers = new Headers(init.headers)
    const track = headers.get('x-qy-track')
    const range = headers.get('range')
    const bytes = track === 'video' ? videoBytes : audioBytes
    const [, from, to] = /^bytes=(\d+)-(\d+)$/.exec(range)
    const start = Number(from), end = Math.min(Number(to), bytes.length - 1)
    assert.equal(ranges.has(track + range), false)
    ranges.add(track + range)
    assert.ok(end - start < 2 * 1024 ** 2)
    totals[track] += end + 1 - start
    return new Response(bytes.subarray(start, end + 1), { status: 206, headers: {
      'Content-Range': 'bytes ' + start + '-' + end + '/' + bytes.length,
    } })
  })
  const stream = await openMux({ ...plan, relayToken: 'temporary' }, signal(), noop, noop)
  await new Response(stream).arrayBuffer()
  assert.ok(videoBytes.length > 2 * 1024 ** 2)
  assert.deepEqual(totals, { video: videoBytes.length, audio: audioBytes.length })
})

test('中转响应意外截断只补齐缺失部分，完整轨道不再传输', options, async t => {
  const starts = { video: [], audio: [] }
  t.mock.method(global, 'fetch', async (input, init) => {
    if (input !== '/api/media-relay') return new Response(null, { status: 403 })
    const headers = new Headers(init.headers)
    const track = headers.get('x-qy-track')
    const file = track === 'video' ? video : audio
    const from = Number(/^bytes=(\d+)-/.exec(headers.get('range'))[1])
    starts[track].push(from)
    const payload = track === 'video' && !from ? file.slice(0, 8192) : file.slice(from)
    return new Response(payload, { status: 206, headers: {
      'Content-Range': 'bytes ' + from + '-' + (file.size - 1) + '/' + file.size,
    } })
  })
  const stream = await openMux({ ...plan, relayToken: 'temporary' }, signal(), noop, noop)
  await new Response(stream).arrayBuffer()
  assert.deepEqual(starts, { video: [0, 8192], audio: [0] })
})

test('低速中转持续收到字节时，首个分块用时超过 45 秒仍完成合并', options, async t => {
  const data = { video: new Uint8Array(await video.arrayBuffer()), audio: new Uint8Array(await audio.arrayBuffer()) }
  let elapsed = 0
  t.mock.timers.enable({ apis: ['setTimeout'] })
  t.mock.method(global, 'fetch', async (input, init) => {
    if (input !== '/api/media-relay') return new Response(null, { status: 403 })
    const bytes = data[new Headers(init.headers).get('x-qy-track')]
    let offset = 0
    const body = new ReadableStream({
      async pull(controller) {
        await new Promise(resolve => setImmediate(resolve))
        t.mock.timers.tick(6000)
        elapsed += 6000
        const next = Math.min(bytes.length, offset + Math.ceil(bytes.length / 10))
        controller.enqueue(bytes.slice(offset, next))
        offset = next
        if (offset === bytes.length) controller.close()
      },
    })
    return new Response(body, { status: 206, headers: {
      'Content-Range': 'bytes 0-' + (bytes.length - 1) + '/' + bytes.length,
    } })
  })
  const stream = await openMux({ ...plan, relayToken: 'temporary' }, signal(), noop, noop)
  const out = await new Response(stream).arrayBuffer()
  assert.ok(elapsed > 90000)
  assert.ok(out.byteLength > video.size)
})

test('拿不到分轨、音频文件选错和取消均不生成成功记录', options, async t => {
  const done = []
  const finish = state => done.push(state)
  t.mock.method(global, 'fetch', async () => new Response(null, { status: 403 }))
  await assert.rejects(openMux(plan, signal(), noop, finish), /网页无法读取/)
  await assert.rejects(openMux({ mode: 'files', files: [video, video] }, signal(), noop, finish), /AAC/)
  const local = { mode: 'files', files: [video, audio] }
  const stream = await openMux(local, signal(), noop, finish)
  await stream.cancel()
  const limited = await openMux(local, signal(), noop, finish, 128)
  await assert.rejects(new Response(limited).arrayBuffer(), /256 MB/)
  assert.deepEqual(done, ['cancelled', 'error'])
})

test('大文件直连首块探测后有限并发预读，头尾跳读不重复传输，合并仍能解码', options, async t => {
  const file = path.join(dir, 'direct-large.m4s')
  ffmpeg('-f', 'lavfi', '-i', 'testsrc2=size=1920x1080:rate=40:duration=3',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '25', '-bf', '2',
    '-movflags', '+dash+frag_keyframe+empty_moov+default_base_moof', '-f', 'mp4', file)
  const v = fs.readFileSync(file)
  const a = Buffer.from(await audio.arrayBuffer())
  let active = 0, peak = 0, total = 0
  const starts = []
  t.mock.method(global, 'fetch', async (input, init) => {
    assert.notEqual(input, '/api/media-relay')
    const bytes = String(input).endsWith('v.m4s') ? v : a
    const [, from, to] = /^bytes=(\d+)-(\d+)$/.exec(new Headers(init.headers).get('range'))
    const start = Number(from), end = Math.min(Number(to), bytes.length - 1)
    assert.ok(end - start < 1024 ** 2)
    if (bytes === v) {
      starts.push(start)
      peak = Math.max(peak, ++active)
      await new Promise(resolve => setImmediate(resolve))
      active--
    }
    total += end - start + 1
    return new Response(bytes.subarray(start, end + 1), { status: 206, headers: {
      'Content-Range': 'bytes ' + start + '-' + end + '/' + bytes.length,
    } })
  })
  const stream = await openMux({ ...plan, video: [url + 'v.m4s'], audio: [url + 'a.m4s'] }, signal(), noop, noop)
  const output = Buffer.from(await new Response(stream).arrayBuffer())
  assert.ok(peak >= 2 && peak <= 4, 'parallelism ' + peak)
  assert.deepEqual(starts, [...new Set(starts)])
  assert.equal(total, v.length + a.length)
  const out = path.join(dir, 'direct-mux.mp4')
  fs.writeFileSync(out, output)
  ffmpeg('-xerror', '-i', out, '-map', '0:v:0', '-map', '0:a:0', '-f', 'null', '-')
})
