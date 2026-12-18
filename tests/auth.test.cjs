const { test, before, after, afterEach } = require('node:test')
const { once } = require('node:events')
const assert = require('node:assert/strict')
const express = require('express')
const cookieParser = require('cookie-parser')
const axios = require('axios')
const createAuthRoutes = require('../server/routes/auth')

const sessions = new Map()
const originalGet = axios.get
const ticket = 'https://passport.biligame.com/x/passport-login/web/crossDomain?ticket=one-use'
const headers = [
  'DedeUserID=1234; Path=/; Expires=Wed, 01 Jan 2031 00:00:00 GMT',
  'SESSDATA=value%2C%2A+abc==; Path=/; HttpOnly; Secure',
  'bili_jct=secret; Path=/',
  'unrelated=ignore; Path=/',
]
const nav = { code: 0, data: { isLogin: true, uname: '扫码测试', mid: 1234,
  vipStatus: 1, vipType: 2, face: '//i0.hdslb.com/avatar.jpg' } }
let server, base
before(async () => {
  const app = express()
  app.use(cookieParser(), createAuthRoutes({ loginSessions: sessions }))
  server = app.listen(0, '127.0.0.1')
  await once(server, 'listening')
  base = 'http://127.0.0.1:' + server.address().port + '/bilibili/'
})
after(() => server.close())
afterEach(() => { axios.get = originalGet; sessions.clear() })

function fixture({ url = ticket, cookies = headers, exchange, account = nav } = {}) {
  const calls = []
  axios.get = async (path, config) => {
    calls.push([path, config])
    if (path.includes('/qrcode/poll?')) return {
      data: { code: 0, data: { code: 0, url, refresh_token: 'unused-token' } },
      headers: { 'set-cookie': cookies },
    }
    if (path.endsWith('/nav')) return { data: account }
    if (path === ticket && exchange) return exchange()
    throw new Error('unexpected request')
  }
  return calls
}

const poll = () => fetch(base + 'qrcode/check?key=sample')
const readStatus = async cookie => {
  const response = await fetch(base + 'status', { headers: { cookie } })
  assert.match(response.headers.get('cache-control') || '', /no-store/)
  return response.json()
}

test('新版扫码从轮询响应头建会话，刷新保留账号与会员，退出后立即失效', async () => {
  const calls = fixture()
  const response = await poll()
  const body = await response.json()
  assert.equal(body.status, 'confirmed')
  assert.equal(calls.length, 2)
  assert.match(calls[1][0], /\/nav$/)
  assert.equal(calls[1][1].headers.Cookie, 'SESSDATA=value%2C%2A+abc==; bili_jct=secret; DedeUserID=1234')
  const local = response.headers.get('set-cookie')
  assert.match(local, /^bili_session=[a-f0-9]{64};.*HttpOnly.*SameSite=Lax/)
  assert.doesNotMatch(local + JSON.stringify(body), /SESSDATA|secret|one-use|unused-token|value%2C/)
  const cookie = local.split(';')[0]
  const status = await readStatus(cookie)
  for (const key of ['sample', 'old']) {
    const response = await fetch(base + 'status', { headers: { cookie, 'X-QY-QR': key } })
    assert.equal((await response.json()).qrMatched, key === 'sample')
  }
  assert.equal(status.isLoggedIn, true)
  assert.equal(status.userInfo.name, '扫码测试')
  assert.equal(status.userInfo.mid, 1234)
  assert.match(status.userInfo.avatar, /https%3A%2F%2Fi0/)
  assert.equal(status.isVip, true)
  assert.equal(status.vipLabel, '年度大会员')
  assert.equal((await readStatus('')).isLoggedIn, false)
  assert.deepEqual(await readStatus(cookie), status)
  await fetch(base + 'logout', { method: 'POST', headers: { cookie } })
  assert.equal((await readStatus(cookie)).isLoggedIn, false)
  assert.equal(sessions.size, 0)
})

test('仅返回一次性票据时从受信地址的 302 头取会话，不追踪跳转', async () => {
  const calls = fixture({ cookies: [], exchange: () => ({
    status: 302, headers: { 'set-cookie': headers, location: 'https://example.org/' },
  }) })
  assert.equal((await (await poll()).json()).status, 'confirmed')
  assert.equal(calls.length, 3)
  assert.equal(calls[1][0], ticket)
  assert.equal(calls[1][1].maxRedirects, 0)
  assert.equal(calls[1][1].validateStatus(302), true)
  assert.equal(calls[1][1].headers.Cookie, undefined)
  assert.equal(sessions.size, 1)
})

test('旧版二维码保留 SESSDATA 的百分号、加号和等号', async () => {
  const url = 'https://passport.biligame.com/crossDomain?SESSDATA=value%2C%2A+abc==&bili_jct=secret&DedeUserID=1234'
  const calls = fixture({ url, cookies: [] })
  assert.equal((await (await poll()).json()).status, 'confirmed')
  assert.equal(calls.length, 2)
  assert.match(calls[1][1].headers.Cookie, /^SESSDATA=value%2C%2A\+abc==;/)
})

test('空回调地址也能读取响应头，用账号信息补全 UID', async () => {
  fixture({ url: '', cookies: [headers[1], headers[2]] })
  assert.equal((await (await poll()).json()).status, 'confirmed')
  assert.equal([...sessions.values()][0].cookies.DedeUserID, '1234')
})

test('缺少凭据或票据来源不符时终止轮询，不外发请求、不写会话', async () => {
  for (const url of ['', ticket.replace('https:', 'http:'), ticket.replace('.com/', '.com.example.org/'),
    ticket.replace('crossDomain', 'other'), ticket.replace('https://', 'https://name@')]) {
    const calls = fixture({ url, cookies: [] })
    const response = await poll()
    const data = await response.json()
    assert.equal(calls.length, 1)
    assert.equal(response.status, 502)
    assert.equal(data.retryable, false)
    assert.match(data.error, /已确认/)
    assert.doesNotMatch(JSON.stringify(data), /one-use|unused-token|过期/)
    assert.equal(response.headers.get('set-cookie'), null)
    assert.equal(sessions.size, 0)
  }
})

test('账号校验拒绝未登录和 UID 不一致的响应', async () => {
  for (const account of [{ code: -101 }, { code: 0, data: { isLogin: false } },
    { code: 0, data: { ...nav.data, mid: 5678 } }]) {
    fixture({ account })
    const response = await poll()
    assert.equal(response.status, 502)
    assert.equal((await response.json()).retryable, false)
    assert.equal(sessions.size, 0)
  }
})

test('资料接口网络失败时重试资料，不重用扫码票据', async () => {
  const calls = fixture()
  const get = axios.get
  let tries = 0
  axios.get = async (path, config) => {
    if (path.endsWith('/nav') && ++tries === 1) throw new Error('timeout')
    return get(path, config)
  }
  const response = await poll()
  assert.equal((await response.json()).status, 'confirmed')
  assert.equal(tries, 2)
  assert.equal(calls.filter(([url]) => url.includes('/qrcode/poll?')).length, 1)
})

test('用户资料明确返回未登录时清除本地失效会话', async () => {
  fixture()
  const response = await poll()
  const cookie = response.headers.get('set-cookie').split(';')[0]
  fixture({ account: { code: -101, data: { isLogin: false } } })
  const info = await fetch(base + 'userinfo', { headers: { cookie } })
  assert.equal(info.status, 401)
  assert.equal((await readStatus(cookie)).isLoggedIn, false)
})

test('兑换失败不把票据或请求错误发回浏览器', async () => {
  fixture({ cookies: [], exchange: () => { throw new Error('secret ' + ticket) } })
  const response = await poll()
  assert.equal(response.status, 502)
  assert.doesNotMatch(await response.text(), /one-use|secret/)
  assert.equal(sessions.size, 0)
})
