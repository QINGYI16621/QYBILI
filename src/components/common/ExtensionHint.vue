<template>
  <div v-if="hint?.installed" class="helper ready">
    <i class="fas fa-circle-check" aria-hidden="true"></i> 已检测到直连助手
  </div>
  <details v-else-if="hint" class="helper">
    <summary><i class="fas fa-puzzle-piece" aria-hidden="true"></i> 安装直连助手，减少限速中转 <span>可选</span></summary>
    <div class="instructions">
      <p>照常点击下载即可。遇到部分来源限制时，扩展能帮助电脑直接读取音视频。若仍返回 403，网页会按原规则尝试中转。</p>
      <ol>
        <li><a href="/QYBILI-Direct.zip" download>下载扩展 ZIP</a>，解压到固定文件夹。</li>
        <li>在地址栏打开 <code>{{ hint.manager }}</code>，开启「开发者模式」。</li>
        <li>选择「加载已解压的扩展程序」，选中包含 manifest.json 的文件夹。</li>
        <li>刷新本站后重新下载。已有下载不会切换线路。</li>
      </ol>
      <p>仅为本站请求的 B 站媒体补充来源信息。扩展不读取 Cookie，也不保存下载记录。</p>
    </div>
  </details>
</template>

<script setup lang="ts">
import { extensionHint } from '@/services/extension'
const hint = extensionHint(location.origin, navigator.userAgent, navigator.maxTouchPoints,
  document.documentElement.dataset.qybiliHelper)
</script>

<style scoped>
.helper { flex-shrink: 0; color: var(--color-text-secondary); font-size: 12px; line-height: 1.7; margin: 2px 0 8px; }
.ready { color: #77deca; }
summary { cursor: pointer; color: #a9dbf5; width: fit-content; padding: 4px 0; }
summary span { color: var(--color-text-secondary); margin-left: 4px; }
i { margin-right: 4px; }
.instructions { padding: 12px 14px; background: var(--color-bg-input); border-radius: 10px; overflow-wrap: anywhere; }
ol { list-style: decimal; padding-left: 18px; margin: 6px 0; color: var(--color-text-primary); }
a { color: #ffabc2; text-decoration: underline; }
code { color: #a9dbf5; user-select: all; }
</style>
