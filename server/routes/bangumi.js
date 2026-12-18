/**
 * 番剧/电影/纪录片路由
 */
const express = require('express')
const { getSessionCookies } = require('../helpers/bilibili')
const bangumiService = require('../services/bangumiService')
const { resolveInput, invalid } = require('../helpers/videoInput')

module.exports = function createBangumiRoutes({ loginSessions }) {
  const router = express.Router()

  // POST /api/parse/bangumi — 番剧解析
  router.post('/parse/bangumi', async (req, res) => {
    try {
      const link = await resolveInput(req.body?.url)
      if (link.startsWith('https://')) throw invalid('请提供番剧链接或 ep、ss、md 编号')
      const data = await bangumiService.parseBangumi(link, getSessionCookies(req, loginSessions))
      res.json({ success: true, data })
    } catch (error) {
      res.status(error.status === 400 ? 400 : 502).json({ success: false, error: error.message })
    }
  })

  // GET /api/bangumi/playurl — 获取指定集的播放流
  router.get('/bangumi/playurl', async (req, res) => {
    try {
      const { ep_id, cid, qn } = req.query
      if (!ep_id || !cid) return res.status(400).json({ success: false, error: '缺少 ep_id 或 cid' })

      const cookies = getSessionCookies(req, loginSessions)
      const playInfo = await bangumiService.getPlayUrl(parseInt(ep_id), parseInt(cid), parseInt(qn) || 120, cookies)

      res.json({ success: true, data: playInfo })
    } catch (error) {
      console.error('[Bangumi] 播放流获取失败:', error.message)
      res.status(500).json({ success: false, error: error.message })
    }
  })

  return router
}
