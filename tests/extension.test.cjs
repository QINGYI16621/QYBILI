const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const vm = require('node:vm')
const { unzipSync } = require('fflate')
const manifest = require('../extension/manifest.json')
const rules = require('../extension/media.json')

test('直连助手只修改本站的 HTTPS 音视频读取，不接管其他站点、API、Cookie 或下载记录', () => {
  assert.equal(manifest.manifest_version, 3)
  assert.deepEqual(manifest.permissions, ['declarativeNetRequestWithHostAccess'])
  assert.deepEqual(manifest.host_permissions, [
    'https://bili.qingyi.shop/*', 'https://*.bilivideo.com/*', 'https://*.bilivideo.cn/*'
  ])
  assert.deepEqual(manifest.content_scripts, [{
    matches: ['https://bili.qingyi.shop/*'], js: ['presence.js'], run_at: 'document_start'
  }])
  assert.equal(manifest.background, undefined)
  assert.equal(manifest.externally_connectable, undefined)
  assert.deepEqual(manifest.declarative_net_request.rule_resources, [{ id: 'media', enabled: true, path: 'media.json' }])
  assert.equal(rules.length, 1)
  const { condition, action } = rules[0]
  assert.deepEqual(condition.requestMethods, ['get'])
  assert.deepEqual(condition.resourceTypes, ['xmlhttprequest'])
  assert.deepEqual(condition.initiatorDomains, ['bili.qingyi.shop'])
  assert.deepEqual(condition.requestDomains, ['bilivideo.com', 'bilivideo.cn'])
  assert.deepEqual(action, { type: 'modifyHeaders', requestHeaders: [
    { header: 'Referer', operation: 'set', value: 'https://www.bilibili.com/' }
  ] })
  const re = new RegExp(condition.regexFilter, 'i')
  for (const url of [
    'https://upos-sz-mirrorcosov.bilivideo.com/upgcxcode/42/123-1-30080.m4s?deadline=42',
    'https://sub.cdn.bilivideo.cn/up/1.MP4', 'https://bilivideo.com/music.m4a'
  ]) assert.match(url, re)
  for (const url of [
    'http://cdn.bilivideo.com/v.mp4', 'https://cdn.bilivideo.com:9999/v.mp4',
    'https://cdn.bilivideo.com.evil.org/v.m4s', 'https://notbilivideo.com/a.m4s',
    'https://cdn.bilivideo.com@evil.org/v.mp4', 'https://api.bilibili.com/v.mp4',
    'https://a.bilivideo.cn/path.jpg?name=1.mp4', 'https://a.bilivideo.cn/x.m4s.json',
    'https://bili.qingyi.shop/api/media-relay', 'https://example.akamaized.net/v.mp4'
  ]) assert.doesNotMatch(url, re)
})

test('扩展只在页面写入版本提示，弹窗检查权限和规则的实际状态', async () => {
  const chrome = { runtime: { getManifest: () => manifest } }
  const dataset = {}
  vm.runInNewContext(fs.readFileSync('extension/presence.js', 'utf8'), { document: { documentElement: { dataset } }, chrome })
  assert.deepEqual(dataset, { qybiliHelper: manifest.version })
  for (const [granted, enabled] of [[true, true], [true, false], [false, true]]) {
    const elements = { '#status': {}, '#hint': {}, '#version': {} }
    chrome.permissions = { contains: ({ origins }) => granted && origins === manifest.host_permissions }
    chrome.declarativeNetRequest = { getEnabledRulesets: () => enabled ? ['media'] : [] }
    await vm.runInNewContext(fs.readFileSync('extension/popup.js', 'utf8'), {
      chrome, document: { querySelector: selector => elements[selector] }
    })
    assert.equal(elements['#version'].textContent, 'v' + manifest.version)
    assert.equal(elements['#status'].textContent, granted && enabled ? '直连规则已开启' : '直连规则未就绪')
  }
})

test('安装引导识别 Edge 和 Chrome，手机、iPad 桌面模式、本机版与其他站点不提示', async () => {
  const { extensionHint } = await import('../src/services/extension.ts')
  const site = 'https://bili.qingyi.shop'
  const chrome = 'Mozilla/5.0 (Windows NT 10.0) Chrome/130.0.0.0 Safari/537.36'
  assert.deepEqual(extensionHint(site, chrome, 0), { manager: 'chrome://extensions', installed: false })
  assert.deepEqual(extensionHint(site, chrome + ' Edg/130.0.0.0', 5, manifest.version),
    { manager: 'edge://extensions', installed: true })
  for (const ua of ['Android Chrome/130', 'iPhone Mobile', 'Macintosh Chrome/130', 'Firefox/125',
    'Chrome/100', 'Chrome/130 MicroMessenger', 'Chrome/130 EdgA/130 Mobile']) {
    assert.equal(extensionHint(site, ua, 5), null)
  }
  for (const origin of ['http://localhost:7621', 'https://other.qingyi.shop', site + '.example.org']) {
    assert.equal(extensionHint(origin, chrome, 0), null)
  }
})

test('扩展 ZIP 可重复构建，根目录直接加载且只包含发布文件', async () => {
  const { packExtension } = await import('../scripts/package-extension.ts')
  const zip = packExtension()
  assert.deepEqual(packExtension(), zip)
  const entries = unzipSync(zip)
  const expected = ['manifest.json', 'media.json', 'presence.js', 'popup.html', 'popup.js', ...Object.values(manifest.icons)]
  assert.deepEqual(Object.keys(entries).sort(), expected.sort())
  for (const file of expected) {
    const original = fs.readFileSync('extension/' + file)
    const bytes = Buffer.from(entries[file])
    if (file.endsWith('.png')) assert.deepEqual(bytes, original)
    else assert.equal(bytes.toString(), original.toString().replace(/\r\n/g, '\n'))
  }
})
