// ============================================================
// 登录认证 Store
// ============================================================

import { defineStore } from 'pinia'
import type { AuthStatusResponse } from '@/types/api'
import * as authApi from '@/services/auth'

interface UserInfo {
  name: string
  avatar: string
  mid: number
}

interface UserDetail {
  coins: number
  level: number
  currentExp: number
  nextLevelExp: number
  totalLikes: number
  mid: number
}

interface AuthState {
  isLoggedIn: boolean
  isVip: boolean
  vipLabel: string
  userInfo: UserInfo | null
  userDetail: UserDetail | null
  userDetailLoading: boolean
  userDetailError: string
  profilePanelOpen: boolean
  statusRequest: number
  qrCheckInterval: ReturnType<typeof setInterval> | null
}

export const useAuthStore = defineStore('auth', {
  state: (): AuthState => ({
    isLoggedIn: false,
    isVip: false,
    vipLabel: '',
    userInfo: null,
    userDetail: null,
    userDetailLoading: false,
    userDetailError: '',
    profilePanelOpen: false,
    statusRequest: 0,
    qrCheckInterval: null,
  }),

  actions: {
    applyStatus(res: AuthStatusResponse) {
      const next = res.isLoggedIn ? res.userInfo || null : null
      if (!next || this.userInfo?.mid !== next.mid) {
        this.userDetail = null
        this.userDetailLoading = false
        this.userDetailError = ''
      }
      this.isLoggedIn = res.isLoggedIn
      this.isVip = res.isLoggedIn && !!res.isVip
      this.vipLabel = this.isVip ? res.vipLabel || '大会员' : ''
      this.userInfo = next
      if (this.isLoggedIn && this.profilePanelOpen && !this.userDetail) void this.fetchUserDetail()
    },

    /** 以服务端会话为准。忽略扫码或退出前发出的旧请求，网络错误不等于退出。 */
    async checkStatus() {
      if (this.qrCheckInterval !== null) return
      const request = ++this.statusRequest
      try {
        const res = await authApi.checkLoginStatus()
        if (request === this.statusRequest) this.applyStatus(res)
      } catch { /* 下次页面激活时重新检查 */ }
    },

    /** 获取登录二维码 */
    async getQRCode() {
      return await authApi.getQRCode()
    },

    /** 同一时刻只允许一个请求。收到确认后只读本机会话，不再请求一次性的二维码。 */
    startQRPolling(key: string, callbacks: {
      onScanned?: () => void
      onVerifying?: () => void
      onConfirmed?: (userInfo: UserInfo | null, isVip: boolean) => void
      onExpired?: () => void
      onError?: (message: string) => void
    }) {
      this.stopQRPolling()
      const request = ++this.statusRequest
      const active = () => request === this.statusRequest
      let busy = false
      let failures = 0
      let terminal: 'confirmed' | 'expired' | undefined
      let expectedMid: number | undefined
      this.qrCheckInterval = setInterval(async () => {
        if (busy || !active()) return
        busy = true
        try {
          if (!terminal) {
            const res = await authApi.checkQRStatus(key)
            if (!active()) return
            failures = 0
            if (res.status === 'waiting') return
            if (res.status === 'scanned') return callbacks.onScanned?.()
            terminal = res.status
            expectedMid = res.userInfo?.mid
            if (terminal === 'confirmed') callbacks.onVerifying?.()
          }

          // 确认响应丢失时，下一次轮询可能已返回过期。先核对浏览器是否带回了会话。
          const session = await authApi.checkLoginStatus(key)
          if (!active()) return
          this.stopQRPolling()
          if (session.qrMatched === true && session.isLoggedIn && session.userInfo &&
              (expectedMid === undefined || session.userInfo.mid === expectedMid)) {
            this.applyStatus(session)
            callbacks.onConfirmed?.(this.userInfo, this.isVip)
          } else if (terminal === 'expired') {
            callbacks.onExpired?.()
          } else {
            callbacks.onError?.('手机已确认，但浏览器未保留登录状态。请允许本站使用 Cookie 后重新扫码')
          }
        } catch (err) {
          if (!active()) return
          const response = (err as { response?: { data?: { retryable?: boolean, error?: string } } }).response
          const permanent = response?.data?.retryable === false
          if (!permanent && ++failures < 3) return
          this.stopQRPolling()
          const message = terminal ? '暂时无法核对登录状态，请刷新页面重试' : '无法查询扫码状态，请检查网络后重试'
          callbacks.onError?.(permanent && response?.data?.error || message)
        } finally {
          busy = false
        }
      }, 2000)
    },

    /** 停止轮询 */
    stopQRPolling() {
      if (this.qrCheckInterval !== null) {
        ++this.statusRequest
        clearInterval(this.qrCheckInterval)
        this.qrCheckInterval = null
      }
    },

    /** 退出登录 */
    async logout() {
      this.stopQRPolling()
      ++this.statusRequest
      await authApi.logout()
      ++this.statusRequest
      this.applyStatus({ success: true, isLoggedIn: false })
      this.profilePanelOpen = false
    },

    /** 切换个人中心侧边栏 */
    toggleProfile() {
      this.profilePanelOpen = !this.profilePanelOpen
      if (this.profilePanelOpen && this.isLoggedIn && !this.userDetail) {
        this.fetchUserDetail()
      }
    },

    /** 获取用户详细信息 */
    async fetchUserDetail() {
      const mid = this.userInfo?.mid
      if (!mid || this.userDetailLoading) return
      this.userDetailLoading = true
      this.userDetailError = ''
      try {
        const detail = await authApi.getUserDetail()
        if (mid === this.userInfo?.mid) this.userDetail = detail
      } catch (e: any) {
        if (mid !== this.userInfo?.mid) return
        if (e.response?.status === 401) await this.checkStatus()
        this.userDetailError = e.message || '加载失败'
      } finally {
        if (mid === this.userInfo?.mid) this.userDetailLoading = false
      }
    },
  },
})
