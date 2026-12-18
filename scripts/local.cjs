const fs = require('node:fs')
const path = require('node:path')
const { spawn } = require('node:child_process')
const root = path.resolve(__dirname, '..')
process.chdir(root)
process.env.HOST = '127.0.0.1'
process.env.PORT = '7621'
process.env.TRUST_PROXY = '0'
process.env.PATH = path.join(root, 'runtime') + path.delimiter + process.env.PATH
// 仅影响本地启动器的子进程，保留已有的代理例外。
const localDomains = [
  'localhost', '127.0.0.1', 'bilibili.com', '.bilibili.com', 'passport.biligame.com', 'b23.tv',
  'bili22.cn', 'bili23.cn', 'bili33.cn', 'bili34.cn', 'bili2233.cn',
  '.hdslb.com', '.biliimg.com', '.bilivideo.com', '.bilivideo.cn'
]
process.env.NO_PROXY = [process.env.NO_PROXY, ...localDomains].filter(Boolean).join(',')
const url = 'http://127.0.0.1:7621/'

function ready() {
  console.log('QYBILI 已启动  ' + url)
  if (process.argv.includes('--open')) {
    const opener = spawn('explorer.exe', [url], { detached: true, windowsHide: true, stdio: 'ignore' })
    opener.once('error', () => console.log('请用浏览器打开 ' + url))
    opener.unref()
  }
}

async function launch() {
  if (!fs.existsSync('dist/index.html')) throw new Error('缺少网页构建，请先执行 npm run build:check')
  const app = require('../server/index')
  app.locals.desktop = true
  require('../server/services/bilibiliService').ensureDownloadDir()
  const server = app.listen(7621, '127.0.0.1', ready)
  app.locals.drainOnExit(server)
  server.on('error', async error => {
    if (error.code === 'EADDRINUSE') {
      const check = await fetch(url + 'api/health', {
        redirect: 'error', signal: AbortSignal.timeout(2000)
      }).then(r => r.json()).catch(() => null)
      if (check?.service === 'qybili' && check.status === 'ok') return ready()
    }
    console.error('启动失败，请检查 7621 端口。', error.code)
    process.exitCode = 1
  })
}

launch().catch(error => { console.error(error.message); process.exitCode = 1 })
