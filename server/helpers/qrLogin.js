const axios = require('axios')
const { BILIBILI_HEADERS, getAuthHeaders } = require('./bilibili')

const fields = ['SESSDATA', 'bili_jct', 'DedeUserID']
const ticketHosts = new Set(['passport.biligame.com', 'passport.bilibili.com'])
const ticketPaths = new Set(['/x/passport-login/web/crossDomain', '/crossDomain'])

// 只取登录所需字段。保留 Set-Cookie 和旧版 URL 中的 %2C、+ 和 = 等原始字符。
function readFields(pairs) {
  const result = {}
  for (const pair of pairs) {
    const eq = pair.indexOf('=')
    if (eq < 1) continue
    const name = pair.slice(0, eq).trim()
    if (!fields.includes(name)) continue
    const value = pair.slice(eq + 1).trim()
    if (!/^[\x21-\x7e]+$/.test(value) || value.includes(';')) continue
    if (name === 'DedeUserID' && !/^\d+$/.test(value)) continue
    result[name] = value
  }
  return result
}

function fromHeaders(headers) {
  const lines = headers?.['set-cookie'] ?? []
  return readFields([].concat(lines).flatMap(line =>
    line.split(/,(?=\s*(?:SESSDATA|bili_jct|DedeUserID)=)/).map(part => part.split(';', 1)[0])
  ))
}

async function readLoginCookies(response) {
  const cookies = fromHeaders(response.headers)
  if (cookies.SESSDATA) return cookies

  const raw = response.data.data.url
  if (!raw || !URL.canParse(raw)) return cookies
  const url = new URL(raw)
  const legacy = readFields(url.search.slice(1).split('&'))
  if (legacy.SESSDATA) return { ...legacy, ...cookies }

  // 新版回调可能只有一次性 ticket。禁止任意地址、跨站跳转和转发其他 Cookie。
  if (url.protocol !== 'https:' || url.username || url.password || url.port ||
      !ticketHosts.has(url.hostname) || !ticketPaths.has(url.pathname) ||
      !url.searchParams.get('ticket')) return cookies

  const exchange = await axios.get(url.href, {
    headers: { ...BILIBILI_HEADERS },
    maxRedirects: 0,
    timeout: 7000,
    validateStatus: status => status >= 200 && status < 400,
  })
  return { ...cookies, ...fromHeaders(exchange.headers) }
}

async function getLoginProfile(cookies) {
  // 只重试可重复读取的用户资料，绝不重新消费已确认的二维码或票据。
  const request = () => axios.get('https://api.bilibili.com/x/web-interface/nav', {
    headers: getAuthHeaders(cookies), timeout: 4500, maxRedirects: 0,
  })
  const { data } = await request().catch(error => {
    if (error.response && error.response.status < 500) throw error
    return request()
  })
  const user = data?.data
  const mid = Number(user?.mid)
  if (data?.code !== 0 || user?.isLogin === false || !Number.isSafeInteger(mid) || mid <= 0 ||
      (cookies.DedeUserID && cookies.DedeUserID !== String(mid))) return null

  const face = user.face?.startsWith('//') ? 'https:' + user.face : user.face
  const avatar = face ? '/api/proxy/avatar?url=' + encodeURIComponent(face) : ''
  const isVip = (user.vipStatus ?? user.vip?.status) === 1
  const labels = { 1: '月度大会员', 2: '年度大会员' }
  return {
    userInfo: { name: user.uname || 'UID ' + mid, avatar, mid },
    isVip, vipLabel: isVip ? labels[user.vipType ?? user.vip?.type] || '大会员' : '',
  }
}

module.exports = { readLoginCookies, getLoginProfile }
