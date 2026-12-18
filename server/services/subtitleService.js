/**
 * 字幕下载服务
 * JSON → SRT 格式转换 + 多语言支持
 */
const axios = require('axios')
const { BILIBILI_HEADERS, getAuthHeaders } = require('../helpers/bilibili')

const bilibili = require('./bilibiliService')

// 缓存只随当前登录会话生存。空结果不缓存，字幕正文不落盘。
const bySession = new WeakMap()

async function getSubtitleList(bvid, cid, cookies) {
  const session = cookies?.SESSDATA ? cookies : null
  const key = JSON.stringify([bvid, cid])
  const cached = session && bySession.get(session)?.get(key)
  if (cached && cached.expires > Date.now()) return cached.list

  const headers = session ? getAuthHeaders(session) : { ...BILIBILI_HEADERS }
  let received = false
  for (const signed of session ? [true, false] : [false]) {
    try {
      const path = signed ? 'wbi/v2' : 'v2'
      const params = signed ? await bilibili.encWbi({ bvid, cid }, session) : { bvid, cid }
      const { data } = await axios.get('https://api.bilibili.com/x/player/' + path, {
        params, headers, timeout: 8000
      })
      const subtitles = data?.data?.subtitle?.subtitles
      if (data?.code !== 0 || !Array.isArray(subtitles)) continue
      received = true
      const list = subtitles.filter(s => s.subtitle_url && s.lan).map(s => ({
        lan: s.lan,
        lanDoc: s.lan_doc,
        url: s.subtitle_url.startsWith('//') ? 'https:' + s.subtitle_url : s.subtitle_url,
        isAi: s.lan.startsWith('ai-'),
      }))
      if (!list.length) continue
      if (session) {
        const cache = bySession.get(session) || new Map()
        if (cache.size >= 50) cache.delete(cache.keys().next().value)
        cache.set(key, { list, expires: Date.now() + 60000 })
        bySession.set(session, cache)
      }
      return list
    } catch {
      // 登录后允许再查一次普通播放器接口。
    }
  }
  if (!received) throw new Error('B 站暂时无法提供字幕列表')
  return []
}

function selectTrack(list, lan) {
  return list.find(s => s.lan === lan)
    || list.find(s => s.lan === 'zh-CN' || s.lan === 'ai-zh')
    || list.find(s => s.lan.startsWith('zh'))
    || list[0]
}

/**
 * 下载字幕内容并转为 SRT
 */
async function downloadAsSrt(subtitleUrl) {
  const res = await axios.get(subtitleUrl, {
    headers: BILIBILI_HEADERS, timeout: 10000,
  })

  const body = res.data?.body || res.data
  if (!Array.isArray(body) || !body.length) throw new Error('字幕内容为空或格式异常')

  return jsonToSrt(body)
}

/**
 * B站字幕 JSON → SRT 格式
 */
function jsonToSrt(items) {
  return items.map((item, i) => {
    const from = formatSrtTime(item.from)
    const to = formatSrtTime(item.to)
    return `${i + 1}\n${from} --> ${to}\n${item.content}\n`
  }).join('\n')
}

/**
 * 秒 → SRT 时间格式 (HH:MM:SS,mmm)
 */
function formatSrtTime(seconds) {
  const millis = Math.round(seconds * 1000)
  const h = Math.floor(millis / 3600000)
  const m = Math.floor(millis / 60000) % 60
  const s = Math.floor(millis / 1000) % 60
  const ms = millis % 1000
  return `${pad(h)}:${pad(m)}:${pad(s)},${pad3(ms)}`
}

function pad(n) { return String(n).padStart(2, '0') }
function pad3(n) { return String(n).padStart(3, '0') }

module.exports = { getSubtitleList, selectTrack, downloadAsSrt }
