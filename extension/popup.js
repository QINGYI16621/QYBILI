const manifest = chrome.runtime.getManifest()
document.querySelector('#version').textContent = 'v' + manifest.version
const statusLabel = document.querySelector('#status')
const hint = document.querySelector('#hint')
Promise.all([
  chrome.permissions.contains({ origins: manifest.host_permissions }),
  chrome.declarativeNetRequest.getEnabledRulesets()
]).then(([granted, rules]) => {
  if (!granted || !rules.includes('media')) {
    statusLabel.textContent = '直连规则未就绪'
    hint.textContent = '请在扩展管理页允许访问 QYBILI 和两个媒体域名，重新启用扩展，再刷新网页。'
    return
  }
  statusLabel.className = 'ready'
  statusLabel.textContent = '直连规则已开启'
  hint.textContent = '在网站点击「下载视频」即可。请保持网页打开，在浏览器的下载记录中查看进度。'
}).catch(() => { statusLabel.textContent = '暂时无法检查扩展状态' })
