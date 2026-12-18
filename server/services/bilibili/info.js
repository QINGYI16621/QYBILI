const axios = require('axios')
const { resolveInput, loadInfo } = require('../../helpers/videoInput')

// 分集时长以秒取整。拒绝明确标注的预览，以及时长小于本分集的片段。
function fullLength(data, duration) {
  if (data?.is_preview || data?.isPreview) return false
  const lengths = [data?.timelength / 1000, Number(data?.dash?.duration)]
    .filter(seconds => Number.isFinite(seconds) && seconds > 0)
  return !duration || (lengths.length > 0 && lengths.every(seconds => seconds + 1 >= duration))
}

module.exports = {
  async getVideoInfo(url, cookies = null) {
    return loadInfo(await resolveInput(url), cookies)
  },

  // 解析、直链与下载共用同一组 DASH 轨道。游客不继承服务器环境账号。
  async getPlayUrl(bvid, cid, qn = 80, cookies = null, duration, signal) {
    const headers = { ...this.headers }
    if (cookies) headers.Cookie = this.formatCookies(cookies)
    const params = { bvid, cid, qn: cookies ? 120 : 80, fnval: 4048, fnver: 0, fourk: 1, platform: 'pc' }
    const play = 'https://api.bilibili.com/x/player/playurl'
    // 部分公开投稿会返回完整的游客高清轨。若只返回试看，退回普通播放请求。
    // https://github.com/yt-dlp/yt-dlp/issues/10554
    const attempts = cookies
      ? [{ url: play, params }, { url: 'https://api.bilibili.com/x/player/wbi/playurl', params: { ...params, qn }, sign: true }]
      : [{ url: play, params: { ...params, try_look: 1 } }, { url: play, params }]
    let failure
    for (const attempt of attempts) {
      try {
        signal?.throwIfAborted()
        const query = attempt.sign ? await this.encWbi(attempt.params, cookies, signal) : attempt.params
        const { data: response } = await axios.get(attempt.url, { params: query, signal, headers, timeout: 8000 })
        if (response?.code !== 0) throw new Error(response?.message || '获取播放地址失败')
        const data = response.data
        if (!fullLength(data, duration)) throw new Error('未取得完整分集，请登录或更换视频')
        const video = (data?.dash?.video || []).filter(v =>
          Number.isInteger(v.id) && v.id > 0 && (v.baseUrl || v.base_url))
        if (!video.length) throw new Error('没有可用的视频流')
        return { ...data, dash: { ...data.dash, video } }
      } catch (error) {
        failure = error
      }
    }
    throw failure
  },

  // 兼容旧调用方，仅列出实际返回的画质。
  async parseVideo(url, cookies = null) {
    const info = await this.getVideoInfo(url, cookies)
    const { bvid, cid } = info
    let downloadLinks = []
    try {
      const data = await this.getPlayUrl(bvid, cid, 120, cookies, info.duration)
      const ids = [...new Set(data.dash.video.map(v => v.id))].sort((a, b) => b - a)
      downloadLinks = ids.map(qn => ({
        quality: this.getQualityName(qn), qn, needVip: qn > 80, url: info.url,
        needYtdlp: true, exists: true, maxQuality: ids[0]
      }))
    } catch (error) {
      console.log('[Parse] 画质探测失败:', error.message)
    }
    return {
      title: info.title || 'B站视频', author: info.owner?.name || '未知UP主',
      duration: this.formatDuration(info.duration), thumbnail: info.pic || '',
      platform: 'B站', videoUrl: info.url, downloadLinks, bvid, cid
    }
  }
}
