// ============================================================
// 视频解析结果 Store
// ============================================================

import { defineStore } from 'pinia'
import * as bilibiliApi from '@/services/bilibili'
import type { VideoData, HistoryItem } from '@/types/video'

// 批量解析中的失败条目
interface BatchError {
  url: string
  error: string
  retryable: boolean
}

interface VideoState {
  revision: number
  currentResult: VideoData | null
  batchResults: VideoData[]
  batchErrors: BatchError[]       // 失败条目
  batchProgress: { done: number; total: number } | null  // 解析进度
  history: HistoryItem[]
  isLoading: boolean
  error: string | null
  inputUrl: string
}

export const useVideoStore = defineStore('video', {
  state: (): VideoState => ({
    revision: 0,
    currentResult: null,
    batchResults: [],
    batchErrors: [],
    batchProgress: null,
    history: [],
    isLoading: false,
    error: null,
    inputUrl: '',
  }),

  getters: {
    hasResult: (state) => !!state.currentResult,
    hasBatchResults: (state) => state.batchResults.length > 0,
    historyCount: (state) => state.history.length,
    /** 批量解析中是否有失败项 */
    hasBatchErrors: (state) => state.batchErrors.length > 0,
    /** 批量解析摘要文本 */
    batchSummary: (state) => {
      const ok = state.batchResults.length
      const fail = state.batchErrors.length
      if (fail === 0) return `${ok} 个视频`
      return `✅ ${ok} 成功，❌ ${fail} 失败`
    },
  },

  actions: {
    /** 解析单个视频 */
    async parseVideo(url: string) {
      this.clearResult()
      const revision = this.revision
      this.isLoading = true

      try {
        const result = await bilibiliApi.parseVideo(url)
        if (revision !== this.revision) return
        this.currentResult = result
        this.addToHistory(result.url || url, result)
        return result
      } catch (e: unknown) {
        if (revision !== this.revision) return
        this.error = e instanceof Error ? e.message : '解析失败'
        throw e
      } finally {
        if (revision === this.revision) this.isLoading = false
      }
    },

    /** 批量解析（保留失败项，支持去重） */
    async parseBatch(urls: string[]) {
      this.clearResult()
      const revision = this.revision
      const uniqueUrls = [...new Set(urls.map(u => u.trim()).filter(Boolean))]
      if (uniqueUrls.length > 50) {
        this.error = '单次最多解析 50 个链接，请分批提交'
        return
      }
      this.isLoading = true
      this.batchProgress = { done: 0, total: uniqueUrls.length }
      try {
        // 小批量提交，保留其他批次的成功结果。
        for (let i = 0; i < uniqueUrls.length; i += 6) {
          const chunk = uniqueUrls.slice(i, i + 6)
          try {
            const { results } = await bilibiliApi.parseBatch(chunk)
            if (revision !== this.revision) return
            for (const r of results) {
              if (r.success && r.data) this.batchResults.push(r.data)
              else this.batchErrors.push({ url: r.url, error: r.error || '解析失败', retryable: r.retryable !== false })
            }
          } catch (e) {
            if (revision !== this.revision) return
            const error = e instanceof Error ? e.message : '批量解析失败'
            for (const url of chunk) this.batchErrors.push({ url, error, retryable: true })
          }
          this.batchProgress = { done: i + chunk.length, total: uniqueUrls.length }
        }
      } finally {
        if (revision === this.revision) this.isLoading = false
      }
    },

    async retryBatchError(index: number) {
      const item = this.batchErrors[index]
      if (!item) return
      try {
        const result = await bilibiliApi.parseVideo(item.url)
        if (!this.batchErrors.includes(item)) return
        this.batchResults.push(result)
        this.batchErrors.splice(this.batchErrors.indexOf(item), 1)
      } catch (e: unknown) {
        item.error = e instanceof Error ? e.message : '重试失败'
      }
    },

    /** 收藏夹 */
    async parseFavorites(id: string) {
      this.clearResult()
      const revision = this.revision
      this.isLoading = true

      try {
        const results = await bilibiliApi.getFavorites(id)
        if (revision !== this.revision) return
        this.batchResults = results
        if (!results.length) this.error = '没有找到可用的视频'
        return results
      } catch (e: unknown) {
        if (revision !== this.revision) return
        this.error = e instanceof Error ? e.message : '收藏夹解析失败'
        throw e
      } finally {
        if (revision === this.revision) this.isLoading = false
      }
    },

    /** 用户投稿 */
    async parseUserVideos(uid: string) {
      this.clearResult()
      const revision = this.revision
      this.isLoading = true

      try {
        const results = await bilibiliApi.getUserVideos(uid)
        if (revision !== this.revision) return
        this.batchResults = results
        if (!results.length) this.error = '没有找到可用的视频'
        return results
      } catch (e: unknown) {
        if (revision !== this.revision) return
        this.error = e instanceof Error ? e.message : '用户投稿解析失败'
        throw e
      } finally {
        if (revision === this.revision) this.isLoading = false
      }
    },

    /** 智能解析 - 根据输入内容自动选择解析方式 */
    async smartParse(input: string) {
      if (this.isLoading) return
      const lines = input.trim().split('\n').map((l) => l.trim()).filter(Boolean)

      if (lines.length === 0) {
        this.error = '请输入视频链接'
        return
      }

      if (lines.length > 1) return this.parseBatch(lines)
      const firstLine = lines[0]

      // 收藏夹链接（多种格式）
      const favMatch = firstLine.match(/fid=(\d+)/) ||
                        firstLine.match(/favlist\?fid=(\d+)/) ||
                        firstLine.match(/medialist\/detail\/ml(\d+)/) ||
                        firstLine.match(/^ml(\d+)$/i)
      if (favMatch) {
        return this.parseFavorites(favMatch[1])
      }

      // 纯数字 - 可能是收藏夹 ID
      if (/^\d{5,}$/.test(firstLine) && !firstLine.includes('bilibili')) {
        return this.parseFavorites(firstLine)
      }

      // 用户主页链接（支持 /video 后缀）
      const userMatch = firstLine.match(/space\.bilibili\.com\/(\d+)/)
      if (userMatch && !firstLine.includes('favlist')) {
        return this.parseUserVideos(userMatch[1])
      }

      // UID: 前缀
      const uidMatch = firstLine.match(/^UID[:\s]*(\d+)$/i)
      if (uidMatch) {
        return this.parseUserVideos(uidMatch[1])
      }

      // 多链接批量处理


      // 单链接
      return this.parseVideo(firstLine)
    },

    /** 添加到历史记录 */
    addToHistory(url: string, data: VideoData) {
      const item: HistoryItem = {
        id: `h_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
        url,
        title: data.title,
        thumbnail: data.thumbnail,
        timestamp: Date.now(),
      }

      // 去重：相同 URL 只保留最新
      this.history = this.history.filter((h: HistoryItem) => h.url !== url)
      this.history.unshift(item)

      // 最多保留 50 条
      if (this.history.length > 50) {
        this.history = this.history.slice(0, 50)
      }
    },

    /** 删除历史记录 */
    removeHistory(id: string) {
      this.history = this.history.filter((h: HistoryItem) => h.id !== id)
    },

    /** 清空历史记录 */
    clearHistory() {
      this.history = []
    },

    /** 清空结果 */
    clearResult() {
      this.revision++
      this.isLoading = false
      this.currentResult = null
      this.batchResults = []
      this.batchErrors = []
      this.batchProgress = null
      this.error = null
    },
  },

  persist: {
    key: 'bili-parser-video',
    pick: ['history'],
  },
})
