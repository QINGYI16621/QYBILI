/**
 * 番剧/电影/纪录片解析服务
 * 支持 ep/ss 链接 → 获取季信息 + 剧集列表 + 播放流
 */
const axios = require('axios')
const { invalid } = require('../helpers/videoInput')
const { BILIBILI_HEADERS, getAuthHeaders } = require('../helpers/bilibili')

// 画质映射
const QN_MAP = {
  127: '8K', 126: '杜比视界', 125: 'HDR', 120: '4K',
  116: '1080P60', 112: '1080P+', 80: '1080P', 64: '720P',
  32: '480P', 16: '360P',
}

/**
 * 从 URL 中提取 ep_id 或 season_id
 */
function extractBangumiId(url) {
  const epMatch = url.match(/ep(\d+)/i)
  if (epMatch) return { type: 'ep', id: parseInt(epMatch[1]) }

  const ssMatch = url.match(/ss(\d+)/i)
  if (ssMatch) return { type: 'ss', id: parseInt(ssMatch[1]) }

  const mdMatch = url.match(/md(\d+)/i)
  if (mdMatch) return { type: 'md', id: parseInt(mdMatch[1]) }

  return null
}

/**
 * 检测 URL 是否为番剧链接
 */
function isBangumiUrl(url) {
  return /bangumi\/play|ep\d+|ss\d+|md\d+/i.test(url)
}

/**
 * 获取番剧季信息（含所有剧集）
 */
async function getSeasonInfo(bangumiId, cookies, signal) {
  const headers = cookies ? getAuthHeaders(cookies) : { ...BILIBILI_HEADERS }

  let params = {}
  if (bangumiId.type === 'ep') params.ep_id = bangumiId.id
  else if (bangumiId.type === 'ss') params.season_id = bangumiId.id
  else if (bangumiId.type === 'md') {
    // media_id 与 season_id 是不同编号，先用公开的媒体信息定位季。
    const { data } = await axios.get('https://api.bilibili.com/pgc/review/user', {
      signal, params: { media_id: bangumiId.id }, headers: BILIBILI_HEADERS, timeout: 8000, maxRedirects: 0,
    })
    const seasonId = Number(data?.result?.media?.season_id)
    if (data?.code !== 0 || !Number.isSafeInteger(seasonId) || seasonId <= 0) {
      throw invalid('没有找到该媒体编号对应的番剧')
    }
    params.season_id = seasonId
  } else throw invalid('无法识别番剧编号')

  const res = await axios.get('https://api.bilibili.com/pgc/view/web/season', {
    signal, params, headers, timeout: 10000, maxRedirects: 0,
  })

  if (res.data?.code !== 0) {
    throw new Error(res.data?.message || '获取番剧信息失败')
  }

  const data = res.data.result
  return {
    seasonId: data.season_id,
    mediaId: data.media_id,
    title: data.title,
    cover: data.cover,
    description: data.evaluate || data.description || '',
    type: data.type, // 1:番剧 2:电影 3:纪录片 4:国创 5:电视剧
    typeName: data.type_name || '',
    rating: data.rating?.score || null,
    ratingCount: data.rating?.count || 0,
    areas: (data.areas || []).map(a => a.name).join('/'),
    pubTime: data.publish?.pub_time || '',
    totalEpisodes: data.total || 0,
    episodes: (data.episodes || []).map(ep => ({
      epId: ep.id,
      title: ep.share_copy || ep.long_title || ep.title,
      longTitle: ep.long_title || '',
      shortTitle: ep.title || '',
      cover: ep.cover,
      duration: ep.duration ? Math.floor(ep.duration / 1000) : 0,
      cid: ep.cid,
      bvid: ep.bvid,
      aid: ep.aid,
      badgeText: ep.badge || '',
    })),
    sections: (data.section || []).map(sec => ({
      title: sec.title,
      episodes: (sec.episodes || []).map(ep => ({
        epId: ep.id,
        title: ep.share_copy || ep.long_title || ep.title,
        longTitle: ep.long_title || '',
        cover: ep.cover,
        duration: ep.duration ? Math.floor(ep.duration / 1000) : 0,
        cid: ep.cid,
        bvid: ep.bvid,
        aid: ep.aid,
        badgeText: ep.badge || '',
      })),
    })),
  }
}

// 解析与下载共享同一选集规则。EP 也可能位于预告、花絮或其他附加区。
async function resolveEpisode(link, cookies, signal) {
  const id = extractBangumiId(link)
  if (!id || !Number.isSafeInteger(id.id) || id.id <= 0) throw invalid('无法识别番剧编号')
  const season = await getSeasonInfo(id, cookies, signal)
  const all = [...season.episodes, ...season.sections.flatMap(section => section.episodes)]
  const ep = id.type === 'ep' ? all.find(item => Number(item.epId) === id.id) : all[0]
  if (!ep) throw invalid('没有找到指定剧集')
  return { season, ep }
}

async function parseBangumi(link, cookies) {
  const { season, ep } = await resolveEpisode(link, cookies)
  let play
  try {
    play = await getPlayUrl(ep.epId, ep.cid, 120, cookies)
  } catch { /* 未获取播放流时仍提供剧集信息，不猜测画质。 */ }
  return {
    platform: '哔哩哔哩', isBangumi: true, ...season, currentEp: ep,
    seasonTitle: season.title, title: ep.title || season.title, cover: ep.cover || season.cover,
    maxQuality: play?.maxQuality || 0, qualities: play?.qualities || [],
    duration: ep.duration, thumbnail: ep.cover || season.cover, bvid: ep.bvid, cid: ep.cid,
    url: 'https://www.bilibili.com/bangumi/play/ep' + ep.epId,
  }
}

/**
 * 获取番剧播放流（画质列表 + 下载 URL）
 */
async function getPlayUrl(epId, cid, qn, cookies, signal) {
  const headers = cookies ? getAuthHeaders(cookies) : { ...BILIBILI_HEADERS }

  const res = await axios.get('https://api.bilibili.com/pgc/player/web/playurl', {
    params: { ep_id: epId, cid, qn: qn || 120, fnval: 4048, fourk: 1 },
    signal, headers, timeout: 10000, maxRedirects: 0,
  })

  if (res.data?.code !== 0) {
    throw new Error(res.data?.message || '获取播放流失败')
  }

  const data = res.data.result
  // accept_quality 可能包含当前账号没有权限使用的档位。仅列出实际返回的视频轨。
  const ids = (data.dash?.video || []).filter(v => v.baseUrl || v.base_url)
    .map(v => v.id).filter(Number.isFinite)
  const qualities = [...new Set(ids)].sort((a, b) => b - a).map(qn => ({
    qn, label: QN_MAP[qn] || String(qn), needVip: qn > 80, needLogin: qn >= 64,
  }))

  return {
    qualities,
    dash: data.dash || null,
    timelength: data.timelength, is_preview: data.is_preview || data.isPreview,
    is_drm: data.is_drm, drm_type: data.drm_type,
    maxQuality: qualities[0]?.qn || 0,
  }
}

module.exports = {
  extractBangumiId,
  isBangumiUrl,
  getSeasonInfo,
  resolveEpisode,
  parseBangumi,
  getPlayUrl,
  QN_MAP,
}
