const { before, after, beforeEach, afterEach, test } = require('node:test')
const assert = require('node:assert/strict')
const { setImmediate: flush } = require('node:timers/promises')

let vite, pinia, api, useDownloadStore, useVideoStore
before(async () => {
  const { createServer } = await import('vite')
  pinia = await import('pinia')
  vite = await createServer({ server: { middlewareMode: true, hmr: false, watch: null }, optimizeDeps: { noDiscovery: true } })
  api = (await vite.ssrLoadModule('/src/services/api.ts')).default
  useDownloadStore = (await vite.ssrLoadModule('/src/stores/download.ts')).useDownloadStore
  useVideoStore = (await vite.ssrLoadModule('/src/stores/video.ts')).useVideoStore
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
    status: 'completed', downloadUrl: '/api/download-file/abc', totalMB: '2.50', fileName: '真实文件名.mp3'
  } } }))
  const save = t.mock.method(store, 'triggerBrowserDownload', () => {})
  const ids = await Promise.all([1, 2, 3, 4].map(i => store.createTask('av' + i, '样本.mp3', 32, 'mp3')))
  assert.equal(store.activeCount, 3)
  assert.equal(store.tasks[ids[3]].status, 'pending')
  await Promise.all([timers.get(1)(), timers.get(1)()])
  await flush()
  assert.equal(count, 4)
  assert.equal(store.pendingCount, 0)
  assert.equal(store.activeCount, 3)
  assert.equal(store.tasks[ids[0]].filename, '真实文件名.mp3')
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
  const pending = store.createTask('av170001', '样本.mp4')
  const id = store.taskList[0].id
  await store.cancelTask(id)
  finish({ data: { success: true, taskId: 'late' } })
  await pending
  assert.deepEqual(cancelled, ['/api/cancel-download/late'])
  assert.equal(store.tasks[id].status, 'cancelled')
  assert.equal(store.activeCount, 0)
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
