/**
 * 登录系统路由
 * 二维码生成 / 扫码检查 / 登录状态 / 登出 / 用户信息
 */
const { randomBytes, createHash } = require('node:crypto')
const qrDigest = key => createHash('sha256').update(key).digest('hex')
const express = require('express')
const { readLoginCookies, getLoginProfile } = require('../helpers/qrLogin')
const axios = require('axios')
const { BILIBILI_HEADERS, getAuthHeaders } = require('../helpers/bilibili')

module.exports = function createAuthRoutes({ loginSessions }) {
  const router = express.Router()

  // 获取登录二维码
  router.get('/bilibili/qrcode', async (req, res) => {
    try {
      const response = await axios.get(
        'https://passport.bilibili.com/x/passport-login/web/qrcode/generate',
        { timeout: 10000, headers: { ...BILIBILI_HEADERS, 'Referer': 'https://www.bilibili.com/' } }
      )
      if (response.data.code === 0) {
        const { url, qrcode_key } = response.data.data
        const qrcodeUrl = await require('qrcode').toDataURL(url, { width: 200, margin: 2 })
        res.set('Cache-Control', 'no-store')
        res.json({ success: true, qrcodeUrl, qrcodeKey: qrcode_key })
      } else {
        throw new Error(response.data.message || '获取二维码失败')
      }
    } catch (error) {
      console.error('[QR] 获取二维码失败:', error.message)
      res.status(500).json({ success: false, error: error.message })
    }
  })

  // 轮询成功的二维码只能消费一次。后续任何建会话错误都必须明确终止轮询。
  router.get('/bilibili/qrcode/check', async (req, res) => {
    res.set('Cache-Control', 'no-store')
    const { key } = req.query
    if (typeof key !== 'string' || !key || key.length > 256) {
      return res.status(400).json({ success: false, retryable: false, error: '二维码无效，请重新获取' })
    }

    let response
    try {
      response = await axios.get(
        `https://passport.bilibili.com/x/passport-login/web/qrcode/poll?qrcode_key=${encodeURIComponent(key)}`,
        { timeout: 10000, headers: { ...BILIBILI_HEADERS }, maxRedirects: 0 }
      )
    } catch {
      return res.status(502).json({ success: false, error: '扫码状态查询失败，请检查网络' })
    }

    const code = response.data?.code === 0 ? response.data.data?.code : undefined
    switch (code) {
      case 86101: return res.json({ success: true, status: 'waiting' })
      case 86090: return res.json({ success: true, status: 'scanned' })
      case 86038: return res.json({ success: true, status: 'expired' })
      case 0: break
      default: return res.status(502).json({ success: false, retryable: false, error: 'B 站未返回有效的扫码状态，请重新获取二维码' })
    }

    function fail(message) {
      // 不输出上游请求地址、票据、响应头或 Axios 错误对象。
      console.warn('[QR] ' + message)
      return res.status(502).json({ success: false, retryable: false, error: message })
    }

    const cookies = await readLoginCookies(response).catch(() => null)
    if (!cookies?.SESSDATA) return fail('手机已确认，但未取得登录凭据，请重新扫码')
    const profile = await getLoginProfile(cookies).catch(() => null)
    if (!profile) return fail('手机已确认，但 B 站账号校验失败，请稍后重新扫码')

    cookies.DedeUserID = String(profile.userInfo.mid)
    const sessionId = randomBytes(32).toString('hex')
    loginSessions.set(sessionId, { cookies, ...profile, qrDigest: qrDigest(key), createdAt: Date.now() })
    if (req.cookies?.bili_session) loginSessions.delete(req.cookies.bili_session)
    res.cookie('bili_session', sessionId, {
      httpOnly: true, secure: req.secure,
      maxAge: 7 * 24 * 60 * 60 * 1000,
      path: '/', sameSite: 'lax',
    })
    res.json({ success: true, status: 'confirmed', ...profile })
  })

  // 检查登录状态
  router.get('/bilibili/status', (req, res) => {
    res.set('Cache-Control', 'private, no-store')
    const session = loginSessions.get(req.cookies?.bili_session)
    if (session?.cookies?.SESSDATA) {
      const qr = req.get('x-qy-qr')
      const match = qr ? { qrMatched: qr.length <= 256 && session.qrDigest === qrDigest(qr) } : {}
      res.json({ success: true, ...match, isLoggedIn: true, isVip: session.isVip, vipLabel: session.vipLabel || '', userInfo: session.userInfo })
    } else {
      res.json({ success: true, isLoggedIn: false })
    }
  })

  // 退出登录
  router.post('/bilibili/logout', (req, res) => {
    const sessionId = req.cookies?.bili_session
    if (sessionId) {
      loginSessions.delete(sessionId)
      res.clearCookie('bili_session')
    }
    res.json({ success: true })
  })

  // 获取用户详细信息
  router.get('/bilibili/userinfo', async (req, res) => {
    res.set('Cache-Control', 'private, no-store')
    try {
      const sessionId = req.cookies?.bili_session
      if (!sessionId || !loginSessions.has(sessionId)) {
        return res.status(401).json({ success: false, error: '未登录' })
      }
      const session = loginSessions.get(sessionId)
      const { cookies } = session
      const headers = getAuthHeaders(cookies)

      const [navRes, upstatRes] = await Promise.all([
        axios.get('https://api.bilibili.com/x/web-interface/nav', { headers, timeout: 8000, maxRedirects: 0 }),
        axios.get(`https://api.bilibili.com/x/space/upstat?mid=${cookies.DedeUserID}`, {
          headers, timeout: 5000, maxRedirects: 0,
        }).catch(() => null),
      ])

      const nav = navRes.data?.data || {}
      if (navRes.data?.code === -101 || nav.isLogin === false) {
        loginSessions.delete(sessionId)
        return res.status(401).json({ success: false, error: '登录已失效，请重新扫码' })
      }
      if (navRes.data?.code !== 0) return res.status(502).json({ success: false, error: '暂时无法获取用户信息' })
      const upstat = upstatRes?.data?.data || {}

      res.json({
        success: true,
        data: {
          coins: nav.money || 0,
          level: nav.level_info?.current_level || 0,
          currentExp: nav.level_info?.current_exp || 0,
          nextLevelExp: nav.level_info?.next_exp || 1,
          totalLikes: upstat.likes || 0,
          mid: nav.mid || cookies.DedeUserID,
        },
      })
    } catch (error) {
      console.error('[UserInfo] 获取失败:', error.message)
      res.status(500).json({ success: false, error: '获取用户信息失败' })
    }
  })

  return router
}
