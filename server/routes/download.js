/**
 * 下载路由
 * download/progress/cancel/task/file/audio/cover/video-only/direct-links/stream/yt-dlp download
 */
const express = require('express')
const fs = require('fs')
const { randomUUID } = require('node:crypto')
const multiPlatformService = require('../services/multiPlatformService')
const { browserDownload, desktopRequest } = require('../services/browserDownload')
const { fromEnvironment } = require('../services/mediaRelay')
const { canonical } = require('../helpers/videoInput')
const { getSessionCookies } = require('../helpers/bilibili')
const bilibiliService = require('../services/bilibiliService')
const ytdlpService = require('../services/ytdlpService')

module.exports = function createDownloadRoutes({ loginSessions, downloadProgress, logDownload }) {
  const router = express.Router()
  const files = new Map()
  const relay = fromEnvironment(process.env)
  if (relay) router.post('/media-relay', relay.serve)
  router.use(['/bilibili/download-task', '/bilibili/download'], (req, res, next) => {
    try {
      const { url, qn = 80, format = 'mp4' } = (req.method === 'GET' ? req.query : req.body) || {}
      canonical(url)
      bilibiliService.checkFormat(format)
      if (!/^[1-9]\d{0,2}$/.test(String(qn))) throw new Error('画质参数有误')
    } catch (error) {
      return res.status(400).json({ success: false, error: error.message })
    }
    if (bilibiliService.activeDownloads.size >= 6) {
      return res.status(429).json({ success: false, error: '服务器正在处理其他下载，请稍后再试' })
    }
    next()
  })

  router.get('/bilibili/capabilities', (req, res) => {
    res.set('Cache-Control', 'private, no-store').json({ success: true, audio: desktopRequest(req) })
  })

  // 仅保留本次下载的摘要，完成、取消或失败即释放。复制直链不分配回执。
  const receipts = new Map()
  function track(req, plan, page, info) {
    const result = relay && req.body.intent !== 'copy' && req.body.relay === true ? relay.issue(req, plan, page) : plan
    if (req.body.intent !== 'save') return result
    const now = Date.now()
    for (const [key, entry] of receipts) {
      if (entry.expires > now && receipts.size < 4096) break
      receipts.delete(key)
    }
    const receipt = randomUUID()
    receipts.set(receipt, { ip: req.ip, expires: now + 7200000, relayToken: result.relayToken,
      video: { title: String(info.title || '').slice(0, 160), author: String(info.owner?.name || '').slice(0, 64),
        bvid: info.bvid, url: info.url || page } })
    return { ...result, receipt }
  }

  router.post('/bilibili/save-result', (req, res) => {
    const entry = receipts.get(req.body?.receipt)
    if (entry && entry.ip === req.ip) {
      receipts.delete(req.body.receipt)
      relay?.release(req, entry.relayToken)
      if (req.body.completed === true && entry.expires > Date.now()) logDownload?.(req, entry.video, loginSessions)
    }
    res.json({ success: true })
  })

  router.post('/bilibili/local-download', async (req, res) => {
    res.set('Cache-Control', 'private, no-store')
    const desktop = desktopRequest(req)
    const client = new AbortController()
    const closed = () => client.abort()
    res.once('close', closed)
    const deadline = AbortSignal.timeout(40000)
    const signal = AbortSignal.any([client.signal, deadline])
    try {
      const data = await browserDownload(req.body || {}, getSessionCookies(req, loginSessions), desktop,
        (plan, page, info) => track(req, plan, page, info), signal)
      signal.throwIfAborted()
      res.json({ success: true, data })
    } catch (error) {
      if (client.signal.aborted) return
      if (deadline.aborted) return res.status(504).json({ success: false, error: '获取播放地址超时，请稍后重试' })
      const badInput = error.status === 400
      res.status(badInput ? 400 : 502).json({ success: false,
        error: badInput ? error.message : '暂时获取不到直连地址，请重试' })
    } finally {
      res.off('close', closed)
    }
  })

  // 视频下载（支持画质选择）
  router.get('/bilibili/download', async (req, res) => {
    try {
      const { url, qn = 80, format = 'mp4', nameFormat = 'title' } = req.query
      if (!url) return res.status(400).json({ success: false, error: '请提供视频链接' })

      const cookies = getSessionCookies(req, loginSessions)
      const taskId = randomUUID()
      downloadProgress.set(taskId, { status: 'starting', percent: 0, stage: '准备中...', videoPercent: 0, audioPercent: 0 })
      await bilibiliService.downloadWithQuality(url, parseInt(qn), cookies, res, format, nameFormat, taskId)
    } catch (error) {
      console.error('[Download] 错误:', error.message)
      if (!res.headersSent) res.status(500).json({ success: false, error: error.message })
    }
  })

  // 获取下载进度
  router.get('/download-progress/:taskId', (req, res) => {
    res.set('Cache-Control', 'no-store')
    const progress = downloadProgress.get(req.params.taskId)
    res.json({ success: true, data: progress || { status: 'unknown', percent: 0 } })
  })

  // 取消下载任务
  router.post('/cancel-download/:taskId', (req, res) => {
    try {
      const { taskId } = req.params
      const cancelled = bilibiliService.cancelDownload(taskId)
      res.json({ success: true, cancelled })
    } catch (error) {
      res.status(500).json({ success: false, error: error.message })
    }
  })

  // 创建下载任务（异步，返回 taskId 供前端轮询）
  router.post('/bilibili/download-task', async (req, res) => {
    try {
      const { url, qn = 80, format = 'mp4', nameFormat = 'title' } = req.body
      if (!url) return res.status(400).json({ success: false, error: '请提供视频链接' })

      const cookies = getSessionCookies(req, loginSessions)
      const taskId = randomUUID()
      downloadProgress.set(taskId, { status: 'starting', percent: 0, stage: '准备中...', videoPercent: 0, audioPercent: 0 })
      res.json({ success: true, taskId })

      bilibiliService.downloadWithQualityAsync(url, parseInt(qn), cookies, format, nameFormat, taskId)
        .then(result => {
          const fileId = randomUUID()
          files.set(fileId, result)
          setTimeout(() => {
            files.delete(fileId)
            result.dispose()
          }, 30 * 60 * 1000).unref()
          downloadProgress.set(taskId, {
            status: 'completed', percent: 100, stage: '下载完成',
            fileName: result.fileName, qn: result.qn,
            totalMB: (result.size / 1048576).toFixed(4),
            downloadUrl: '/api/download-file/' + fileId,
          })
        })
        .catch((error) => {
          downloadProgress.set(taskId, { status: 'error', percent: 0, stage: '下载失败', error: error.message })
        })
    } catch (error) {
      res.status(500).json({ success: false, error: error.message })
    }
  })

  // 下载已完成的文件
  router.get('/download-file/:fileId', (req, res) => {
    const file = files.get(req.params.fileId)
    if (!file || !fs.existsSync(file.filePath)) {
      return res.status(404).json({ success: false, error: '文件不存在或已过期' })
    }
    res.set('Cache-Control', 'private, no-store')
    res.once('finish', () => {
      if (res.statusCode !== 200 || file.counted) return
      file.counted = true
      logDownload?.(req, { title: file.fileName }, loginSessions)
    })
    res.download(file.filePath, file.fileName)
  })

  // 音频下载
  router.get('/bilibili/download/audio', async (req, res) => {
    try {
      const { url, qn = 80 } = req.query
      if (!url) return res.status(400).json({ success: false, error: '请提供视频链接' })
      const cookies = getSessionCookies(req, loginSessions)
      await bilibiliService.downloadAudio(url, parseInt(qn), cookies, res)
    } catch (error) {
      if (!res.headersSent) res.status(500).json({ success: false, error: error.message })
    }
  })

  // 封面下载
  router.get('/bilibili/download/cover', async (req, res) => {
    try {
      const { url } = req.query
      if (!url) return res.status(400).json({ success: false, error: '请提供视频链接' })
      await bilibiliService.downloadCover(url, res)
    } catch (error) {
      if (!res.headersSent) res.status(500).json({ success: false, error: error.message })
    }
  })

  // 视频下载（无音频）
  router.get('/bilibili/download/video-only', async (req, res) => {
    try {
      const { url, qn = 80 } = req.query
      if (!url) return res.status(400).json({ success: false, error: '请提供视频链接' })
      const cookies = getSessionCookies(req, loginSessions)
      await bilibiliService.downloadVideoOnly(url, parseInt(qn), cookies, res)
    } catch (error) {
      if (!res.headersSent) res.status(500).json({ success: false, error: error.message })
    }
  })

  // 获取视频/音频直接下载链接
  router.get('/bilibili/direct-links', async (req, res) => {
    try {
      const { url, qn = 80 } = req.query
      if (!url) return res.status(400).json({ success: false, error: '请提供视频链接' })
      const cookies = getSessionCookies(req, loginSessions)
      const links = await bilibiliService.getDirectLinks(url, parseInt(qn), cookies)
      res.json({ success: true, data: links })
    } catch (error) {
      res.status(500).json({ success: false, error: error.message })
    }
  })

  // 流式代理下载
  router.get('/bilibili/stream', async (req, res) => {
    try {
      const { url, qn = 80, type = 'video', format } = req.query
      if (!url) return res.status(400).json({ success: false, error: '请提供视频链接' })
      const cookies = getSessionCookies(req, loginSessions)
      if (!['video', 'audio'].includes(type) ||
          (format && !(type === 'audio' ? ['m4a', 'mp3', 'aac', 'flac'] : ['m4s', 'mp4', 'webm', 'flv', 'mkv']).includes(format))) {
        return res.status(400).json({ success: false, error: '流格式不受支持' })
      }
      const links = await bilibiliService.getDirectLinks(url, parseInt(qn), cookies)
      const targetUrl = type === 'audio' ? links.audioUrl : links.videoUrl
      if (!targetUrl) return res.status(400).json({ success: false, error: `无法获取${type === 'audio' ? '音频' : '视频'}链接` })
      const ext = format || (type === 'audio' ? 'm4a' : 'm4s')
      const filename = `${links.title}_${type}.${ext}`
      if (format && format !== (type === 'audio' ? 'm4a' : 'm4s')) {
        await bilibiliService.streamWithFormat(targetUrl, res, filename, type, format)
      } else {
        await bilibiliService.streamProxy(targetUrl, res, filename)
      }
    } catch (error) {
      if (!res.headersSent) res.status(500).json({ success: false, error: error.message })
    }
  })

  // 用户投稿处理（旧版兼容）
  router.get('/bilibili/user-videos', async (req, res) => {
    try {
      const { uid } = req.query
      if (!/^[1-9]\d{0,18}$/.test(uid)) return res.status(400).json({ success: false, error: '请提供用户UID' })
      const cookies = getSessionCookies(req, loginSessions)
      const result = await multiPlatformService.parseBilibiliUserVideos(uid, cookies)
      res.json(result)
    } catch (error) {
      res.status(500).json({ success: false, error: error.message })
    }
  })

  // yt-dlp 下载
  router.get('/ytdlp/download', async (req, res) => {
    try {
      let { url, format = 'best' } = req.query
      if (!url) return res.status(400).json({ success: false, error: '请提供视频链接' })
      let isBilibili = false
      try { canonical(url); isBilibili = true } catch { /* 其他平台只交给外部工具 */ }
      if (!isBilibili && !/^https?:\/\//i.test(url)) return res.status(400).json({ success: false, error: '链接无效' })
      if (isBilibili) {
        await bilibiliService.downloadWithQuality(url, 80, getSessionCookies(req, loginSessions), res)
        return
      }
      const check = await ytdlpService.checkAvailable()
      if (!check.available) return res.status(503).json({ success: false, error: '服务器未配置此下载功能' })
      await ytdlpService.downloadVideoStream(url, format, res)
    } catch (error) {
      if (!res.headersSent) res.status(500).json({ success: false, error: error.message })
    }
  })

  return router
}
