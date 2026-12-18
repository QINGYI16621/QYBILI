<template>
  <div class="home" :class="{ 'home--empty': !hasContent }">
    <!-- ===== 底部抽屉 ===== -->
    <div
      class="drawer"
      :class="{
        'drawer--single': !videoStore.isLoading && !videoStore.error && videoStore.currentResult && !videoStore.hasBatchResults,
        'drawer--batch':  !videoStore.isLoading && (videoStore.hasBatchResults || videoStore.hasBatchErrors || videoStore.error),
        'drawer--loading': videoStore.isLoading,
      }"
    >
      <!-- 拖拽手柄 -->
      <div v-if="hasContent" class="drawer__handle">
        <span></span>
      </div>

      <!-- 结果区域（可滚动） -->
      <div v-if="hasContent" class="drawer__results" ref="resultsRef" aria-label="解析结果" role="region">
        <!-- Loading -->
        <div v-if="videoStore.isLoading" class="drawer__status" role="status">
          <LoadingSpinner size="sm" :text="videoStore.batchProgress ? '正在解析 ' + videoStore.batchProgress.done + ' / ' + videoStore.batchProgress.total : '正在解析视频信息'" />
        </div>

        <!-- Error -->
        <div v-else-if="videoStore.error" class="drawer__status drawer__status--err" role="alert">
          <i class="fas fa-exclamation-triangle"></i>
          <span>{{ videoStore.error }}</span>
          <button class="drawer__retry" @click="retry">
            <i class="fas fa-redo"></i> 重试
          </button>
        </div>

        <!-- 单个结果 — 紧凑行 -->
        <ResultRow v-else-if="videoStore.currentResult && !videoStore.hasBatchResults"
          :data="videoStore.currentResult" @toast="handleToast"
        />

        <!-- 批量结果 -->
        <template v-else-if="videoStore.hasBatchResults || videoStore.hasBatchErrors">
          <div class="drawer__batch-head">
            <span>批量结果 · {{ videoStore.batchSummary }}</span>
            <button v-if="videoStore.batchResults.length" class="drawer__batch-dl" @click="downloadAll">
              <i class="fas fa-download"></i> 下载本页
            </button>
          </div>
          <ResultRow
            v-for="(v, i) in pagedBatchResults" :key="(v.url || v.bvid || '') + '-' + i"
            :data="v" @toast="handleToast"
          />
          <!-- 分页控件 -->
          <div v-if="batchTotalPages > 1" class="drawer__pager">
            <button :disabled="batchPage <= 1" @click="batchPage--">◀</button>
            <span>{{ batchPage }} / {{ batchTotalPages }}</span>
            <button :disabled="batchPage >= batchTotalPages" @click="batchPage++">▶</button>
          </div>
          <!-- 失败条目 -->
          <div v-for="(err, i) in videoStore.batchErrors" :key="'err-'+i" class="drawer__error-row">
            <i class="fas fa-exclamation-circle"></i>
            <span class="drawer__error-url" :title="err.url">{{ err.url.slice(0, 60) }}</span>
            <span class="drawer__error-msg">{{ err.error }}</span>
            <button v-if="err.retryable" class="drawer__error-retry" @click="videoStore.retryBatchError(i)">
              <i class="fas fa-redo"></i> 重试
            </button>
          </div>
        </template>
        <ExtensionHint v-if="!videoStore.isLoading && !videoStore.error && (videoStore.currentResult || videoStore.hasBatchResults)
          && appStore.format === 'video+audio' && appStore.videoFormat === 'mp4'" />
      </div>

      <!-- 桌面固定在底部，触控布局放到结果前面 -->
      <div class="drawer__search">
        <SearchBox @show-login="showLogin = true" @toast="handleToast" />
      </div>
    </div>

    <!-- 页脚 -->
    <div class="page-footer">
      <AppFooter />
    </div>

    <LoginModal v-model:visible="showLogin" @login-success="handleToast('登录成功！', 'success')" />
  </div>
</template>

<script setup lang="ts">
import { ref, computed, watch, inject } from 'vue'
import { useVideoStore } from '@/stores/video'
import { useDownloadStore } from '@/stores/download'
import { useAppStore } from '@/stores/app'
import SearchBox from '@/components/video/SearchBox.vue'
import ResultRow from '@/components/video/ResultRow.vue'
import ExtensionHint from '@/components/common/ExtensionHint.vue'
import LoadingSpinner from '@/components/common/LoadingSpinner.vue'
import LoginModal from '@/components/common/LoginModal.vue'
import AppFooter from '@/components/layout/AppFooter.vue'

const videoStore = useVideoStore()
const downloadStore = useDownloadStore()
const appStore = useAppStore()
const showLogin = ref(false)
const toast = inject<(m: string, t: string) => void>('toast')


const hasContent = computed(() =>
  videoStore.isLoading || videoStore.error || videoStore.currentResult || videoStore.hasBatchResults || videoStore.hasBatchErrors
)

// 批量结果分页
const BATCH_PAGE_SIZE = 20
const batchPage = ref(1)
const resultsRef = ref<HTMLElement>()
watch(() => videoStore.isLoading, () => { batchPage.value = 1 })
function revealResults() {
  const results = resultsRef.value
  if (!results) return
  if (window.matchMedia('(max-width: 1023.98px)').matches) {
    // 只滚动需要的距离，短屏上也能直接看到首条结果和下载按钮。
    const first = results.querySelector('.rr') ?? results.firstElementChild
    first?.scrollIntoView({ block: 'nearest' })
  } else {
    results.scrollTo({ top: 0 })
  }
}
watch(batchPage, revealResults, { flush: 'post' })
watch(() => videoStore.isLoading, loading => {
  if (!loading) revealResults()
}, { flush: 'post' })
const batchTotalPages = computed(() => Math.max(1, Math.ceil(videoStore.batchResults.length / BATCH_PAGE_SIZE)))
const pagedBatchResults = computed(() => {
  const start = (batchPage.value - 1) * BATCH_PAGE_SIZE
  return videoStore.batchResults.slice(start, start + BATCH_PAGE_SIZE)
})

function sanitize(s: string) { return s.replace(/[<>:"/\\|?*]/g, '_') }

/** 下载本页：遍历批量结果，逐个创建下载任务（最多20个） */
function downloadAll() {
  const results = pagedBatchResults.value
  if (!results.length) return
  const qn = appStore.quality
  let created = 0
  for (const v of results) {
    const url = v.url || (v.bvid ? `https://www.bilibili.com/video/${v.bvid}` : '')
    if (!url) continue
    const maxQ = v.maxQuality || qn
    const actualQn = qn > maxQ ? maxQ : qn
    const title = sanitize(v.title || 'video')
    if (appStore.format === 'cover') {
      const cover = v.cover || v.thumbnail
      if (!cover) continue
      downloadStore.directDownload('/api/video/cover?url=' + encodeURIComponent(cover), title + '_封面.jpg')
    } else {
      const format = appStore.format === 'audio' ? appStore.audioFormat : appStore.videoFormat
      downloadStore.createTask(url, title + '.' + format, actualQn, format)
    }
    created++
  }
  if (created > 0) {
    toast?.('已提交 ' + created + ' 个下载任务', 'success')
  }
}

function handleToast(msg: string, type: string) { toast?.(msg, type) }
function retry() { const u = videoStore.inputUrl.trim(); if (u) void videoStore.smartParse(u).catch(() => {}) }
</script>

<style lang="scss" scoped>
@use '@/styles/mixins' as *;

.home {
  display: flex;
  flex-direction: column;
  flex: 1;
  min-height: 0;
}

// =================== 底部抽屉 ===================
.drawer {
  position: fixed;
  left: 50%;
  transform: translateX(-50%);
  bottom: 56px; // 给看板娘对话框和 footer 留空间
  width: min(720px, calc(100% - 32px));
  z-index: 200;

  // 毛玻璃面板
  background: rgba(15, 17, 22, 0.92);
  backdrop-filter: blur(24px) saturate(1.6);
  -webkit-backdrop-filter: blur(24px) saturate(1.6);
  border: 1px solid rgba(255, 255, 255, 0.08);
  border-radius: 16px;
  box-shadow:
    0 -4px 30px rgba(0, 0, 0, 0.35),
    0 0 0 1px rgba(255, 255, 255, 0.04) inset;

  // 过渡
  transition: all 0.35s cubic-bezier(0.4, 0, 0.2, 1);

  // -- 有单个结果 --
  &--single .drawer__results {
    max-height: 50vh;
  }

  // -- 批量 --
  &--batch .drawer__results {
    max-height: 50vh;
  }

  // -- 加载中 --
  &--loading .drawer__results {
    max-height: 60px;
  }
}

// 拖拽手柄（装饰）
.drawer__handle {
  display: flex;
  justify-content: center;
  padding: 8px 0 2px;
  cursor: default;

  span {
    width: 36px;
    height: 4px;
    border-radius: 2px;
    background: rgba(255, 255, 255, 0.15);
  }
}

// 结果区
.drawer__results {
  max-height: 0;
  overflow-y: auto;
  overflow-x: hidden;
  padding: 0 12px;
  display: flex;
  flex-direction: column;
  gap: 6px;
  transition: max-height 0.35s cubic-bezier(0.4, 0, 0.2, 1);

  // 滚动条
  &::-webkit-scrollbar { width: 4px; }
  &::-webkit-scrollbar-track { background: transparent; }
  &::-webkit-scrollbar-thumb {
    background: rgba(255, 255, 255, 0.12);
    border-radius: 2px;
    &:hover { background: rgba(255, 255, 255, 0.2); }
  }
}

.drawer__status {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 10px 4px;
  font-size: 0.8rem;
  color: #A2A7B0;

  &--err {
    color: #FF6B81;
    i { font-size: 1rem; }
  }
}

.drawer__retry {
  margin-left: auto;
  padding: 4px 12px;
  border-radius: 6px;
  border: 1px solid rgba(255, 255, 255, 0.1);
  background: rgba(255, 255, 255, 0.06);
  color: #eee;
  font-size: 0.72rem;
  cursor: pointer;
  &:hover { background: rgba(255, 255, 255, 0.12); }
}

// 批量失败条目
.drawer__error-row {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 8px 10px;
  background: rgba(255, 80, 80, 0.08);
  border-left: 3px solid #ff5050;
  border-radius: 6px;
  margin: 4px 0;
  font-size: 0.78rem;

  > i { color: #ff5050; flex-shrink: 0; }
}
.drawer__error-url {
  color: #ccc;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  max-width: 200px;
}
.drawer__error-msg {
  color: #ff8a8a;
  flex: 1;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.drawer__error-retry {
  margin-left: auto;
  padding: 3px 10px;
  border-radius: 6px;
  border: 1px solid rgba(255, 80, 80, 0.3);
  background: rgba(255, 80, 80, 0.1);
  color: #ff8a8a;
  font-size: 0.7rem;
  cursor: pointer;
  flex-shrink: 0;
  &:hover { background: rgba(255, 80, 80, 0.2); }
}

.drawer__batch-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 6px 4px;
  font-size: 0.75rem;
  color: #A2A7B0;
  font-weight: 600;
}

.drawer__batch-dl {
  padding: 4px 12px;
  background: linear-gradient(135deg, #fb7299, #e91e63);
  color: white;
  border: none;
  border-radius: 6px;
  font-size: 0.72rem;
  cursor: pointer;
  transition: all 0.2s;
  display: flex; align-items: center; gap: 4px;
  &:hover { opacity: 0.85; transform: translateY(-1px); }
  i { font-size: 0.7rem; }
}

// 搜索栏区域 — 覆盖子组件样式让其融入抽屉
.drawer__search {
  padding: 4px 0 0;

  :deep(.hero-search) {
    padding: 4px 0 6px;
    max-width: 100%;
  }

  :deep(.hero-search__card) {
    backdrop-filter: none;
    -webkit-backdrop-filter: none;
    background: rgba(255, 255, 255, 0.05);
    border-color: rgba(255, 255, 255, 0.08);
    box-shadow: none;
    animation: none;

    &.focused, &.hasValue {
      background: rgba(255, 255, 255, 0.08);
      box-shadow: 0 0 0 1px var(--color-border-focus);
    }
  }

  :deep(.hero-search__bar) {
    min-height: 46px;
  }

  :deep(.hero-search__tools) {
    padding: 0 8px;
  }

  :deep(.history-panel) {
    bottom: calc(100% + 4px);
  }
}

// 底部 Footer — 独立于抽屉
.page-footer {
  position: fixed;
  bottom: 0;
  left: 0;
  right: 0;
  text-align: center;
  padding: 4px 0;
  z-index: 50;
}

// =================== 分页控件 ===================
.drawer__pager {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 12px;
  padding: 8px 0 4px;
  font-size: 12px;
  color: #A2A7B0;

  button {
    width: 28px; height: 28px;
    border-radius: 6px;
    border: 1px solid rgba(255,255,255,0.1);
    background: rgba(255,255,255,0.05);
    color: #ddd;
    font-size: 12px;
    cursor: pointer;
    display: flex;
    align-items: center;
    justify-content: center;
    transition: all 0.15s;
    &:hover:not(:disabled) { background: rgba(255,255,255,0.12); }
    &:disabled { opacity: 0.3; cursor: not-allowed; }
  }
}

// =================== 响应式 ===================
@include compact {
  .home {
    flex: 1 0 auto;
    gap: 14px;
    padding-top: clamp(12px, 3dvh, 28px);
    &--empty .drawer { margin-block: auto; }
  }

  .drawer {
    position: static;
    transform: none;
    width: 100%;
    display: flex;
    flex-direction: column;
    gap: 14px;
    border: none;
    background: none;
    box-shadow: none;
    backdrop-filter: none;
    -webkit-backdrop-filter: none;
    transition: none;

    &__handle { display: none; }

    &__search {
      order: -1;
      padding: 0;
      :deep(.hero-search) { padding: 0; }
      :deep(.hero-search__card),
      :deep(.hero-search__card.focused),
      :deep(.hero-search__card.hasValue) {
        background: linear-gradient(125deg, rgba(32, 37, 53, .94), rgba(18, 20, 31, .94));
        backdrop-filter: blur(20px);
        -webkit-backdrop-filter: blur(20px);
        border: 1px solid rgba(255, 255, 255, .15);
        box-shadow: 0 14px 38px rgba(0, 0, 0, .24);
      }
    }

    .drawer__results {
      max-height: none;
      overflow: visible;
      transition: none;
      padding: 0;
      gap: 12px;
    }

    &__status, &__batch-head, &__pager, &__error-row {
      padding: 8px 12px;
      background: rgba(19, 22, 34, .95);
      border-radius: 14px;
      font-size: 14px;
      color: #edf1fa;
      gap: 8px;
      overflow-wrap: anywhere;
    }
    &__batch-head { flex-wrap: wrap; }
    &__status--err { color: #ff9dae; }
    &__error-row { display: grid; grid-template-columns: auto minmax(0, 1fr) auto; }
    &__error-url { max-width: 100%; }
    &__error-msg { grid-column: 2; white-space: normal; }
    &__error-retry { grid-area: 1 / 3 / 3 / 4; }
    &__batch-dl, &__retry, &__error-retry, &__pager button {
      flex-shrink: 0;
      min-width: 44px;
      min-height: 44px;
      font-size: 14px;
      border-radius: 10px;
    }
  }

  .page-footer { position: static; margin-top: auto; padding: 0; }
  .home--empty .page-footer { margin-top: 0; }
}
</style>
