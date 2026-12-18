const { test, before, after, afterEach } = require('node:test')
const assert = require('node:assert/strict')
const axios = require('axios')
const { once } = require('node:events')
const { canonical, selectPart, resolveInput } = require('../server/helpers/videoInput')
const { isAllowedCdnUrl } = require('../server/helpers/bilibili')
const ProgressTracker = require('../server/shared/progressTracker')
process.env.ADMIN_PWD = ''
const app = require('../server/index')
app.locals.desktop = true
const service = require('../server/services/bilibiliService')
const originalGet = axios.get
const info = {
  bvid: 'BV17x411w7KC', title: '测试合集', cid: 100, aid: 170001, owner: { name: '测试' },
  pages: [{ page: 1, cid: 100, part: '第一集', duration: 5 }, { page: 2, cid: 200, part: '第二集', duration: 7 }]
}
let server, base
before(async () => {
  server = app.listen(0, '127.0.0.1')
  await once(server, 'listening')
  base = 'http://127.0.0.1:' + server.address().port
})
after(() => { server.close(); service.progressTracker.destroy() })
afterEach(() => { axios.get = originalGet })

const post = (path, body) => fetch(base + path, {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body)
})
const url = 'https://www.bilibili.com/video/' + info.bvid
function fixture(qualities = [16, 32, 32]) {
  const calls = []
  axios.get = async (path, config) => {
    calls.push([path, config.params])
    if (path.endsWith('/view')) return { data: { code: 0, data: info } }
    if (path.endsWith('/playurl')) return { data: { code: 0, data: { timelength: 7000, dash: { video: qualities.map(id => ({ id, baseUrl: 'https://example.bilivideo.com/' + id })) } } } }
    throw new Error('unexpected path')
  }
  return calls
}

function playFixture(respond) {
  const calls = []
  axios.get = async (path, cfg) => {
    if (path.endsWith('/view')) return { data: { code: 0, data: info } }
    if (!path.endsWith('/playurl')) throw new Error('unexpected path')
    calls.push(cfg)
    return { data: { code: 0, data: respond(cfg) } }
  }
  return calls
}

function streams(...ids) {
  const video = ids.map(id => ({ id, base_url: 'https://example.bilivideo.com/' + id }))
  return { timelength: 7000, quality: 64, accept_quality: [120, 80], dash: { duration: 7, video } }
}

test('游客单条、批量、直链与重定向共用真实 1080P 轨，不读取环境账号', async t => {
  const original = service.envCookies
  service.envCookies = { SESSDATA: 'server-test-only' }
  t.after(() => { service.envCookies = original })
  const calls = playFixture(({ params }) => params.try_look ? streams(32, 80, 64, 80) : streams(32))
  const first = (await (await post('/api/parse', { url })).json()).data
  const batch = await (await post('/api/parse/batch', { urls: [url] })).json()
  assert.deepEqual(first.qualities.map(q => q.qn), [80, 64, 32])
  assert.equal(first.qualities[0].needLogin, false)
  assert.equal(batch.results[0].data.maxQuality, 80)
  const links = await (await fetch(base + '/api/bilibili/direct-links?url=' + info.bvid)).json()
  assert.equal(links.data.qn, 80)
  assert.equal(links.data.videoUrl, 'https://example.bilivideo.com/80')
  const redirect = await fetch(base + '/api/download/redirect?url=' + info.bvid + '&qn=64', { redirect: 'manual' })
  assert.equal(redirect.status, 302)
  assert.equal(redirect.headers.get('location'), 'https://example.bilivideo.com/64')
  assert.equal(calls.length, 4)
  for (const { params, headers } of calls) {
    assert.equal(params.qn, 80)
    assert.equal(params.try_look, 1)
    assert.equal(headers.Cookie, undefined)
  }
})

test('拒绝标记为预览、时长过短或缺少地址的高清流，改用完整普通轨', async () => {
  const empty = streams(80)
  delete empty.dash.video[0].base_url
  for (const preview of [
    { ...streams(80), is_preview: 1 },
    { ...streams(80), timelength: 2000 },
    { ...streams(80), dash: { ...streams(80).dash, duration: 3 } },
    { dash: { video: streams(80).dash.video } },
    empty
  ]) {
    const calls = playFixture(({ params }) => params.try_look ? preview : streams(32, 16))
    const links = await service.getDirectLinks(url + '?p=2', 80)
    assert.equal(links.qn, 32)
    assert.deepEqual(calls.map(c => c.params.try_look), [1, undefined])
    assert.ok(calls.every(c => c.params.cid === 200 && !c.headers.Cookie))
  }
})
test('两次均只有片段时不虚报高清，也不下载试看', async () => {
  playFixture(() => ({ ...streams(80), timelength: 1000 }))
  assert.equal((await (await post('/api/parse', { url })).json()).data.maxQuality, 0)
  await assert.rejects(service.getDirectLinks(url), /完整分集/)
  assert.deepEqual((await service.parseVideo(url)).downloadLinks, [])
})
test('登录态请求保留 4K 和高帧率，不使用游客参数', async () => {
  const calls = playFixture(() => streams(120, 116, 80))
  const user = { SESSDATA: 'session-test-only' }
  assert.equal((await service.getDirectLinks(url, 120, user)).qn, 120)
  assert.equal((await service.getDirectLinks(url, 116, user)).qn, 116)
  for (const { params, headers } of calls) {
    assert.equal(params.qn, 120)
    assert.equal(params.try_look, undefined)
    assert.equal(headers.Cookie, 'SESSDATA=session-test-only')
  }
})

test('识别分享文案、移动端、大小写敏感 BV、AV、番剧', () => {
  assert.equal(canonical('分享 https://m.bilibili.com/video/bv17x411w7KC/?x=1&p=2。'), url + '?p=2')
  assert.equal(canonical('BV17x411w7KC'), url)
  assert.notEqual(canonical('BV17x411w7Kc'), url)
  assert.equal(canonical('AV170001?p=2'), 'https://www.bilibili.com/video/av170001?p=2')
  assert.equal(canonical('https://www.bilibili.com/bangumi/play/ep123?from=a'), 'ep123')
  assert.equal(canonical('SS123'), 'ss123')
})
test('拒绝错误域名、空值与无效 P 数', () => {
  for (const input of [42, '', 'BV1', url + '?p=0', url + '?p=2a', 'http://other.test/video/BV17x411w7KC']) {
    assert.throws(() => canonical(input), { status: 400 })
  }
  assert.throws(() => selectPart(info, url + '?p=3'), { status: 400 })
  assert.equal(isAllowedCdnUrl('https://i1.hdslb.com/file'), true)
  assert.equal(isAllowedCdnUrl('https://examplehdslb.com/file'), false)
  assert.equal(isAllowedCdnUrl('file://i1.hdslb.com/file'), false)
})
test('短链仅跟随受支持的跳转并终止循环', async () => {
  const client = location => ({ get: async (_, config) => {
    assert.equal(config.maxRedirects, 0)
    assert.equal(config.headers.Cookie, undefined)
    return { headers: { location } }
  } })
  assert.equal(await resolveInput('b23.tv/abc', client(url + '?p=2')), url + '?p=2')
  await assert.rejects(resolveInput('b23.tv/abc', client('https://example.org')), { status: 400 })
  await assert.rejects(resolveInput('b23.tv/abc', client('https://b23.tv/abc')), { status: 400 })
})
test('单条解析、画质与下载选中同一分集', async () => {
  const calls = fixture()
  const result = await (await post('/api/parse', { url: 'av170001?p=2' })).json()
  assert.equal(result.data.url, url + '?p=2')
  assert.equal(result.data.duration, 7)
  assert.equal(result.data.cid, 200)
  assert.equal(result.data.page, 2)
  assert.deepEqual(result.data.qualities.map(q => q.qn), [32, 16])
  assert.deepEqual(calls[0][1], { aid: '170001' })
  assert.equal(calls[1][1].cid, 200)
  const download = await service.getVideoInfo(result.data.url)
  assert.equal(download.cid, 200)
  assert.match(download.title, /P2 第二集/)
})
test('画质列表为空或上游超时仍保留元数据', async () => {
  fixture([])
  const result = await (await post('/api/parse', { url })).json()
  assert.equal(result.data.maxQuality, 0)
  assert.deepEqual(result.data.qualities, [])
  axios.get = async path => {
    if (path.endsWith('/view')) return { data: { code: 0, data: info } }
    throw new Error('timeout')
  }
  assert.equal((await (await post('/api/parse', { url })).json()).data.bvid, info.bvid)
})
test('批量顺序、部分失败、按分集去重以及数量限制', async () => {
  const calls = fixture()
  const urls = [url + '?p=2', '非法输入', info.bvid, url + '?p=2']
  const data = await (await post('/api/parse/batch', { urls })).json()
  assert.deepEqual(data.results.map(r => r.data?.cid), [200, undefined, 100, 200])
  assert.deepEqual(data.results.map(r => r.url), urls)
  assert.equal(data.results[1].retryable, false)
  assert.equal(calls.filter(c => c[0].endsWith('/view')).length, 2)
  assert.equal((await post('/api/parse/batch', { urls: Array(51).fill(url) })).status, 400)
})
test('非法链接、无此分集与超时均有清晰的 HTTP 状态', async () => {
  fixture()
  assert.equal((await post('/api/parse', {})).status, 400)
  assert.equal((await post('/api/parse', { url: url + '?p=42' })).status, 400)
  axios.get = async () => { throw Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' }) }
  assert.equal((await post('/api/parse', { url })).status, 504)
})
function seasonFixture({ video = [{ id: 32, baseUrl: 'https://example.test/track' }] } = {}) {
  const calls = []
  axios.get = async (url, config) => {
    calls.push({ url, params: config.params })
    let result
    if (url.endsWith('/review/user')) result = { media: { season_id: 42 } }
    else if (url.endsWith('/season')) result = {
      title: '测试季', media_id: 13, season_id: 42,
      episodes: [{ id: 600, cid: 100, title: '正片' }],
      section: [{ title: '花絮', episodes: [{ id: 700, cid: 200, title: '花絮', duration: 9500 }] }],
    }
    else if (url.endsWith('/playurl')) result = { accept_quality: [120, 80, 32], dash: { video } }
    else throw new Error('unexpected endpoint')
    return { data: { code: 0, result } }
  }
  return calls
}

test('番剧附加区按 EP 精确定位，两个解析接口与下载使用相同 CID', async () => {
  const calls = seasonFixture()
  const link = 'https://www.bilibili.com/bangumi/play/ep700'
  for (const route of ['/api/parse', '/api/parse/bangumi']) {
    const response = await post(route, { url: link })
    assert.equal(response.status, 200)
    const { data } = await response.json()
    assert.equal(data.currentEp.epId, 700)
    assert.equal(data.title, '花絮')
    assert.equal(data.seasonTitle, '测试季')
    assert.equal(data.duration, 9)
    assert.equal(data.url, link)
    assert.equal(data.maxQuality, 32)
  }
  const links = await service.getDirectLinks(link, 120)
  assert.equal(links.title, '花絮')
  assert.equal(links.qn, 32)
  const streams = calls.filter(c => c.url.endsWith('/playurl'))
  assert.equal(streams.length, 3)
  assert.ok(streams.every(c => c.params.ep_id === 700 && c.params.cid === 200))
})

test('未找到 EP 时不能误选正片第一集', async () => {
  const calls = seasonFixture()
  for (const route of ['/api/parse', '/api/parse/bangumi']) {
    assert.equal((await post(route, { url: 'ep701' })).status, 400)
  }
  await assert.rejects(service.getDirectLinks('ep701'), /没有找到指定剧集/)
  assert.equal(calls.some(c => c.url.endsWith('/playurl')), false)
})

test('MD 先转换成季编号，SS 可直接取得同一剧集，空流不虚报画质', async () => {
  const calls = seasonFixture({ video: [] })
  for (const url of ['https://www.bilibili.com/bangumi/media/md13', 'ss42']) {
    const { data } = await (await post('/api/parse', { url })).json()
    assert.equal(data.currentEp.epId, 600)
    assert.equal(data.maxQuality, 0)
    assert.deepEqual(data.qualities, [])
  }
  assert.deepEqual(calls[0].params, { media_id: 13 })
  assert.deepEqual(calls.filter(c => c.url.endsWith('/season')).map(c => c.params), [{ season_id: 42 }, { season_id: 42 }])
})

test('登录字幕清单为空时尝试备用接口，短期只在同一会话和分集复用有效轨道', async t => {
  const { getSubtitleList } = require('../server/services/subtitleService')
  t.mock.method(service, 'encWbi', async params => ({ ...params, w_rid: 'test' }))
  const first = { SESSDATA: 'test-1' }
  const second = { SESSDATA: 'test-2' }
  const calls = []
  let now = 1000
  t.mock.method(Date, 'now', () => now)
  axios.get = async (path, { params, headers }) => {
    calls.push([path.split('/x/player/')[1], params.cid])
    const subtitles = headers.Cookie === 'SESSDATA=test-1' && !params.w_rid
      ? [{ lan: 'ai-zh', subtitle_url: '//example.test/sub' }] : []
    return { data: { code: 0, data: { subtitle: { subtitles } } } }
  }
  const load = (session, cid = 1) => getSubtitleList(info.bvid, cid, session)
  assert.equal((await load(first))[0].url, 'https://example.test/sub')
  assert.equal((await load(first))[0].lan, 'ai-zh')
  assert.deepEqual(calls, [['wbi/v2', 1], ['v2', 1]])
  assert.deepEqual(await load(second), [])
  assert.deepEqual(await load(null), [])
  assert.equal((await load(first, 2)).length, 1)
  assert.equal(calls.length, 7)
  now += 61000
  assert.equal((await load(first)).length, 1)
  assert.equal(calls.length, 9)
})

test('无字幕时返回 404，有字幕时生成正确跨分钟的 SRT 时间码', async () => {
  const tracks = []
  axios.get = async path => path.includes('/x/player/v2') ?
    { data: { code: 0, data: { subtitle: { subtitles: tracks } } } } :
    { data: { body: [{ from: 59.9999, to: 61.125, content: '测试字幕' }] } }
  const url = base + '/api/video/subtitle/download?bvid=BV17x411w7KC&cid=1'
  assert.equal((await fetch(url)).status, 404)
  tracks.push({ lan: 'zh-CN', subtitle_url: '//example.test/subtitle' })
  const res = await fetch(url)
  assert.equal(res.status, 200)
  assert.match(res.headers.get('content-disposition'), /\.srt/)
  assert.equal(await res.text(), '1\n00:01:00,000 --> 00:01:01,125\n测试字幕\n')
})

test('二维码在本机渲染，等待扫码和过期状态可识别', async () => {
  let status = 86101
  axios.get = async path => ({ data: { code: 0, data: path.endsWith('generate') ?
    { url: 'https://example.test/qr', qrcode_key: 'mock' } : { code: status } } })
  const qr = await fetch(base + '/api/bilibili/qrcode')
  assert.equal(qr.headers.get('cache-control'), 'no-store')
  assert.match((await qr.json()).qrcodeUrl, /^data:image\/png;base64,/)
  const check = async () => (await (await fetch(base + '/api/bilibili/qrcode/check?key=mock')).json()).status
  assert.equal(await check(), 'waiting')
  status = 86038
  assert.equal(await check(), 'expired')
})
test('未知 API 立即返回 404，管理功能默认关闭', async () => {
  for (const path of ['/api/unknown', '/admin/unknown', '/api/download-file/unknown']) {
    assert.equal((await fetch(base + path, { signal: AbortSignal.timeout(2000) })).status, 404)
  }
  assert.equal((await post('/api/admin/announcement', {})).status, 403)
  const health = await fetch(base + '/api/health', { headers: { origin: 'http://127.0.0.1:7621' } })
  assert.equal((await health.json()).service, 'qybili')
  assert.equal((await fetch(base + '/api/health', { headers: { origin: 'https://example.org' } })).status, 403)
})
test('取消任务后迟到的下载通知不会覆盖最终状态', () => {
  const progress = new ProgressTracker()
  progress.set('t', { status: 'cancelled' })
  progress.update('t', { status: 'completed' })
  assert.equal(progress.get('t').status, 'cancelled')
  progress.destroy()
})
test('扫码账号优先于全局配置，登录状态不会串用', () => {
  const previous = service.envCookies
  try {
    service.envCookies = { SESSDATA: 'global-test' }
    assert.equal(service.getEffectiveCookie({ SESSDATA: 'user-test' }), 'SESSDATA=user-test')
  } finally {
    service.envCookies = previous
  }
})

test('投稿请求只包含扫码账号的登录字段，不与空值或环境账号重复', async t => {
  const previous = service.envCookies
  t.mock.method(service, 'getBiliTicket', async () => '')
  try {
    service.envCookies = { SESSDATA: 'global-test', DedeUserID: '34' }
    const cookie = await service.getEffectiveCookieWithTicket({ SESSDATA: 'scan%2Ctest', DedeUserID: '12' })
    assert.deepEqual(cookie.split('; ').filter(s => /^(SESSDATA|DedeUserID|bili_jct)=/.test(s)),
      ['SESSDATA=scan%2Ctest', 'DedeUserID=12'])
  } finally {
    service.envCookies = previous
  }
})

test('网站模式只返回播放器的完整 MP4 地址，关闭旧中转与落盘接口', async t => {
  app.locals.desktop = false
  t.after(() => { app.locals.desktop = true })
  const paths = []
  const part = { url: 'https://example.bilivideo.com/file', length: 7000, size: 3000,
    backup_url: ['https://example.org/no', 'https://example.bilivideo.com/backup'] }
  let data = { quality: 80, durl: [part], timelength: 7000 }
  axios.get = async (path, config) => {
    paths.push([path, config.params])
    return { data: { code: 0, data: path.endsWith('/view') ? info : data } }
  }
  const plan = qn => post('/api/bilibili/local-download', { url: url + '?p=2', qn, format: 'mp4' })
  const res = await plan(80)
  assert.match(res.headers.get('cache-control'), /no-store/)
  const result = (await res.json()).data
  assert.equal(result.mode, 'direct')
  assert.equal(result.desktop, false)
  assert.equal(result.size, 3000)
  assert.match(result.fileName, /1080P_.*P2.*\.mp4$/)
  assert.deepEqual(result.urls, [part.url, part.backup_url[1]])
  assert.equal(paths.length, 2)
  assert.equal(paths[1][1].cid, 200)
  assert.equal(paths[1][1].platform, 'html5')
  assert.deepEqual((await (await plan(120)).json()).data, { mode: 'alternative', qn: 80 })
  for (const invalid of [{ is_preview: 1 }, { timelength: 2000 }, { durl: [part, part] },
    { durl: [{ ...part, url: 'https://127.0.0.1/', backup_url: [] }] }]) {
    data = { quality: 80, durl: [part], ...invalid }
    assert.equal((await plan(80)).status, 400)
  }
  assert.equal((await post('/api/bilibili/download-task', { url })).status, 403)
  for (const path of ['bilibili/stream', 'bilibili/download', 'bilibili/download/audio', 'download', 'download-file/x', 'ytdlp/download']) {
    assert.equal((await fetch(base + '/api/' + path)).status, 403)
  }
  assert.equal(service.activeDownloads.size, 0)
  assert.ok(paths.every(([path]) => path.startsWith('https://api.bilibili.com/')))
})

test('网页优先完整直链，缺档时仅返回同画质全长 H.264 + AAC，保留手选低画质', async t => {
  app.locals.desktop = false
  t.after(() => { app.locals.desktop = true })
  const origin = 'https://media.bilivideo.com/'
  let quality = 80
  const video = { id: 80, codecs: 'avc1.640032', base_url: origin + 'v', backup_url: [origin + 'b', 'https://localhost/private'] }
  const audio = { codecs: 'mp4a.40.2', baseUrl: origin + 'a', bandwidth: 192000 }
  const dash = { video: [{ ...video, codecs: 'hev1', base_url: origin + 'unsupported' }, video],
    audio: [{ ...audio, baseUrl: origin + 'low', bandwidth: 64000 }, audio], duration: 7 }
  let tracks = { dash, timelength: 7000 }
  let lookups = 0
  axios.get = async (path, config) => {
    assert.ok(path.startsWith('https://api.bilibili.com/'))
    if (path.endsWith('/view')) return { data: { code: 0, data: info } }
    if (config.params.platform === 'html5') return { data: { code: 0, data: {
      quality, timelength: 7000, durl: [{ length: 7000, size: 2000, url: origin + 'full' }]
    } } }
    lookups++
    return { data: { code: 0, data: tracks } }
  }
  const get = async (browserMux = true) => (await (await post('/api/bilibili/local-download',
    { url: url + '?p=2', qn: 80, format: 'mp4', browserMux })).json()).data
  assert.equal((await get()).mode, 'direct')
  assert.equal(lookups, 0)
  assert.equal((await get('only')).mode, 'mux')
  quality = 64
  const result = await get()
  assert.equal(result.mode, 'mux')
  assert.equal(result.qn, 80)
  assert.equal(result.duration, 7)
  assert.equal(result.alternativeQn, 64)
  assert.deepEqual(result.video, [origin + 'v', origin + 'b'])
  assert.deepEqual(result.audio, [origin + 'a'])
  for (const invalid of [{ is_drm: true }, { is_preview: true }, { dash: { ...dash, duration: 3 } },
    { dash: { ...dash, audio: [] } }, { dash: { ...dash, video: [{ ...video, id: 64 }] } },
    { dash: { ...dash, video: [{ ...video, codecs: 'av01' }] } }]) {
    tracks = { dash, timelength: 7000, ...invalid }
    assert.deepEqual(await get(), { mode: 'alternative', qn: 64 })
  }
  assert.equal(service.activeDownloads.size, 0)
})

test('只有本机启动器可处理 4K 原生任务，转发请求无权启动', async () => {
  const path = '/api/bilibili/local-download'
  const plan = (await (await post(path, { url, qn: 120 })).json()).data
  assert.equal(plan.mode, 'native')
  const forwarded = await fetch(base + '/api/bilibili/download-task', {
    method: 'POST', headers: { 'X-Forwarded-For': '192.0.2.10' }
  })
  assert.equal(forwarded.status, 403)
})

test('格式校验先于创建任务，默认不生成临时文件', async () => {
  const response = await post('/api/bilibili/download-task', { url, format: 'bad' })
  assert.equal(response.status, 400)
  assert.equal(service.activeDownloads.size, 0)
})
test('解析阶段取消可立即释放槽位，重复取消无副作用', async t => {
  let finish
  t.mock.method(service, 'getDirectLinks', () => new Promise(resolve => { finish = resolve }))
  const { taskId } = await (await post('/api/bilibili/download-task', { url })).json()
  assert.equal((await (await post('/api/cancel-download/' + taskId, {})).json()).cancelled, true)
  finish({})
  assert.equal((await (await post('/api/cancel-download/' + taskId, {})).json()).cancelled, false)
  assert.equal(service.activeDownloads.size, 0)
  const progress = await (await fetch(base + '/api/download-progress/' + taskId)).json()
  assert.equal(progress.data.status, 'cancelled')
})

test('手动分轨不重复请求直链，普通模式 HTML5 502 仍能找分轨，网页关闭音频选项', async t => {
  const caps = async () => (await (await fetch(base + '/api/bilibili/capabilities')).json()).audio
  assert.equal(await caps(), true)
  app.locals.desktop = false
  t.after(() => { app.locals.desktop = true })
  assert.equal(await caps(), false)
  const cdn = 'https://example.bilivideo.com/'
  let html = 0, valid = true
  axios.get = async (path, config) => {
    assert.ok(config.signal)
    if (path.endsWith('/view')) return { data: { code: 0, data: info } }
    if (config.params.platform === 'html5') {
      html++
      throw Object.assign(Error('upstream'), { response: { status: 502 } })
    }
    const dash = { duration: 5,
      video: [{ id: 80, codecs: 'avc1', baseUrl: cdn + 'v' }],
      audio: valid ? [{ codecs: 'mp4a.40.2', baseUrl: cdn + 'a' }] : [] }
    return { data: { code: 0, data: { dash } } }
  }
  const fetchPlan = async browserMux => (await (await post('/api/bilibili/local-download', { url, browserMux })).json())
  assert.equal((await fetchPlan('only')).data.mode, 'mux')
  assert.equal(html, 0)
  assert.equal((await fetchPlan(true)).data.mode, 'mux')
  assert.equal(html, 1)
  valid = false
  assert.match((await fetchPlan('only')).error, /没有可合并/)
  assert.equal(html, 1)
})

test('缺失 ZIP 不回退到 SPA，已构建的扩展带正确的压缩包头', async () => {
  assert.equal((await fetch(base + '/missing-package.zip')).status, 404)
  if (!require('node:fs').existsSync('dist/QYBILI-Direct.zip')) return
  const res = await fetch(base + '/QYBILI-Direct.zip')
  assert.match(res.headers.get('content-type'), /application\/zip/)
  assert.equal(Buffer.from(await res.arrayBuffer()).readUInt32LE(), 0x04034b50)
})
