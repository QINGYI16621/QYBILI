const { before, after, beforeEach, afterEach, test } = require('node:test')
const assert = require('node:assert/strict')
const { setImmediate: flush } = require('node:timers/promises')

let vite, pinia, api, useDownloadStore, useVideoStore, useAuthStore
before(async () => {
  const { createServer } = await import('vite')
  pinia = await import('pinia')
  vite = await createServer({ server: { middlewareMode: true, hmr: false, watch: null }, optimizeDeps: { noDiscovery: true } })
  api = (await vite.ssrLoadModule('/src/services/api.ts')).default
  useDownloadStore = (await vite.ssrLoadModule('/src/stores/download.ts')).useDownloadStore
  useVideoStore = (await vite.ssrLoadModule('/src/stores/video.ts')).useVideoStore
  useAuthStore = (await vite.ssrLoadModule('/src/stores/auth.ts')).useAuthStore
})
after(async () => { await vite?.close() })
beforeEach(() => { pinia.setActivePinia(pinia.createPinia()) })
afterEach(() => {
  const store = useDownloadStore()
  store.taskList.forEach(t => clearInterval(t.pollingTimer))
})
test('第四个任务会在首个任务结束后被调度，重复轮询不会二次下载', async t => {
  const store = useDownloadStore()
  let count = 0
  const timers = new Map()
  t.mock.method(global, 'setInterval', fn => {
    const id = timers.size + 1
    timers.set(id, fn)
    return id
  })
  t.mock.method(global, 'clearInterval', () => {})
  t.mock.method(api, 'post', async () => ({ data: { taskId: String(++count), success: true } }))
  t.mock.method(api, 'get', async () => ({ data: { data: {
    status: 'completed', qn: null, downloadUrl: '/api/download-file/abc', totalMB: '2.50', fileName: '真实文件名.mp3'
  } } }))
  const save = t.mock.method(store, 'triggerBrowserDownload', () => {})
  const ids = await Promise.all([1, 2, 3, 4].map(i => store.createTask('av' + i, '样本.mp3', 32, 'mp3', true)))
  assert.equal(store.activeCount, 3)
  assert.equal(store.tasks[ids[3]].status, 'pending')
  await Promise.all([timers.get(1)(), timers.get(1)()])
  await flush()
  assert.equal(count, 4)
  assert.equal(store.pendingCount, 0)
  assert.equal(store.activeCount, 3)
  assert.equal(store.tasks[ids[0]].filename, '真实文件名.mp3')
  assert.equal(store.tasks[ids[0]].qn, 0)
  assert.equal(store.downloadStats.totalSize, 2621440)
  assert.equal(save.mock.callCount(), 1)
})
test('提交中的任务取消后，即使服务器迟到返回 ID 也不会再次启动', async t => {
  const store = useDownloadStore()
  let finish
  const cancelled = []
  t.mock.method(api, 'post', async url => {
    if (url.includes('cancel-download')) return cancelled.push(url)
    return new Promise(resolve => { finish = resolve })
  })
  const pending = store.createTask('av170001', '样本.mp4', 80, 'mp4', true)
  const id = store.taskList[0].id
  await store.cancelTask(id)
  finish({ data: { success: true, taskId: 'late' } })
  await pending
  await flush()
  assert.deepEqual(cancelled, ['/api/cancel-download/late'])
  assert.equal(store.tasks[id].status, 'cancelled')
  assert.equal(store.activeCount, 0)
})
function sampleMovie(sound = true) {
  const box = (name, ...parts) => {
    const head = Buffer.alloc(8)
    head.write(name, 4)
    const result = Buffer.concat([head, ...parts])
    result.writeUInt32BE(result.length)
    return result
  }
  const track = type => box('trak', box('mdia', box('hdlr', Buffer.alloc(8), Buffer.from(type))))
  return box('moov', track('vide'), sound ? track('soun') : box('free'))
}
test('原生下载先返回文件名、确切大小和首块，末块到达前不标记完成', async t => {
  const { openMp4, attachmentHeaders } = await vite.ssrLoadModule('/src/services/mp4Stream.ts')
  const prefix = sampleMovie()
  const plan = { fileName: '首集 (测试).mp4', size: prefix.length + 3, urls: ['https://example.bilivideo.com/1'] }
  const headers = attachmentHeaders(plan)
  assert.equal(headers['Content-Length'], String(plan.size))
  assert.match(headers['Content-Disposition'], /^attachment;/)
  assert.ok(headers['Content-Disposition'].endsWith('%28%E6%B5%8B%E8%AF%95%29.mp4'))
  assert.match(headers['Cache-Control'], /no-store/)
  const states = []
  let source
  t.mock.method(global, 'fetch', async () => new Response(new ReadableStream({
    start(c) { source = c; c.enqueue(prefix) }
  })))
  const body = await openMp4(plan, new AbortController().signal, () => {}, state => states.push(state))
  const reader = body.getReader()
  assert.deepEqual((await reader.read()).value, prefix)
  assert.deepEqual(states, [])
  source.enqueue(Buffer.from('end'))
  source.close()
  assert.equal((await reader.read()).value.toString(), 'end')
  assert.equal((await reader.read()).done, true)
  assert.deepEqual(states, ['done'])
})

test('尾部 moov 只分段查头，浏览器取消会停止 CDN 请求', async t => {
  const { openMp4 } = await vite.ssrLoadModule('/src/services/mp4Stream.ts')
  const start = Buffer.alloc(28)
  const offset = 1024 * 1024
  start.writeUInt32BE(offset)
  start.write('mdat', 4)
  const movie = sampleMovie()
  const plan = { size: offset + movie.length, urls: ['https://example.bilivideo.com/1'] }
  const states = [], ranges = []
  let active
  t.mock.method(global, 'fetch', async (_, options) => {
    if (options.headers?.Range) {
      ranges.push(options.headers.Range)
      return new Response(movie, { status: 206 })
    }
    active = options.signal
    return new Response(new ReadableStream({ start(c) { c.enqueue(start) } }))
  })
  const reader = (await openMp4(plan, new AbortController().signal, () => {}, state => states.push(state))).getReader()
  assert.deepEqual((await reader.read()).value, start)
  assert.deepEqual(ranges, ['bytes=' + offset + '-' + (plan.size - 1)])
  await reader.cancel()
  assert.equal(active.aborted, true)
  assert.deepEqual(states, ['cancelled'])
})

test('原生下载流截断时中止，不虚报传输完成', async t => {
  const { openMp4 } = await vite.ssrLoadModule('/src/services/mp4Stream.ts')
  const movie = sampleMovie()
  const plan = { size: movie.length + 1, urls: ['https://example.bilivideo.com/1'] }
  const states = []
  t.mock.method(global, 'fetch', async () => new Response(movie))
  const stream = await openMp4(plan, new AbortController().signal, () => {}, state => states.push(state))
  await assert.rejects(new Response(stream).arrayBuffer(), /下载不完整/)
  assert.deepEqual(states, ['error'])
})

test('网页任务只请求地址，浏览器拒绝单轨并切换备选地址，按实际大小统计', async t => {
  const store = useDownloadStore()
  const requests = [], urls = []
  const full = sampleMovie()
  const part = Buffer.concat([sampleMovie(false), Buffer.alloc(full.length - sampleMovie(false).length)])
  const plan = { mode: 'direct', fileName: '高清.mp4', size: full.length, qn: 80, urls: ['https://example.bilivideo.com/1', 'https://example.bilivideo.com/2'] }
  t.mock.method(api, 'post', async path => { requests.push(path); return { data: { data: plan } } })
  t.mock.method(global, 'fetch', async (url, init) => {
    urls.push(url)
    assert.equal(init.credentials, 'omit')
    assert.equal(init.referrerPolicy, 'no-referrer')
    return new Response(urls.length === 1 ? part : full)
  })
  const save = t.mock.method(store, 'triggerBrowserDownload', () => {})
  const id = await store.createTask('av170001', '样本.mp4')
  t.after(() => store.clearFinished())
  for (let i = 0; i < 50 && store.activeCount; i++) await flush()
  assert.deepEqual(requests, ['/api/bilibili/local-download'])
  assert.deepEqual(urls, plan.urls)
  assert.equal(store.tasks[id].status, 'completed', store.tasks[id].stage)
  assert.match(store.tasks[id].downloadUrl, /^blob:/)
  assert.equal(store.downloadStats.totalSize, full.length)
  assert.equal(save.mock.callCount(), 1)
})
test('直连中止后不保存文件、不切换到服务器下载', async t => {
  const store = useDownloadStore()
  const paths = []
  t.mock.method(api, 'post', async path => {
    paths.push(path)
    return { data: { data: { mode: 'direct', qn: 80, size: 20, fileName: '测试.mp4', urls: ['https://example.bilivideo.com/1'] } } }
  })
  let signal
  t.mock.method(global, 'fetch', async (_, init) => new Promise((_, reject) => {
    signal = init.signal
    signal.addEventListener('abort', () => reject(new Error('用户取消')))
  }))
  const save = t.mock.method(store, 'triggerBrowserDownload', () => {})
  const id = await store.createTask('av170001', '样本.mp4')
  await flush()
  await store.cancelTask(id)
  await flush()
  assert.equal(signal.aborted, true)
  assert.equal(store.tasks[id].status, 'cancelled')
  assert.equal(save.mock.callCount(), 0)
  assert.deepEqual(paths, ['/api/bilibili/local-download'])
})
test('缺少目标画质先展示可选档位，不主动降级下载', async t => {
  const store = useDownloadStore()
  t.mock.method(api, 'post', async () => ({ data: { data: { mode: 'alternative', qn: 80 } } }))
  const save = t.mock.method(store, 'triggerBrowserDownload', () => {})
  const id = await store.createTask('av170001', '样本.mp4', 120)
  await flush()
  assert.equal(store.tasks[id].alternativeQn, 80)
  assert.equal(store.tasks[id].status, 'error')
  assert.equal(save.mock.callCount(), 0)
})

test('MP4 先试直连主备，明确 403 后才携带短期凭证中转，超时和其他状态不触发', async t => {
  const { openMp4 } = await vite.ssrLoadModule('/src/services/mp4Stream.ts')
  const bytes = sampleMovie()
  const plan = { mode: 'direct', urls: ['https://example.bilivideo.com/1','https://example.bilivideo.com/2'],
    relayToken: 'temporary', size: bytes.length, fileName: 'test.mp4' }
  let status = [403, 200]
  const calls = []
  t.mock.method(global, 'fetch', async (url, init) => {
    calls.push(url)
    if (url.startsWith('https:')) {
      assert.equal(new Headers(init.headers).has('X-QY-Relay'), false)
      if (!status[0]) throw new TypeError('blocked')
      return new Response(bytes, { status: status.shift() })
    }
    assert.equal(init.method, 'POST')
    assert.equal(init.headers['X-QY-Relay'], 'temporary')
    assert.equal(init.headers['X-QY-Track'], 'file')
    assert.equal(init.headers['X-QY-Status'], '403')
    return new Response(bytes)
  })
  const run = async () => {
    const stream = await openMp4(plan, new AbortController().signal, () => {}, () => {})
    assert.equal((await new Response(stream).arrayBuffer()).byteLength, bytes.length)
  }
  await run()
  assert.deepEqual(calls, plan.urls)
  calls.length = 0
  status = [403, 403]
  await run()
  assert.deepEqual(calls, [...plan.urls, '/api/media-relay'])
  calls.length = 0
  status = [500, 0]
  await assert.rejects(run())
  assert.deepEqual(calls, plan.urls)
})

test('分轨跨域失败保留手选直连档位，不降级、不提交后台任务', async t => {
  const store = useDownloadStore()
  const paths = []
  t.mock.method(api, 'post', async (path, body) => {
    paths.push([path, body.browserMux])
    return { data: { data: { mode: 'mux', qn: 80, duration: 10, alternativeQn: 64, fileName: '原画.mp4',
      video: ['https://example.bilivideo.com/v'], audio: ['https://example.bilivideo.com/a'] } } }
  })
  t.mock.method(global, 'fetch', async () => new Response(null, { status: 403 }))
  const save = t.mock.method(store, 'triggerBrowserDownload', () => {})
  const id = await store.createTask('av170001', '样本.mp4', 80)
  for (let i = 0; i < 200 && store.activeCount; i++) await new Promise(resolve => setTimeout(resolve, 10))
  const task = store.tasks[id]
  assert.equal(task.status, 'error')
  assert.match(task.stage, /网页无法读取/)
  assert.equal(task.alternativeQn, 64)
  assert.equal(task.qn, 80)
  assert.equal(store.panelOpen, true)
  assert.equal(save.mock.callCount(), 0)
  assert.deepEqual(paths, [['/api/bilibili/local-download', true]])
})

test('多行解析按完整输入去重，错误输入保留，分批进度正确', async t => {
  const store = useVideoStore()
  const calls = []
  t.mock.method(api, 'post', async (path, { urls }) => {
    calls.push(urls)
    return { data: { results: urls.map(url => url === 'bad' ?
      { url, success: false, error: '输入有误', retryable: false } :
      { url, success: true, data: { url, title: url } }) } }
  })
  const lines = ['BV17x411w7KC', 'BV17x411w7KC?p=2', 'BV17x411w7Kc', 'av2', 'av3', 'av4', 'bad', 'av2']
  await store.smartParse(lines.join('\n'))
  assert.deepEqual(calls.map(c => c.length), [6, 1])
  assert.deepEqual(store.batchResults.map(r => r.url), lines.slice(0, 6))
  assert.equal(store.batchErrors[0].url, 'bad')
  assert.equal(store.batchProgress.done, 7)
  assert.equal(store.isLoading, false)
})
test('收藏夹读取内容并清除上一次结果，UP 主列表取 videos 字段', async t => {
  const store = useVideoStore()
  store.currentResult = { title: '上一次' }
  t.mock.method(api, 'get', async path => {
    if (path === '/api/bilibili/user-videos') return { data: { videos: [{ title: '投稿' }] } }
    assert.equal(path, '/api/bilibili/favorites/12345')
    return { data: { data: { total: 1, list: [{ bvid: 'BV17x411w7KC', upper: 'UP主', plays: 3 }] } } }
  })
  await store.smartParse('ml12345')
  assert.equal(store.currentResult, null)
  assert.equal(store.batchResults[0].author, 'UP主')
  await store.smartParse('UID:12345')
  assert.equal(store.batchResults[0].title, '投稿')
})

test('字幕下载只接受有效 SRT，不能把 404 消息另存为字幕', async t => {
  const { getSubtitleFile } = await vite.ssrLoadModule('/src/services/bilibili.ts')
  let data = '{"success":false,"error":"该视频没有字幕"}'
  t.mock.method(api, 'get', async () => ({ data }))
  await assert.rejects(getSubtitleFile('BV17x411w7KC', 1), /没有可下载的字幕/)
  data = '1\n00:00:00,125 --> 00:00:01,345\n测试字幕\n'
  const blob = await getSubtitleFile('BV17x411w7KC', 1)
  assert.equal(await blob.text(), data)
})

function loginFlow(t, get) {
  const store = useAuthStore()
  const events = []
  const timers = []
  t.mock.method(global, 'setInterval', fn => timers.push(fn))
  t.mock.method(global, 'clearInterval', () => {})
  t.mock.method(api, 'get', get)
  const start = () => {
    store.startQRPolling('test', {
      onScanned: () => events.push('scanned'),
      onVerifying: () => events.push('verifying'),
      onConfirmed: () => events.push('confirmed'),
      onExpired: () => events.push('expired'),
      onError: message => events.push(message),
    })
    return timers.at(-1)
  }
  return { store, events, start }
}
const loggedIn = { success: true, qrMatched: true, isLoggedIn: true, isVip: true, vipLabel: '年度大会员',
  userInfo: { name: '本地测试用户', mid: 1234, avatar: '' } }
const guest = { success: true, isLoggedIn: false }
const statusPath = '/api/bilibili/status'

test('确认后读取浏览器会话，旧的未登录响应不能覆盖登录结果', async t => {
  let late, polls = 0, checks = 0
  const { store, events, start } = loginFlow(t, async path => {
    if (path === statusPath) {
      if (++checks === 1) return new Promise(resolve => { late = resolve })
      return { data: loggedIn }
    }
    return { data: { status: ++polls === 1 ? 'scanned' : 'confirmed', userInfo: loggedIn.userInfo } }
  })
  const initial = store.checkStatus()
  const tick = start()
  await tick()
  assert.equal(store.isLoggedIn, false)
  await tick()
  await tick()
  late({ data: guest })
  await initial
  assert.deepEqual(events, ['scanned', 'verifying', 'confirmed'])
  assert.equal(checks, 2)
  assert.equal(polls, 2)
  assert.equal(store.userInfo.name, loggedIn.userInfo.name)
  assert.equal(store.isVip, true)
  assert.equal(store.qrCheckInterval, null)
})

test('登录凭据缺失只报一次，不能再查已消费的二维码', async t => {
  let count = 0
  const message = '手机已确认，但未取得登录凭据，请重新扫码'
  const { start, events, store } = loginFlow(t, async () => {
    if (++count > 1) return { data: { status: 'expired' } }
    throw { response: { data: { retryable: false, error: message } } }
  })
  const tick = start()
  await tick()
  await tick()
  assert.equal(store.isLoggedIn, false)
  assert.equal(count, 1)
  assert.deepEqual(events, [message])
})

test('确认后状态接口短暂断网只重试本机会话，不重复请求二维码', async t => {
  let checks = 0, polls = 0
  const { start, events, store } = loginFlow(t, async path => {
    if (path !== statusPath) {
      polls++
      return { data: { status: 'confirmed' } }
    }
    if (++checks === 1) throw new Error('timeout')
    return { data: loggedIn }
  })
  const tick = start()
  await tick()
  assert.equal(store.isLoggedIn, false)
  await tick()
  assert.deepEqual(events, ['verifying', 'confirmed'])
  assert.equal(polls, 1)
  assert.equal(checks, 2)
})

test('被拦截的会话不能显示登录成功', async t => {
  const { start, store, events } = loginFlow(t, async path =>
    ({ data: path === statusPath ? guest : { status: 'confirmed' } }))
  await start()()
  assert.match(events[1], /Cookie/)
  assert.equal(store.isLoggedIn, false)
  assert.equal(store.qrCheckInterval, null)
})

test('过期二维码不能接受其他标签页或此前留下的旧会话', async t => {
  const { start, store, events } = loginFlow(t, async (path, options) => {
    if (path !== statusPath) return { data: { status: 'expired' } }
    assert.equal(options.headers['X-QY-QR'], 'test')
    return { data: { ...loggedIn, qrMatched: false } }
  })
  await start()()
  assert.deepEqual(events, ['expired'])
  assert.equal(store.isLoggedIn, false)
})

test('若已保存会话，即使确认响应丢失也不会误报过期', async t => {
  let current = guest
  const { start, store, events } = loginFlow(t, async path =>
    ({ data: path === statusPath ? current : { status: 'expired' } }))
  await start()()
  assert.deepEqual(events, ['expired'])
  current = loggedIn
  await start()()
  assert.deepEqual(events, ['expired', 'confirmed'])
  assert.equal(store.isLoggedIn, true)
})

test('关闭弹窗后丢弃延迟返回的状态，退出后清空用户资料', async t => {
  let finish
  const { start, store, events } = loginFlow(t, async path => {
    if (path === statusPath) return new Promise(resolve => { finish = resolve })
    return { data: { status: 'confirmed' } }
  })
  const tick = start()
  const pending = tick()
  await flush()
  store.stopQRPolling()
  finish({ data: loggedIn })
  await pending
  assert.deepEqual(events, ['verifying'])
  assert.equal(store.isLoggedIn, false)
  store.applyStatus(loggedIn)
  store.userDetail = { coins: 5 }
  t.mock.method(api, 'post', async () => ({}))
  await store.logout()
  assert.equal(store.userDetail, null)
  assert.equal(store.userInfo, null)
  assert.equal(store.isVip, false)
})

test('兼容保存拒绝超大或未知大小文件，只有失败项时也可清除', async t => {
  const store = useDownloadStore()
  let size
  const network = t.mock.method(global, 'fetch', async () => { throw Error('unexpected') })
  t.mock.method(api, 'post', async () => ({ data: { data: { mode: 'direct', qn: 80,
    size, urls: ['https://test.bilivideo.com/1.mp4'], fileName: 'test.mp4' } } }))
  for (size of [0, NaN, 512 * 1024 ** 2]) {
    await store.createTask('test', 'test.mp4')
    await flush()
  }
  assert.equal(network.mock.callCount(), 0)
  assert.equal(store.finishedCount, 3)
  assert.equal(store.completedCount, 0)
  assert.ok(store.taskList.every(task => task.status === 'error' && task.stage.includes('256 MB')))
  store.clearFinished()
  assert.equal(store.totalCount, 0)
})

test('组件接手后失联可超时释放队列，心跳续期，取消不再重复保存', async t => {
  const store = useDownloadStore()
  const ports = []
  function set(obj, name, value) {
    const before = Object.getOwnPropertyDescriptor(obj, name)
    Object.defineProperty(obj, name, { configurable: true, value })
    t.after(() => before ? Object.defineProperty(obj, name, before) : delete obj[name])
  }
  set(global, 'location', { href: 'https://site.example/' })
  set(global, 'isSecureContext', true)
  set(global, 'document', { createElement: () => ({ remove() {} }) })
  set(navigator, 'serviceWorker', { register: async () => ({ active: {
    state: 'activated', postMessage(_, [port]) {
      ports.push(port)
      port.postMessage({ state: 'claimed' })
      port.postMessage({ state: 'streaming' })
    }
  } }) })
  t.after(() => ports.forEach(p => p.close()))
  const network = t.mock.method(global, 'fetch', () => { throw Error('unexpected') })
  t.mock.method(api, 'post', async () => ({ data: { data: { mode: 'direct', qn: 80,
    size: 40, urls: ['https://test.bilivideo.com/1.mp4'], fileName: 'test.mp4' } } }))
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const settle = async () => { for (let i = 0; i < 8; i++) await flush() }
  for (let i = 0; i < 4; i++) await store.createTask(String(i), 'test.mp4')
  await settle()
  assert.equal(store.pendingCount, 1)
  t.mock.timers.tick(60000)
  ports[0].postMessage({ state: 'alive' })
  await settle()
  t.mock.timers.tick(31000)
  await settle()
  assert.equal(ports.length, 4)
  assert.equal(store.pendingCount, 0)
  assert.equal(store.activeCount, 2)
  assert.equal(store.taskList.filter(t => t.stage.includes('失去响应')).length, 2)
  for (const task of store.taskList) await store.cancelTask(task.id)
  assert.equal(store.activeCount, 0)
  assert.equal(network.mock.callCount(), 0)
})

test('清理输入后忽略迟到解析结果，复制直链关闭中转和下载记账', async t => {
  const store = useVideoStore()
  const late = Promise.withResolvers()
  t.mock.method(api, 'post', async (path, body, opts) => {
    if (path === '/api/parse') return late.promise
    assert.equal(body.intent, 'copy')
    assert.equal(body.relay, false)
    assert.equal(opts.timeout, 45000)
    return { data: { data: { mode: 'direct' } } }
  })
  const old = store.parseVideo('A')
  store.clearResult()
  late.resolve({ data: { data: { title: 'A' }, success: true } })
  await old
  assert.equal(store.currentResult, null)
  assert.equal(store.history.length, 0)
  const { requestDownload } = await vite.ssrLoadModule('/src/services/browserDownload.ts')
  await requestDownload('x', 80, 'mp4', 'title', undefined, false, 'copy')
})
