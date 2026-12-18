/**
 * Session 持久化存储
 * 
 * 用 JSON 文件替代内存 Map，使服务器重启后登录状态不丢失。
 * 对外暴露与 Map 相同的接口（get/set/has/delete），对调用方透明。
 * 
 * [P2优化] 使用异步写入 + debounce，避免阻塞事件循环
 */

const fs = require('fs')
const path = require('path')

const SESSION_FILE = path.join(__dirname, 'sessions.json')
// Session 最长存活时间：7 天（与 cookie maxAge 一致）
const SESSION_MAX_AGE = 7 * 24 * 60 * 60 * 1000
const SAVE_DEBOUNCE_MS = 500  // 合并 500ms 内的多次写入

class SessionStore {
  constructor(file = SESSION_FILE) {
    // 容器把 sessions.json 链接到 /state，临时文件必须在目标卷中创建。
    this.file = fs.lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink()
      ? path.resolve(path.dirname(file), fs.readlinkSync(file)) : file
    this.writes = Promise.resolve()
    /** @type {Map<string, object>} */
    this._map = new Map()
    this._saveTimer = null
    this._load()
  }

  /** 从磁盘加载并清理过期 session */
  _load() {
    try {
      if (fs.existsSync(this.file)) {
        const raw = JSON.parse(fs.readFileSync(this.file, 'utf-8'))
        const now = Date.now()
        let cleaned = 0

        for (const [key, value] of Object.entries(raw)) {
          if (value.createdAt && (now - value.createdAt > SESSION_MAX_AGE)) {
            cleaned++
            continue
          }
          this._map.set(key, value)
        }

        console.log(`[Session] 从磁盘恢复 ${this._map.size} 个会话` +
          (cleaned ? `，清理 ${cleaned} 个过期会话` : ''))

        if (cleaned > 0) this._saveNow()
      }
    } catch (e) {
      console.error('[Session] 加载失败，将使用空存储:', e.message)
    }
  }

  /** [P2] 异步保存 + debounce，合并短时间内的多次写入 */
  _save() {
    if (this._saveTimer) clearTimeout(this._saveTimer)
    this._saveTimer = setTimeout(() => {
      this._saveTimer = null
      this._saveNow()
    }, SAVE_DEBOUNCE_MS)
  }

  _saveNow() {
    const data = JSON.stringify(Object.fromEntries(this._map))
    this.writes = this.writes.then(async () => {
      const tmp = this.file + '.' + require('node:crypto').randomUUID() + '.tmp'
      try {
        await fs.promises.writeFile(tmp, data, { mode: 0o600, flag: 'wx', flush: true })
        await fs.promises.rename(tmp, this.file)
      } catch (error) {
        await fs.promises.unlink(tmp).catch(() => {})
        console.error('[Session] 持久化失败:', error.message)
      }
    })
  }

  flush() {
    if (this._saveTimer) {
      clearTimeout(this._saveTimer)
      this._saveTimer = null
      this._saveNow()
    }
    return this.writes
  }

  /** @returns {boolean} */
  has(key) {
    return this.get(key) !== undefined
  }

  /** @returns {object|undefined} */
  get(key) {
    const value = this._map.get(key)
    if (value && (!Number.isFinite(value.createdAt) || Date.now() - value.createdAt >= SESSION_MAX_AGE)) {
      this.delete(key)
      return undefined
    }
    return value
  }

  /** 设置并自动持久化（异步） */
  set(key, value) {
    this._map.set(key, value)
    this._save()
    return this
  }

  /** 删除并自动持久化（异步） */
  delete(key) {
    const result = this._map.delete(key)
    if (result) this._save()
    return result
  }

  /** @returns {number} */
  get size() {
    return this._map.size
  }
}

module.exports = SessionStore

