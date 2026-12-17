/**
 * 下载进度追踪器
 *
 * 替代 global.updateDownloadProgress，提供模块化的进度管理。
 * 由 index.js 创建实例，通过依赖注入传递给 service 层。
 */

class ProgressTracker {
  constructor() {
    this._map = new Map()
    // 每 60 秒清理 过期条目，已完成的记录和文件同时过期
    this._cleanupTimer = setInterval(() => {
      const now = Date.now()
      for (const [taskId, data] of this._map.entries()) {
        if (now - data.updatedAt > (data.status === 'completed' ? 30 : 60) * 60 * 1000) this._map.delete(taskId)
      }
    }, 60000).unref()
  }

  update(taskId, data) {
    this.set(taskId, data)
  }

  get(taskId) {
    return this._map.get(taskId)
  }

  set(taskId, data) {
    if (['completed', 'error', 'cancelled'].includes(this.get(taskId)?.status)) return
    this._map.set(taskId, { ...data, updatedAt: Date.now() })
  }

  has(taskId) {
    return this._map.has(taskId)
  }

  delete(taskId) {
    return this._map.delete(taskId)
  }

  destroy() {
    clearInterval(this._cleanupTimer)
    this._map.clear()
  }
}

module.exports = ProgressTracker
