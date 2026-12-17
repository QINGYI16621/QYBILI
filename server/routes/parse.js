/**
 * 视频解析路由
 * 单个解析 / 批量解析 / yt-dlp 信息
 */
const express = require('express')
const axios = require('axios')
const { BILIBILI_HEADERS, getAuthHeaders, getSessionCookies } = require('../helpers/bilibili')
const multiPlatformService = require('../services/multiPlatformService')
const ytdlpService = require('../services/ytdlpService')
const bangumiService = require('../services/bangumiService')

module.exports = function createParseRoutes({ loginSessions, logDownload }) {
  const router = express.Router()

  // B站视频解析逻辑（内部函数）
  const { canonical, resolveInput, loadInfo, invalid } = require('../helpers/videoInput')

  async function parseBilibiliVideo(url, cookies) {
    const link = await resolveInput(url)
    if (!link.startsWith('https://')) {
      const id = bangumiService.extractBangumiId(link)
      if (!id) throw invalid('无法识别此番剧链接')
      const season = await bangumiService.getSeasonInfo(id, cookies)
      const ep = id.type === 'ep' ? season.episodes.find(e => e.epId === id.id) : season.episodes[0]
      if (!ep) throw invalid('没有找到指定剧集')
      let play
      try {
        play = await bangumiService.getPlayUrl(ep.epId, ep.cid, 120, cookies)
      } catch { /* 部分番剧只提供公开元数据 */ }
      return {
        platform: '哔哩哔哩', isBangumi: true, ...season, currentEp: ep,
        maxQuality: play?.maxQuality || 0, qualities: play?.qualities || [],
        duration: ep.duration, thumbnail: ep.cover || season.cover, bvid: ep.bvid, cid: ep.cid, url: 'https://www.bilibili.com/bangumi/play/ep' + ep.epId,
      }
    }
    const info = await loadInfo(link, cookies)
    const headers = cookies ? getAuthHeaders(cookies) : BILIBILI_HEADERS
    const { bvid, cid } = info
    let maxQuality = 0
    const qualities = []
    try {
      const { data } = await axios.get('https://api.bilibili.com/x/player/playurl', {
        params: { bvid, cid, qn: 120, fnval: 4048, fourk: 1, platform: 'pc' },
        headers, timeout: 8000
      })
      const labels = { 127: '8K', 120: '4K', 116: '1080P高帧率', 112: '1080P+', 80: '1080P', 64: '720P', 32: '480P', 16: '360P' }
      const ids = new Set((data?.data?.dash?.video || []).map(v => v.id).filter(Number.isFinite))
      for (const qn of [...ids].sort((a, b) => b - a)) {
        qualities.push({ qn, label: labels[qn] || String(qn), needVip: qn > 80, needLogin: qn >= 64 })
      }
      maxQuality = qualities[0]?.qn || 0
    } catch (e) {
      console.log('[Parse] 画质探测失败:', e.message)
    }

    return {
      title: info.title, description: info.desc, cover: info.pic,
      duration: info.duration, pubdate: info.pubdate,
      author: info.owner?.name, authorMid: info.owner?.mid, authorAvatar: info.owner?.face,
      views: info.stat?.view, likes: info.stat?.like, coins: info.stat?.coin,
      favorites: info.stat?.favorite, shares: info.stat?.share, replies: info.stat?.reply,
      danmakus: info.stat?.danmaku, bvid: info.bvid, aid: info.aid, cid: info.cid,
      pages: info.pages, page: info.page, url: info.url, thumbnail: info.pic, platform: '哔哩哔哩', maxQuality, qualities,
      isInteractive: !!(info.interaction || info.rights?.is_stein_gate),
    }
  }

  function failure(error) {
    const status = error.status || error.response?.status
    if (status === 400 || status === 404) return { status, error: error.message, retryable: false }
    const timeout = ['ECONNABORTED', 'ETIMEDOUT'].includes(error.code)
    return {
      status: timeout ? 504 : 502, retryable: true,
      error: timeout ? 'B 站响应超时，请重试' : axios.isAxiosError(error) ? '暂时无法连接 B 站，请稍后重试' : error.message
    }
  }

  router.post('/parse', async (req, res) => {
    try {
      const data = await parseBilibiliVideo(req.body?.url, getSessionCookies(req, loginSessions))
      logDownload(req, data, loginSessions)
      res.json({ success: true, data })
    } catch (error) {
      const err = failure(error)
      res.status(err.status).json({ success: false, ...err })
    }
  })

  router.post('/parse/batch', async (req, res) => {
    const urls = req.body?.urls
    if (!Array.isArray(urls) || !urls.length || urls.length > 50) {
      return res.status(400).json({ success: false, error: '请提供 1 至 50 个视频链接' })
    }
    const cookies = getSessionCookies(req, loginSessions)
    const pending = new Map()
    const results = new Array(urls.length)
    let next = 0
    async function worker() {
      while (next < urls.length && !res.destroyed) {
        const index = next++
        const url = urls[index]
        try {
          const key = canonical(url)
          if (!pending.has(key)) pending.set(key, parseBilibiliVideo(key, cookies))
          results[index] = { url, success: true, data: await pending.get(key) }
        } catch (error) {
          results[index] = { url: typeof url === 'string' ? url : '', success: false, ...failure(error) }
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(3, urls.length) }, worker))
    if (!res.destroyed) res.json({ success: true, total: urls.length, results })
  })

  // GET /api/platforms — 平台列表
  router.get('/platforms', (req, res) => {
    try {
      const platforms = multiPlatformService.getSupportedPlatforms()
      res.json({ success: true, platforms })
    } catch { res.json({ success: true, platforms: [] }) }
  })

  // yt-dlp 相关
  router.get('/ytdlp/check', async (req, res) => {
    try {
      const check = await ytdlpService.checkAvailable()
      res.json({ success: true, available: check.available, version: check.version || null, command: check.command || null, ffmpegAvailable: check.ffmpegAvailable || false, error: check.error || null })
    } catch (error) {
      res.json({ success: false, available: false, error: error.message })
    }
  })

  router.post('/ytdlp/info', async (req, res) => {
    try {
      const { url } = req.body
      if (!url) return res.status(400).json({ success: false, error: '请提供视频链接' })
      if (typeof url !== 'string' || !/^https?:\/\//i.test(url)) {
        return res.status(400).json({ success: false, error: '链接无效' })
      }
      const info = await ytdlpService.getVideoInfo(url)
      res.json({ success: true, data: { title: info.title, author: info.uploader || info.channel || '未知', duration: info.duration ? ytdlpService.formatDuration(info.duration) : '00:00', thumbnail: info.thumbnail || info.thumbnails?.[0]?.url || '', formats: info.formats || [] } })
    } catch (error) {
      res.status(500).json({ success: false, error: error.message })
    }
  })

  // 暴露 parseBilibiliVideo 供其他路由使用
  router.parseBilibiliVideo = parseBilibiliVideo

  return router
}
