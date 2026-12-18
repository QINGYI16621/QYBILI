const fs = require('node:fs')

// 单实例额度。先持久化小段额度再发送，崩溃时最多多计 4 MiB，不会因重启放大预算。
function createBudget({ file, limit, warn, now = Date.now, log = console.warn }) {
  if (!file || !Number.isSafeInteger(limit) || limit <= 0 ||
      !Number.isSafeInteger(warn) || warn < 1 || warn > limit) throw new Error('无效的中转额度配置')
  const month = () => new Date(now() + 8 * 3600000).toISOString().slice(0, 7)
  let period = month(), used = 0, reserved = 0, broken = false
  function disable() {
    if (!broken) log('[relay] 流量计数器异常，停止中转，保留直连')
    broken = true
  }
  function persist(value) {
    try {
      const data = JSON.stringify({ month: period, bytes: value })
      fs.writeFileSync(file + '.tmp', data, { mode: 0o600, flush: true })
      fs.renameSync(file + '.tmp', file)
      reserved = value
    } catch { disable() }
  }
  try {
    const state = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(state.month) || state.month > period ||
        !Number.isSafeInteger(state.bytes) || state.bytes < 0) disable()
    else if (state.month === period) used = reserved = state.bytes
    else persist(0)
  } catch (e) {
    if (e.code === 'ENOENT') persist(0)
    else disable()
  }
  function available() {
    const current = month()
    if (current < period) disable()
    if (!broken && current > period) {
      period = current
      used = 0
      persist(0)
    }
    return broken ? 0 : Math.max(0, limit - used)
  }
  function charge(bytes) {
    if (!Number.isSafeInteger(bytes) || bytes < 1 || bytes > available()) return false
    if (used + bytes > reserved) persist(Math.min(limit, used + Math.max(bytes, 4 * 1024 ** 2)))
    if (broken) return false
    if (used < warn && used + bytes >= warn) log('[relay] 月流量预警', period, '已达', warn, '字节，上限', limit)
    used += bytes
    if (used === limit) log('[relay] 本月中转额度已用完，保留直连', period)
    return true
  }
  function flush() {
    if (!broken && used !== reserved) persist(used)
  }
  return { charge, available, flush }
}
module.exports = { createBudget }
