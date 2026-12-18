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
  if (!data || data.is_preview || data.isPreview || data.durl?.length !== 1) return null
  const part = data.durl[0]
  const durations = [Number(data.timelength), Number(part.length)].filter(n => n > 0)
  if (!durations.length || durations.some(ms => ms + 1000 < info.duration * 1000)) return null
  if (!Number.isSafeInteger(part.size) || part.size < 1 || !Number.isInteger(data.quality) || data.quality < 1) return null
  const urls = [...new Set([part.url, ...(part.backup_url || part.backupUrl || [])].map(mediaUrl).filter(Boolean))].slice(0, 4)
  if (!urls.length) return null
  const name = [info.title || 'video']
  const author = info.owner?.name
  if (author && nameFormat === 'title-author') name.push(author)
  if (author && nameFormat === 'author-title') name.unshift(author)
  name.unshift(bilibili.getQualityName(data.quality))
  const fileName = Array.from(name.join('_').replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')).slice(0, 120).join('') + '.mp4'
  return { mode: 'direct', urls, fileName, size: part.size, qn: data.quality }
}

// 只访问视频元数据和播放器 JSON。媒体 URL 直接交给浏览器，不在这里探测或下载。
async function browserDownload({ url, qn = 80, format = 'mp4', nameFormat = 'title' }, cookies, desktop) {
  if (!Number.isInteger(qn) || qn < 1 || qn > 127) throw invalid('画质参数有误')
  bilibili.checkFormat(format)
  const link = await resolveInput(url)
  if (desktop && (format !== 'mp4' || qn > 80)) return { mode: 'native' }
  if (format !== 'mp4') throw invalid('该格式需要使用 Windows 本机版处理，网页可直接保存 MP4')
  const isVideo = link.startsWith('https://')
  let info, params
  if (isVideo) {
    info = await loadInfo(link, cookies)
    params = { bvid: info.bvid, cid: info.cid }
  } else {
    const { ep } = await bangumi.resolveEpisode(link, cookies)
    info = ep
    params = { ep_id: ep.epId, cid: ep.cid }
  }
  const path = isVideo ? '/x/player/playurl' : '/pgc/player/web/playurl'
  const { data } = await axios.get('https://api.bilibili.com' + path, {
    params: { ...params, platform: 'html5', qn: Math.min(qn, 80), high_quality: 1, fnval: 1 },
    headers: cookies ? getAuthHeaders(cookies) : BILIBILI_HEADERS,
    timeout: 8500, maxRedirects: 0, maxContentLength: 1024 * 1024
  })
  const plan = data?.code === 0 && directPlan(isVideo ? data.data : data.result, info, nameFormat)
  if (plan && plan.qn === qn) return { ...plan, desktop }
  if (desktop) return { mode: 'native' }
  if (plan && [16, 32, 64, 80].includes(plan.qn) && plan.qn < qn) {
    return { mode: 'alternative', qn: plan.qn }
  }
  throw invalid('片源未提供完整的直连 MP4，请使用 Windows 本机版')
}

module.exports = { browserDownload, desktopRequest, directPlan }
