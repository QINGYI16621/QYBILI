import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { zipSync } from 'fflate'
import type { Plugin } from 'vite'

const name = 'QYBILI-Direct.zip'

// 仅收录明确列出的发布文件，开发脚本、测试数据和本地设置不进安装包。
export function packExtension() {
  const entries = ['manifest.json', 'media.json', 'presence.js', 'popup.html', 'popup.js',
    '16.png', '32.png', '48.png', '128.png']
  const files = entries.map(file => {
    const bytes = readFileSync(resolve(import.meta.dirname, '../extension', file))
    return [file, file.endsWith('.png') ? bytes : Buffer.from(bytes.toString('utf8').replace(/\r\n/g, '\n'))]
  })
  return zipSync(Object.fromEntries(files), { mtime: new Date(2026, 0, 1) })
}

export function directExtension(): Plugin {
  return {
    name: 'qybili-direct',
    configureServer(server) {
      server.middlewares.use('/' + name, (_req, res) => {
        res.setHeader('Content-Type', 'application/zip')
        res.end(packExtension())
      })
    },
    generateBundle() {
      this.emitFile({ type: 'asset', fileName: name, source: packExtension() })
    },
  }
}
