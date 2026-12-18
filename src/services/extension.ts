// 提示只适用于发布版的桌面浏览器。安装标记不参与下载授权或判断直连是否成功。
export function extensionHint(origin: string, ua: string, touchPoints: number, version?: string) {
  if (origin !== 'https://bili.qingyi.shop' || /Android|iPhone|iPad|iPod|Mobile|MicroMessenger/i.test(ua)
      || (/Macintosh/.test(ua) && touchPoints > 1)) return null
  const edge = /\bEdg\/(\d+)/.exec(ua)
  const chrome = /\bChrome\/(\d+)/.exec(ua)
  if (Number((edge || chrome)?.[1] || 0) < 101 || /\b(OPR|YaBrowser|Vivaldi)\//.test(ua)) return null
  return {
    manager: edge ? 'edge://extensions' : 'chrome://extensions',
    installed: !!version && /^\d+(?:\.\d+){1,3}$/.test(version),
  }
}
