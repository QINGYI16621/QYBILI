const axios = require('axios')
const { resolveInput, loadInfo, invalid } = require('../helpers/videoInput')
const { BILIBILI_HEADERS, getAuthHeaders } = require('../helpers/bilibili')
const bilibili = require('./bilibiliService')
const bangumi = require('./bangumiService')

// 只有 Windows 启动器主动启用原生下载，并且请求必须来自本机页面。
function desktopRequest(req) {
  if (req.app.locals.desktop !== true || !['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress)) return false
  if (req.headers.forwarded || req.headers['x-forwarded-for'] || req.headers['x-forwarded-host']) return false
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(req.hostname)) return false
  return !req.headers.origin || req.headers.origin === 'http://' + req.headers.host
}

function mediaUrl(raw) {
  try {
    const url = new URL(raw)
    if (url.username || url.password || url.port || !/^https?:$/.test(url.protocol)) return null
    if (!/(^|\.)(bilivideo\.com|bilivideo\.cn|akamaized\.net)$/.test(url.hostname)) return null
    url.protocol = 'https:'
    return url.href
  } catch { return null }
}

function directPlan(data, info, nameFormat) {
  if (!data || data.is_preview || data.isPreview || data.is_drm || data.drm_type > 0 || data.durl?.length !== 1) return null
  const part = data.durl[0]
  const durations = [Number(data.timelength), Number(part.length)].filter(n => n > 0)
  if (!durations.length || durations.some(ms => ms + 1000 < info.duration * 1000)) return null
  if (!Number.isSafeInteger(part.size) || part.size < 1 || !Number.isInteger(data.quality) || data.quality < 1) return null
  const urls = [...new Set([part.url, ...(part.backup_url || part.backupUrl || [])].map(mediaUrl).filter(Boolean))].slice(0, 4)
  if (!urls.length) return null
  return { mode: 'direct', urls, fileName: fileName(info, nameFormat, data.quality), size: part.size, qn: data.quality }
}

function fileName(info, nameFormat, quality) {
  const name = [info.title || 'video']
  const author = info.owner?.name
  if (author && nameFormat === 'title-author') name.push(author)
  if (author && nameFormat === 'author-title') name.unshift(author)
  name.unshift(bilibili.getQualityName(quality))
  return Array.from(name.join('_').replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')).slice(0, 120).join('') + '.mp4'
}

// 每条轨道只尝试同一份媒体的主备地址。禁止把 Cookie、请求头或未校验的网址交给页面。
function urlsFor(track) {
  const backup = track.backupUrl ?? track.backup_url
  return [...new Set([track.baseUrl ?? track.base_url, ...(Array.isArray(backup) ? backup : [])]
    .map(mediaUrl).filter(Boolean))].slice(0, 4)
}

function muxPlan(data, info, qn, nameFormat, fallback) {
  const dash = data?.dash
  if (!dash || data.is_preview || data.isPreview || data.is_drm || data.drm_type > 0 ||
      !Array.isArray(dash.video) || !Array.isArray(dash.audio)) return null
  const seconds = Number(info.duration)
  const durations = [Number(dash.duration), data.timelength / 1000].filter(n => Number.isFinite(n) && n > 0)
  if (!(seconds > 0) || !durations.length || durations.some(d => d + 1 < seconds)) return null
  const videos = dash.video.filter(t => t?.id === qn && /^avc[13](\.|$)/i.test(t.codecs) && !t.drm)
  const audios = dash.audio.filter(t => /^mp4a\.40\./i.test(t?.codecs) && !t.drm)
    .sort((a, b) => b.bandwidth - a.bandwidth)
  const video = videos.map(urlsFor).find(urls => urls.length)
  const audio = audios.map(urlsFor).find(urls => urls.length)
  if (!video || !audio) return null
  return {
    mode: 'mux', video, audio, duration: seconds, qn,
    fileName: fileName(info, nameFormat, qn), desktop: false,
    ...(fallback && fallback.qn < qn ? { alternativeQn: fallback.qn } : {})
  }
}

// 只访问视频元数据和播放器 JSON。媒体 URL 直接交给浏览器，不在这里探测或下载。
async function browserDownload({ url, qn = 80, format = 'mp4', nameFormat = 'title', browserMux = false }, cookies, desktop, issue, signal) {
  if (!Number.isInteger(qn) || qn < 1 || qn > 127) throw invalid('画质参数有误')
  bilibili.checkFormat(format)
  const link = await resolveInput(url, axios, signal)
  if (desktop && (format !== 'mp4' || qn > 80)) return { mode: 'native' }
  if (format !== 'mp4') throw invalid('该格式需要使用 Windows 本机版处理，网页可直接保存 MP4')
  const isVideo = link.startsWith('https://')
  let info, params
  if (isVideo) {
    info = await loadInfo(link, cookies, signal)
    params = { bvid: info.bvid, cid: info.cid }
  } else {
    const { ep } = await bangumi.resolveEpisode(link, cookies, signal)
    info = ep
    params = { ep_id: ep.epId, cid: ep.cid }
  }
  const page = isVideo ? 'https://www.bilibili.com/video/' + info.bvid : 'https://www.bilibili.com/bangumi/play/ep' + info.epId
  const deliver = plan => {
    signal?.throwIfAborted()
    return issue ? issue(plan, page, info) : plan
  }
  const path = isVideo ? '/x/player/playurl' : '/pgc/player/web/playurl'
  let plan
  // 手动合并只取分轨，避免直链失败后再次得到相同直链。
  if (desktop || browserMux !== 'only') {
    try {
      const { data } = await axios.get('https://api.bilibili.com' + path, {
        params: { ...params, platform: 'html5', qn: Math.min(qn, 80), high_quality: 1, fnval: 1 },
        headers: cookies ? getAuthHeaders(cookies) : BILIBILI_HEADERS,
        signal, timeout: 8500, maxRedirects: 0, maxContentLength: 1024 * 1024
      })
      plan = data?.code === 0 && directPlan(isVideo ? data.data : data.result, info, nameFormat)
    } catch (error) {
      signal?.throwIfAborted()
      if (!browserMux || desktop || (error.response && error.response.status < 500)) throw error
    }
  }
  if (plan && plan.qn === qn && browserMux !== 'only') return deliver({ ...plan, desktop })
  if (desktop) return { mode: 'native' }
  if (browserMux === true || browserMux === 'only') {
    try {
      const tracks = isVideo
        ? await bilibili.getPlayUrl(info.bvid, info.cid, qn, cookies, info.duration, signal)
        : await bangumi.getPlayUrl(info.epId, info.cid, qn, cookies, signal)
      const mux = muxPlan(tracks, info, qn, nameFormat, plan)
      if (mux) return deliver(mux)
    } catch (error) {
      signal?.throwIfAborted()
      if (browserMux === 'only' && !error.response && !error.isAxiosError) throw invalid('没有可合并的完整分轨，请更换画质或使用本机版')
      if (!plan) throw error
    }
    if (browserMux === 'only') throw invalid('没有可合并的完整分轨，请更换画质或使用本机版')
  }
  if (plan && [16, 32, 64, 80].includes(plan.qn) && plan.qn < qn) {
    return { mode: 'alternative', qn: plan.qn }
  }
  throw invalid('未取得完整 MP4 或可合并的音视频轨，请选择其他画质或使用 Windows 本机版')
}

module.exports = { browserDownload, desktopRequest, directPlan }
