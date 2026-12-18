import { defineConfig } from 'vite'
import vue from '@vitejs/plugin-vue'
import { resolve } from 'path'
import { directExtension } from './scripts/package-extension.ts'

export default defineConfig({
  plugins: [vue(), directExtension()],
  resolve: {
    alias: {
      '@': resolve(import.meta.dirname, 'src'),
    },
  },
  server: {
    port: 7622,
    proxy: {
      '/vendor': 'http://127.0.0.1:7621',
      '/api': {
        target: 'http://127.0.0.1:7621',
        changeOrigin: true,
        // 关键：转发 cookie 以支持登录会话
        cookieDomainRewrite: { '*': '' },
        configure: (proxy) => {
          // 确保 set-cookie 正确传递
          proxy.on('proxyRes', (proxyRes) => {
            const cookies = proxyRes.headers['set-cookie']
            if (cookies) {
              // 移除 Secure 标记以便在 HTTP 本地开发时工作
              proxyRes.headers['set-cookie'] = cookies.map((cookie: string) =>
                cookie.replace(/;\s*secure/gi, '').replace(/;\s*samesite=none/gi, '; SameSite=Lax')
              )
            }
          })
        },
      },
      '/admin': {
        target: 'http://127.0.0.1:7621',
        changeOrigin: true,
      },
    },
  },
  css: {
    preprocessorOptions: {
      scss: {},
    },
  },
})
