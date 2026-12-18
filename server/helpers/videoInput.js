const axios = require('axios')
const { BILIBILI_HEADERS, getAuthHeaders } = require('./bilibili')

const shortHosts = new Set(['b23.tv', 'bili22.cn', 'bili2233.cn', 'bili23.cn', 'bili33.cn', 'bili34.cn'])
const videoHosts = new Set(['bilibili.com', 'www.bilibili.com', 'm.bilibili.com'])
const idPattern = /^(BV[a-z0-9]{10}|av[1-9]\d*)(?=$|[/?#&\s，。】])/i

function invalid(message = '请输入有效的 B 站视频链接、BV 号或 AV 号') {
  return Object.assign(new Error(message), { status: 400 })
}

function canonical(input) {
  if (typeof input !== 'string' || !input.trim() || input.length > 4096) throw invalid()
  const raw = input.trim()
  const bare = raw.match(idPattern)
  if (bare) return canonical('https://www.bilibili.com/video/' + raw)
  if (/^(ep|ss|md)[1-9]\d*$/i.test(raw)) return raw.toLowerCase()
  const links = raw.match(/https?:\/\/[^\s<>"'【】。，！？）]+/ig) || []
  if (!links.length && /^(?:[\w.-]+\.)?(?:bilibili\.com|b23\.tv|bili(?:22|23|33|34|2233)\.cn)\//i.test(raw)) {
    links.push('https://' + raw.split(/\s/)[0])
  }
  for (const link of links) {
    let url
    try { url = new URL(link) } catch { continue }
    if (url.port || url.username || url.password) continue
    if (shortHosts.has(url.hostname)) {
      if (!/^\/[a-zA-Z0-9_-]+\/?$/.test(url.pathname)) continue
      return 'https://' + url.hostname + url.pathname
    }
    if (!videoHosts.has(url.hostname)) continue
    const bangumi = url.pathname.match(/^\/bangumi\/(?:play|media)\/((?:ep|ss|md)[1-9]\d*)\/?$/i)
    if (bangumi) return bangumi[1].toLowerCase()
    const id = url.pathname.match(/^\/(?:s\/)?video\/(BV[a-z0-9]{10}|av[1-9]\d*)\/?$/i)?.[1]
    if (!id) continue
    const page = url.searchParams.get('p') ?? '1'
    if (!/^[1-9]\d{0,4}$/.test(page)) throw invalid('分集编号必须为正整数')
    const normalized = (id.slice(0, 2).toLowerCase() === 'bv' ? 'BV' : 'av') + id.slice(2)
    return 'https://www.bilibili.com/video/' + normalized + (page === '1' ? '' : '?p=' + page)
  }
  throw invalid()
}

async function resolveInput(input, client = axios, signal) {
  let link = canonical(input)
  const visited = new Set()
  while (link.startsWith('https://') && shortHosts.has(new URL(link).hostname)) {
    if (visited.has(link) || visited.size === 4) throw invalid('短链接重定向异常，请粘贴视频完整链接')
    visited.add(link)
    const response = await client.get(link, {
      signal, headers: BILIBILI_HEADERS, timeout: 6500, maxRedirects: 0,
      responseType: 'stream', validateStatus: code => code >= 200 && code < 400
    })
    response.data?.destroy?.()
    const location = response.headers.location
    if (!location) throw invalid('短链接没有指向视频，请粘贴完整链接')
    link = canonical(new URL(location, link).href)
  }
  return link
}

function selectPart(info, link) {
  const p = Number(new URL(link).searchParams.get('p') || 1)
  const pages = info.pages || []
  const part = pages.find(item => item.page === p) || (pages[p - 1]?.page == null ? pages[p - 1] : null)
  if (!part && (p !== 1 || pages.length)) throw invalid('视频没有第 ' + p + ' 个分集')
  const cid = part?.cid || info.cid
  if (!cid) throw invalid('视频没有可用的分集')
  const url = 'https://www.bilibili.com/video/' + info.bvid + (p === 1 ? '' : '?p=' + p)
  const title = pages.length > 1 ? info.title + ' · P' + p + (part.part ? ' ' + part.part : '') : info.title
  return { ...info, url, page: p, cid, title, duration: part?.duration ?? info.duration }
}

async function loadInfo(link, cookies, signal) {
  if (!link.startsWith('https://www.bilibili.com/video/')) throw invalid('请使用视频链接')
  const id = new URL(link).pathname.split('/').pop()
  const { data } = await axios.get('https://api.bilibili.com/x/web-interface/view', {
    params: id.startsWith('BV') ? { bvid: id } : { aid: id.slice(2) },
    headers: cookies ? getAuthHeaders(cookies) : BILIBILI_HEADERS,
    signal, timeout: 10000
  })
  if (data?.code !== 0 || !data.data?.bvid) {
    throw Object.assign(new Error(data?.message || '未获取到视频信息'), { status: data?.code === -404 ? 404 : 502 })
  }
  return selectPart(data.data, link)
}

module.exports = { canonical, resolveInput, selectPart, loadInfo, invalid }
