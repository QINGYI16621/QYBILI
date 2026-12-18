const fs = require('node:fs')
const path = require('node:path')
const { spawn } = require('node:child_process')
const { randomUUID } = require('node:crypto')
const { invalid } = require('../../helpers/videoInput')

const audioCodecs = new Map([['mp3', 'libmp3lame'], ['aac', 'aac'], ['m4a', 'aac'], ['flac', 'flac']])
const videoFormats = new Set(['mp4', 'webm', 'mkv', 'flv'])

function checkFormat(format) {
  if (!audioCodecs.has(format) && !videoFormats.has(format)) throw invalid('不支持此下载格式')
}

function displayName(links, format, nameFormat) {
  const name = [links.title]
  if (links.author && nameFormat === 'title-author') name.push(links.author)
  if (links.author && nameFormat === 'author-title') name.unshift(links.author)
  if (videoFormats.has(format)) name.unshift(links.quality)
  return Array.from(name.join('_').replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')).slice(0, 120).join('') + '.' + format
}

function encode(service, task, format, video, audio, output) {
  const args = ['-nostdin', '-loglevel', 'error', '-n']
  if (audioCodecs.has(format)) {
    args.push('-i', audio, '-vn', '-c:a', audioCodecs.get(format))
  } else {
    const config = service.getFormatConfig(format)
    args.push('-i', video)
    if (audio) args.push('-i', audio, '-map', '0:v:0', '-map', '1:a:0', '-c:a', config.audioCodec)
    args.push('-c:v', config.videoCodec)
    if (format === 'mp4') args.push('-movflags', '+faststart')
  }
  return new Promise((resolve, reject) => {
    const ffmpeg = spawn('ffmpeg', [...args, output], { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] })
    task.ffmpegProcess = ffmpeg
    let reason = ''
    ffmpeg.stderr.on('data', chunk => { reason = (reason + chunk).slice(-1024) })
    ffmpeg.once('error', () => reject(new Error('无法启动 FFmpeg，请检查安装路径')))
    ffmpeg.once('close', code => {
      if (code === 0) return resolve()
      if (reason) console.error('[FFmpeg]', reason)
      reject(new Error('媒体处理失败，请重试或更换格式'))
    })
  })
}

module.exports = {
  checkFormat,

  async downloadWithQualityAsync(url, qn = 80, cookies = null, format = 'mp4', nameFormat = 'title', taskId = randomUUID()) {
    checkFormat(format)
    fs.mkdirSync(this.downloadDir, { recursive: true })
    const folder = fs.mkdtempSync(path.join(this.downloadDir, 'qy-'))
    const video = path.join(folder, 'video.m4s')
    const audio = path.join(folder, 'audio.m4s')
    const output = path.join(folder, 'output.' + format)
    const task = { tempFiles: [output] }
    this.activeDownloads.set(taskId, task)
    const checkActive = () => {
      if (this.activeDownloads.get(taskId) !== task) throw new Error('下载已取消')
    }
    const downloadTrack = async (primary, backups, file, stage) => {
      const urls = [...new Set([primary, ...(backups || [])].filter(Boolean))].slice(0, 4)
      if (!urls.length) throw new Error('没有可用的媒体地址')
      for (const [i, address] of urls.entries()) {
        checkActive()
        try {
          await this.downloadFile(address, file, stage === 'video' ? '视频' : '音频', taskId, stage)
          return
        } catch (error) {
          checkActive()
          if (i + 1 === urls.length || ['ENOSPC', 'EACCES', 'EROFS'].includes(error.code)) throw error
          // 每次换源从空文件开始，避免把上次中断的片段拼入新流。
          fs.rmSync(file, { force: true })
          this.progressTracker?.set(taskId, { status: 'downloading', stage: '正在切换备用线路', percent: 0 })
        }
      }
    }
    let complete = false
    const dispose = () => fs.rm(folder, { recursive: true, force: true, maxRetries: 3 }, err => {
      if (err) console.warn('[下载] 无法清理临时文件', err.code)
    })
    try {
      const links = await this.getDirectLinks(url, qn, cookies)
      checkActive()
      const audioOnly = audioCodecs.has(format)
      task.audioOnly = audioOnly
      if (audioOnly && !links.audioUrl) throw new Error('此视频没有可用的音轨')
      if (!audioOnly) {
        await downloadTrack(links.videoUrl, links.videoBackups, video, 'video')
        checkActive()
      }
      if (links.audioUrl) {
        await downloadTrack(links.audioUrl, links.audioBackups, audio, 'audio')
        checkActive()
      }
      this.progressTracker?.set(taskId, { status: 'processing', stage: audioOnly ? '转换音频中' : 'merging', percent: 95 })
      await encode(this, task, format, video, links.audioUrl ? audio : null, output)
      checkActive()
      const size = fs.statSync(output).size
      if (!size) throw new Error('输出文件为空')
      const fileName = displayName(links, format, nameFormat)
      complete = true
      return { filePath: output, fileName, size, dispose, qn: audioOnly ? null : links.qn }
    } finally {
      this.activeDownloads.delete(taskId)
      if (complete) {
        for (const file of [video, audio]) fs.rm(file, { force: true }, () => {})
      } else dispose()
    }
  },

  async downloadWithQuality(url, qn, cookies, res, format = 'mp4', nameFormat = 'title', taskId = randomUUID()) {
    res.once('close', () => { if (!res.writableFinished) this.cancelDownload(taskId) })
    try {
      const result = await this.downloadWithQualityAsync(url, qn, cookies, format, nameFormat, taskId)
      try {
        if (!res.destroyed) await new Promise((resolve, reject) => {
          res.download(result.filePath, result.fileName, err => err ? reject(err) : resolve())
        })
        this.progressTracker?.set(taskId, { status: 'completed', percent: 100 })
      } finally { result.dispose() }
    } catch (error) {
      this.progressTracker?.set(taskId, { status: 'error', error: error.message })
      throw error
    }
  },

  downloadAndMerge(url, res) {
    return this.downloadWithQuality(url, 80, null, res)
  }
}
