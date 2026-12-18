// ============================================================
// 下载任务管理 Store
// ============================================================

import { defineStore } from 'pinia'
import { useAppStore } from './app'
import * as bilibiliApi from '@/services/bilibili'
import { finishDownload, requestDownload, receiveMp4, saveInBrowser } from '@/services/browserDownload'
import { QUALITY_MAP } from '@/types/video'
import type { DownloadProgress } from '@/types/api'

interface BrowserOptions {
  files?: [File, File]
  separate?: boolean
  compatible?: boolean
}

export interface DownloadTask extends BrowserOptions {
  id: string
  filename: string
  videoUrl: string
  qn: number
  format: string
  backendTaskId?: string
  alternativeQn?: number
  native?: boolean
  browser?: boolean
  inBrowser?: boolean
  canMerge?: boolean
  canTryMux?: boolean
  canSaveBlob?: boolean
  relayed?: boolean
  abort?: AbortController
  release?: () => void
  downloadUrl?: string
  status: 'pending' | 'starting' | 'downloading' | 'completed' | 'error' | 'cancelled' | 'paused'
  percent: number
  stage: string
  speed: string
  pollingTimer?: ReturnType<typeof setInterval>
}

interface DownloadState {
  // [P3] Map → Record，确保 Vue 响应式系统完全追踪属性变化
  tasks: Record<string, DownloadTask>
  panelOpen: boolean
  // 下载统计（持久化）
  downloadStats: {
    totalCount: number
    totalSize: number // 字节
  }
}

// [P3] 最大并发下载数
const MAX_CONCURRENT = 3

export const useDownloadStore = defineStore('download', {
  state: (): DownloadState => ({
    tasks: {},
    panelOpen: false,
    downloadStats: { totalCount: 0, totalSize: 0 },
  }),

  getters: {
    taskList(): DownloadTask[] {
      return Object.values(this.tasks)
    },
    activeCount(): number {
      return this.taskList.filter((t) =>
        ['starting', 'downloading'].includes(t.status)
      ).length
    },
    completedCount(): number {
      return this.taskList.filter((t) => t.status === 'completed').length
    },
    finishedCount(): number {
      return this.taskList.filter(t => ['completed', 'error', 'cancelled'].includes(t.status)).length
    },
    pendingCount(): number {
      return this.taskList.filter((t) => t.status === 'pending').length
    },
    totalCount(): number {
      return Object.keys(this.tasks).length
    },
  },

  actions: {
    /** 创建异步下载任务（含并发控制） */
    async createTask(videoUrl: string, filename: string, qn: number = 80, format: string = 'mp4', native = false, options: BrowserOptions = {}) {
      const taskId = `dl_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`

      // [P3] 并发限制：超过 MAX_CONCURRENT 时排队
      const isQueued = this.activeCount >= MAX_CONCURRENT

      const task: DownloadTask = {
        id: taskId,
        filename, native, ...options,
        videoUrl,
        qn,
        format,
        status: isQueued ? 'pending' : 'starting',
        percent: 0,
        stage: isQueued ? `排队中（第${this.pendingCount + 1}位）...` : '提交任务中...',
        speed: '',
      }
      this.tasks[taskId] = task

      if (isQueued) {
        // 排队等待，由 processQueue 在其他任务完成时触发
        return taskId
      }

      void this._startTask(taskId, videoUrl, qn, format)
      return taskId
    },

    /** 内部：实际启动下载任务 */
    async _startTask(taskId: string, videoUrl: string, qn: number = 80, format: string = 'mp4') {
      const task = this.tasks[taskId]
      if (!task) return

      task.status = 'starting'
      task.stage = task.files ? '检查本地音视频轨' : '正在获取本地下载地址'
      const controller = new AbortController()
      task.abort = controller
      const { signal } = controller
      let receipt: string | undefined
      let relayBusy = false
      try {
        if (!task.native) {
          const plan = task.files
            ? { mode: 'files' as const, fileName: task.filename, qn: 0 as const, files: task.files }
            : await requestDownload(videoUrl, qn, format, useAppStore().filenameFormat, signal, task.separate)
          if (plan.mode === 'direct' || plan.mode === 'mux') {
            receipt = plan.receipt
            relayBusy = !!plan.relayBusy
          }
          if (signal.aborted) return
          if (plan.mode === 'alternative') {
            task.alternativeQn = plan.qn
            throw new Error('未取得此画质的完整音视频，可选择直连 ' + QUALITY_MAP[plan.qn] + ' 或使用本机版')
          }
          if (plan.mode === 'direct' || plan.mode === 'mux' || plan.mode === 'files') {
            task.status = 'downloading'
            task.browser = true
            task.canMerge = plan.mode === 'direct' && plan.desktop
            task.canTryMux = plan.mode === 'direct' && !plan.desktop && !task.separate
            if (plan.mode === 'mux') task.alternativeQn = plan.alternativeQn
            task.stage = plan.mode === 'direct' ? '准备浏览器下载' : '正在读取音视频轨'
            task.qn = plan.qn
            task.filename = plan.fileName
            // 小文件已在本机，直接生成可再次保存的 Blob，兼容限制子框架下载的浏览器。
            const smallFiles = plan.mode === 'files' && plan.files[0].size + plan.files[1].size <= 128 * 1024 * 1024
            const notifyRelay = () => {
              task.relayed = true
              task.stage = '直连返回 403，正在尝试流式中转'
            }
            const saved = smallFiles || task.compatible ? false : await saveInBrowser(plan, signal, () => {
              task.canSaveBlob = plan.mode !== 'direct' || plan.size <= 256 * 1024 * 1024
              task.inBrowser = true
              task.stage = plan.mode === 'direct' ? '浏览器正在接收，请在下载记录中查看进度' : '正在浏览器中合并，请在下载记录中查看进度'
            }, notifyRelay)
            if (signal.aborted) return
            if (saved) {
              task.status = 'completed'
              task.stage = '文件已传给浏览器'
              task.percent = 100
              this.recordDownloadComplete(saved)
              this._processQueue()
              return
            }
            task.canSaveBlob = false
            task.stage = '当前环境使用网页兼容下载'
            this.panelOpen = true
            const blob = await receiveMp4(plan, signal, bytes => {
              if (signal.aborted) return
              if (plan.mode !== 'direct') {
                task.stage = '浏览器合并中 · ' + this.formatSize(bytes)
                return
              }
              task.stage = bytes === plan.size ? '检查音视频轨' : (task.relayed ? '流式中转 · ' : '浏览器直连 · ') + this.formatSize(bytes) + ' / ' + this.formatSize(plan.size)
              task.percent = Math.min(99, Math.round(bytes * 100 / plan.size))
            }, notifyRelay)
            if (signal.aborted) return
            const href = URL.createObjectURL(blob)
            const release = () => {
              URL.revokeObjectURL(href)
              task.downloadUrl = undefined
              task.release = undefined
            }
            const expiry = setTimeout(release, 5 * 60 * 1000)
            task.release = () => { clearTimeout(expiry); release() }
            task.downloadUrl = href
            this.triggerBrowserDownload(href, task.filename)
            task.status = 'completed'
            task.percent = 100
            task.stage = plan.mode === 'direct' ? '已检查音视频轨并交给浏览器保存' : '合并完成，已交给浏览器保存'
            this.recordDownloadComplete(blob.size)
            this._processQueue()
            return
          }
          if (plan.mode !== 'native') throw new Error('本地下载地址无效')
        }
        task.native = true
        this.panelOpen = true
        task.stage = 'Windows 本机处理中'
        const res = await bilibiliApi.createDownloadTask({
          url: videoUrl,
          nameFormat: useAppStore().filenameFormat,
          qn,
          format,
        })

        if (this.tasks[taskId]?.status !== 'starting') {
          await bilibiliApi.cancelDownload(res.taskId).catch(() => {})
          return
        }
        task.backendTaskId = res.taskId
        task.stage = '任务已创建...'
        this.startPolling(taskId, res.taskId)
      } catch (e: unknown) {
        if (signal.aborted || !this.tasks[taskId]) return
        if (e instanceof DOMException && e.name === 'AbortError') {
          task.status = 'cancelled'
          task.stage = '浏览器已取消'
        } else {
          task.status = 'error'
          task.stage = e instanceof Error ? e.message : '创建失败'
          if (relayBusy) task.stage += '。中转繁忙，本次仅可直连'
          this.panelOpen = true
        }
        this._processQueue()
      } finally {
        if (receipt) finishDownload(receipt, task.status === 'completed')
        task.abort = undefined
      }
    },

    /** 内部：处理排队任务（有任务完成/失败/取消时调用） */
    _processQueue() {
      const pending = this.taskList.filter(t => t.status === 'pending')
      const slots = MAX_CONCURRENT - this.activeCount
      for (let i = 0; i < Math.min(slots, pending.length); i++) {
        const t = pending[i]
        this._startTask(t.id, t.videoUrl, t.qn, t.format)
      }
    },

    /** 轮询后端下载进度 */
    startPolling(frontendId: string, backendId: string) {
      const startedAt = Date.now()
      let busy = false
      let failures = 0
      const timer = setInterval(async () => {
        if (busy) return
        const current = () => this.tasks[frontendId]?.pollingTimer === timer
        if (!current()) { clearInterval(timer); return }
        busy = true
        const task = this.tasks[frontendId]
        try {
          const progress: DownloadProgress = await bilibiliApi.getDownloadProgress(backendId)
          if (!current()) return
          failures = 0
          if (progress.status === 'unknown') {
            task.status = 'error'
            task.stage = '任务已过期或服务已重启，请重试'
          } else if (progress.status === 'error' || progress.status === 'cancelled') {
            task.status = progress.status
            task.stage = progress.error || (progress.status === 'cancelled' ? '已取消' : '下载失败')
          } else if (progress.status === 'completed') {
            task.status = 'completed'
            task.percent = 100
            task.stage = 'Windows 本机处理完成'
            task.downloadUrl = progress.downloadUrl
            task.filename = progress.fileName || task.filename
            if (progress.qn !== undefined) task.qn = progress.qn ?? 0
            this.recordDownloadComplete(Math.round((Number(progress.totalMB) || 0) * 1048576))
            if (progress.downloadUrl) this.triggerBrowserDownload(progress.downloadUrl, task.filename)
          } else if (Date.now() - startedAt > 60 * 60 * 1000) {
            task.status = 'error'
            task.stage = '处理超时'
            void bilibiliApi.cancelDownload(backendId).catch(() => {})
          } else {
            const stages: Record<string, string> = { video: '下载视频中', audio: '下载音频中', merging: '合并音视频中' }
            task.status = 'downloading'
            task.percent = progress.percent || 0
            task.speed = progress.speed || ''
            task.stage = stages[progress.stage] || progress.message || progress.stage || '处理中'
            if (progress.downloadedMB && progress.totalMB) {
              task.stage += ' (' + progress.downloadedMB + '/' + progress.totalMB + ' MB)'
            }
          }
        } catch {
          if (current() && ++failures >= 5) {
            task.status = 'error'
            task.stage = '无法获取进度，请检查服务后重试'
          }
        } finally {
          busy = false
          if (current() && ['completed', 'error', 'cancelled'].includes(task.status)) {
            clearInterval(timer)
            task.pollingTimer = undefined
            task.speed = ''
            this._processQueue()
          }
        }
      }, 2000)
      this.tasks[frontendId].pollingTimer = timer
    },

    triggerBrowserDownload(url: string, filename: string) {
      const fullUrl = url.startsWith('http') || url.startsWith('blob:') ? url : `${window.location.origin}${url}`
      const link = document.createElement('a')
      link.href = fullUrl
      link.download = filename
      link.style.display = 'none'
      document.body.appendChild(link)
      link.click()
      setTimeout(() => document.body.removeChild(link), 1000)
    },

    /** 直接下载 (不走异步任务，用于封面/流式) */
    directDownload(url: string, filename: string) {
      this.triggerBrowserDownload(url, filename)
    },

    /** 取消任务 */
    async cancelTask(taskId: string) {
      const task = this.tasks[taskId]
      if (!task || !['pending', 'starting', 'downloading'].includes(task.status)) return

      if (task.pollingTimer) {
        clearInterval(task.pollingTimer)
      }

      task.pollingTimer = undefined
      task.abort?.abort()
      task.status = 'cancelled'
      task.stage = '已取消'
      this._processQueue()
      if (task.backendTaskId) {
        try {
          await bilibiliApi.cancelDownload(task.backendTaskId)
        } catch { /* ignore */ }
      }


    },

    /** 清除已完成/失败/取消的任务 */
    clearFinished() {
      for (const [id, task] of Object.entries(this.tasks)) {
        if (['completed', 'error', 'cancelled'].includes(task.status)) {
          task.release?.()
          delete this.tasks[id]
        }
      }
    },

    /** 重试失败/取消的任务 */
    async retryTask(taskId: string, alternativeQn?: number, native = false, options: BrowserOptions = {}) {
      const task = this.tasks[taskId]
      if (!task || (!['error', 'cancelled'].includes(task.status) && !(task.browser && task.status === 'completed'))) return

      // 保存原任务参数
      const { videoUrl, filename, qn, format } = task
      // 删除旧任务
      task.release?.()
      delete this.tasks[taskId]
      await this.createTask(videoUrl, filename, alternativeQn ?? qn, format, native, {
        files: task.files, separate: !alternativeQn && task.separate, ...options,
      })
    },

    /** 切换面板显示 */
    togglePanel() {
      this.panelOpen = !this.panelOpen
    },

    /** 记录下载完成（更新统计） */
    recordDownloadComplete(fileSize: number = 0) {
      this.downloadStats.totalCount++
      this.downloadStats.totalSize += fileSize
    },

    /** 格式化统计大小 */
    formatSize(bytes: number): string {
      if (bytes === 0) return '0 B'
      const units = ['B', 'KB', 'MB', 'GB']
      const i = Math.floor(Math.log(bytes) / Math.log(1024))
      return (bytes / Math.pow(1024, i)).toFixed(1) + ' ' + units[i]
    },
  },

  persist: {
    key: 'bili-parser-download',
    pick: ['downloadStats'],
  },
})
