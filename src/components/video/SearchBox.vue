<template>
  <div class="hero-search" ref="cardRef">
    <!-- 一体化搜索卡片 -->
    <div class="hero-search__card" :class="{ focused: isFocused, hasValue: videoStore.inputUrl.trim() }">
      <h1 v-if="compact" class="hero-search__title">视频解析</h1>
      <!-- 上半：搜索栏 -->
      <div class="hero-search__bar" :class="{ multiline: isMultiline }">
        <i class="fas fa-link hero-search__bar-icon"></i>
        <textarea
          ref="inputRef"
          class="hero-search__input"
          v-model="videoStore.inputUrl"
          :readonly="videoStore.isLoading"
          aria-label="视频链接或视频编号"
          rows="1"
          :placeholder="compact ? '粘贴链接或输入 BV / AV 号' : '粘贴链接或输入 BV、AV 号，Shift + Enter 换行批量解析'"
          autocapitalize="off"
          autocorrect="off"
          spellcheck="false"
          :enterkeyhint="compact ? 'enter' : 'go'"
          @focus="isFocused = true"
          @blur="isFocused = false"
          @keydown="onKeydown"
          @paste="onPaste"
          @drop.prevent="onDrop"
          @dragover.prevent
        />
        <span v-if="compact && !videoStore.inputUrl" class="hero-search__hint">每行一个链接，可批量解析</span>
        <button
          v-if="videoStore.inputUrl.trim() && !videoStore.isLoading"
          class="hero-search__clear"
          @click="clearInput"
          title="清空"
          aria-label="清空输入"
        >
          <i class="fas fa-times"></i>
        </button>
        <button
          class="hero-search__submit"
          aria-label="开始解析"
          @click="handleParse"
          :disabled="videoStore.isLoading || !videoStore.inputUrl.trim()"
        >
          <i :class="videoStore.isLoading ? 'fas fa-circle-notch fa-spin' : 'fas fa-arrow-right'"></i>
          <span class="hero-search__submit-text">{{ videoStore.isLoading ? '解析中' : '开始解析' }}</span>
        </button>
      </div>

      <!-- 分隔线 -->
      <div class="hero-search__divider"></div>

      <!-- 下半：工具行 -->
      <div class="hero-search__tools">
        <div class="hero-search__options" :class="{ 'touch-option': compact, 'touch-option--off': !appStore.needsQuality }">
          <template v-if="compact">
            <i class="fas fa-tv" aria-hidden="true"></i>
            <span>{{ appStore.needsQuality ? appStore.qualityLabel : '无需画质' }}</span>
            <i class="fas fa-chevron-down" aria-hidden="true"></i>
          </template>
          <QualitySelector
            v-model="appStore.quality"
            :compact="compact"
            :disabled="!appStore.needsQuality"
            @login-required="$emit('showLogin')"
            @vip-required="$emit('toast', '此画质需要大会员', 'error')"
          />
        </div>
        <div v-if="compact" class="touch-option">
          <i :class="['fas', appStore.format === 'audio' ? 'fa-music' : appStore.format === 'cover' ? 'fa-image' : 'fa-film']" aria-hidden="true"></i>
          <span>{{ appStore.formatLabel }}</span>
          <i class="fas fa-chevron-down" aria-hidden="true"></i>
          <select v-model="appStore.format" aria-label="下载内容">
            <option v-for="opt in formats" :key="opt.value" :value="opt.value">
              {{ opt.value === 'video+audio' ? '完整视频' : opt.label }}
            </option>
          </select>
        </div>
        <div v-else class="custom-select" ref="formatRef">
          <div class="custom-select__trigger" @click.stop="formatOpen = !formatOpen">
            {{ formats.find(o => o.value === appStore.format)?.label || '完整' }}
            <i class="fas fa-chevron-down" :class="{ rotated: formatOpen }"></i>
          </div>
          <Transition name="dropdown">
            <div v-if="formatOpen" class="custom-select__menu">
              <div
                v-for="opt in formats" :key="opt.value"
                class="custom-select__item"
                :class="{ active: appStore.format === opt.value }"
                @click="appStore.format = opt.value; formatOpen = false"
              >{{ opt.label }}</div>
            </div>
          </Transition>
        </div>

        <div class="hero-search__actions">
          <button class="action-pill" @click="pasteFromClipboard" title="粘贴">
            <i class="fas fa-clipboard"></i>
            <span>粘贴</span>
          </button>
          <button class="action-pill" @click="toggleHistory" title="历史记录" aria-label="历史记录" :aria-expanded="historyOpen">
            <i class="fas fa-history"></i>
            <span>历史</span>
          </button>
        </div>
      </div>
    </div>

    <!-- 历史记录下拉 -->
    <Transition name="drop">
      <div v-if="historyOpen && videoStore.history.length" class="history-panel" ref="historyPanel">
        <div class="history-panel__head">
          <span>历史记录 · {{ videoStore.historyCount }}</span>
          <button @click="videoStore.clearHistory(); historyOpen = false">清空</button>
        </div>
        <div class="history-panel__list">
          <div
            v-for="item in videoStore.history.slice(0, 15)"
            :key="item.id"
            class="history-item"
            @click="useHistoryItem(item)"
          >
            <span class="history-item__title">{{ item.title }}</span>
            <button class="history-item__del" aria-label="删除这条历史记录" @click.stop="videoStore.removeHistory(item.id)">
              <i class="fas fa-times"></i>
            </button>
          </div>
        </div>
      </div>
    </Transition>
  </div>
</template>

<script setup lang="ts">
import { computed, ref, nextTick, onMounted, onUnmounted, watch } from 'vue'
import { useAppStore } from '@/stores/app'
import { useVideoStore } from '@/stores/video'
import api from '@/services/api'
import { FORMAT_OPTIONS } from '@/types/video'
import type { HistoryItem } from '@/types/video'
import QualitySelector from '@/components/video/QualitySelector.vue'

const appStore = useAppStore()
const videoStore = useVideoStore()
const audioEnabled = ref(false)
const formats = computed(() => FORMAT_OPTIONS.filter(opt => opt.value !== 'audio' || audioEnabled.value))
const restoreAudio = appStore.format === 'audio'
if (restoreAudio) appStore.setFormat('video+audio')
if (['localhost', '127.0.0.1', '[::1]'].includes(location.hostname)) {
  void api.get('/api/bilibili/capabilities').then(({ data }) => {
    audioEnabled.value = data.audio === true
    if (audioEnabled.value && restoreAudio && appStore.format === 'video+audio') appStore.setFormat('audio')
  }).catch(() => {})
}

const emit = defineEmits<{
  (e: 'showLogin'): void
  (e: 'toast', message: string, type: string): void
}>()

const inputRef = ref<HTMLTextAreaElement>()
const compactQuery = window.matchMedia('(max-width: 1023.98px)')
const compact = ref(compactQuery.matches)
const historyPanel = ref<HTMLElement>()
const isMultiline = ref(false)
const cardRef = ref<HTMLDivElement>()
const historyOpen = ref(false)
const isFocused = ref(false)
const formatOpen = ref(false)
const formatRef = ref<HTMLElement>()

// 点击外部关闭下拉
function onDocClick(e: MouseEvent) {
  if (formatRef.value && !formatRef.value.contains(e.target as Node)) {
    formatOpen.value = false
  }
}

// 触控键盘直接换行，桌面仍用 Shift+Enter 换行
function onKeydown(e: KeyboardEvent) {
  if (compact.value || e.isComposing || videoStore.isLoading || e.key !== 'Enter' || e.shiftKey) return
  e.preventDefault()
  handleParse()
}

// textarea 自适应高度
function autoResize() {
  const el = inputRef.value
  if (!el) return
  // CSS 负责最小高度和最多五行的限制。scrollHeight 已含内边距，另加触控版边框。
  el.style.height = '22px'
  const height = el.scrollHeight + (compact.value ? 2 : 0)
  el.style.height = height + 'px'
  isMultiline.value = !compact.value && height > 24
}

// 智能粘贴：粘贴后自动触发解析（防止与 Ctrl+V 快捷键双重触发）
function onPaste() {
  // 手机上先允许连续粘贴，再用按钮一次解析。
  if (compact.value) return
  setTimeout(handleParse, 50)
}

/** #8 拖拽文件/文本输入 */
function onDrop(e: DragEvent) {
  if (videoStore.isLoading) return
  const dt = e.dataTransfer
  if (!dt) return

  // 优先处理纯文本拖拽
  const text = dt.getData('text/plain')
  if (text?.trim()) {
    videoStore.inputUrl = text.trim()
    handleParse()
    return
  }

  // 处理 .txt 文件拖拽 — 读取其中链接
  const file = dt.files?.[0]
  if (file && (file.type === 'text/plain' || file.name.endsWith('.txt'))) {
    const reader = new FileReader()
    reader.onload = () => {
      const content = (reader.result as string)?.trim()
      if (content) {
        videoStore.inputUrl = content
        handleParse()
      }
    }
    reader.readAsText(file)
  }
}

async function pasteFromClipboard() {
  if (videoStore.isLoading) return
  try {
    const text = await navigator.clipboard.readText()
    if (!text.trim()) {
      inputRef.value?.focus()
      return emit('toast', '剪贴板里没有链接', 'info')
    }
    if (videoStore.isLoading) return
    if (compact.value) {
      const current = videoStore.inputUrl.trim()
      videoStore.inputUrl = current ? current + '\n' + text.trim() : text.trim()
      historyOpen.value = false
      await nextTick()
      if (inputRef.value) inputRef.value.scrollTop = inputRef.value.scrollHeight
    } else {
      videoStore.inputUrl = text.trim()
      handleParse()
    }
  } catch {
    inputRef.value?.focus()
    emit('toast', '请在输入框里直接粘贴链接', 'info')
  }
}

function clearInput() {
  videoStore.inputUrl = ''
  videoStore.clearResult()
  historyOpen.value = false
  nextTick(() => inputRef.value?.focus())
}

function toggleHistory() {
  if (!videoStore.history.length) return emit('toast', '还没有解析记录', 'info')
  historyOpen.value = !historyOpen.value
  if (compact.value && historyOpen.value) {
    inputRef.value?.blur()
    nextTick(() => historyPanel.value?.scrollIntoView({ block: 'nearest' }))
  }
}

function useHistoryItem(item: HistoryItem) {
  if (videoStore.isLoading) return
  videoStore.inputUrl = item.url
  historyOpen.value = false
  handleParse()
}

function onClickOutside(e: MouseEvent) {
  if (cardRef.value && !cardRef.value.contains(e.target as Node)) {
    historyOpen.value = false
  }
}

function updateLayout() {
  compact.value = compactQuery.matches
  formatOpen.value = false
  nextTick(autoResize)
}

watch(() => videoStore.inputUrl, (url, previous) => {
  // 追加或改写链接后必须重新解析，不能误下载上一次的结果。
  if (url.trim() !== previous.trim() &&
    (videoStore.isLoading || videoStore.currentResult || videoStore.hasBatchResults || videoStore.hasBatchErrors || videoStore.error)) {
    videoStore.clearResult()
  }
  void nextTick(autoResize)
}, { flush: 'sync' })

onMounted(() => {
  autoResize()
  window.addEventListener('resize', updateLayout)
  document.addEventListener('click', onClickOutside, true)
  document.addEventListener('click', onDocClick)
})

onUnmounted(() => {
  window.removeEventListener('resize', updateLayout)
  document.removeEventListener('click', onClickOutside, true)
  document.removeEventListener('click', onDocClick)
})

async function handleParse() {
  if (videoStore.isLoading || !videoStore.inputUrl.trim()) return
  historyOpen.value = false
  if (compact.value) inputRef.value?.blur()
  try { await videoStore.smartParse(videoStore.inputUrl.trim()) } catch { /* store handles */ }
}
</script>

<style lang="scss" scoped>
@use '@/styles/mixins' as *;

// ============================================================
// Hero Search — 英雄区居中搜索
// ============================================================
.hero-search {
  position: relative;
  display: flex;
  flex-direction: column;
  align-items: center;
  text-align: center;
  width: 100%;
  max-width: 680px;
  margin: 0 auto;
  padding: var(--spacing-md) 0;

  // ---- 一体化卡片容器 ----
  &__card {
    width: 100%;
    backdrop-filter: blur(var(--glass-blur)) saturate(150%);
    -webkit-backdrop-filter: blur(var(--glass-blur)) saturate(150%);
    background: var(--search-card-bg);
    border: 1px solid rgba(255, 255, 255, var(--glass-border-opacity));
    border-radius: var(--radius-lg);
    box-shadow: 0 4px 24px rgba(0, 0, 0, 0.12), var(--shadow-card-inner);
    transition: all 0.3s var(--ease-out);
    animation: fadeInUp 0.6s var(--ease-out) 0.1s both;

    &.focused,
    &.hasValue {
      background: var(--search-card-bg-focus);
      border-color: var(--color-border-focus);
      box-shadow: 0 8px 40px rgba(0, 0, 0, 0.18),
                  0 0 0 1px var(--color-border-focus),
                  0 0 40px rgba(251, 114, 153, 0.08);
    }
  }

  // ---- 搜索栏（卡片上半） ----
  &__bar {
    width: 100%;
    display: flex;
    align-items: center;
    min-height: 52px;
    padding: 0 12px 0 20px;
    gap: 12px;

    // 多行时按钮贴底
    &.multiline {
      align-items: flex-end;
      padding: 10px 8px 10px 20px;
    }

    @include mobile {
      min-height: 48px;
      padding: 6px 6px 6px 16px;
      gap: 8px;
    }
  }

  // ---- 分隔线 ----
  &__divider {
    height: 1px;
    margin: 0 16px;
    background: linear-gradient(
      90deg,
      transparent,
      rgba(255, 255, 255, 0.06) 20%,
      rgba(255, 255, 255, 0.06) 80%,
      transparent
    );
  }

  &__bar-icon {
    color: var(--color-text-placeholder);
    font-size: 14px;
    flex-shrink: 0;
    transition: color var(--transition-fast);

    .hero-search__card.focused & {
      color: var(--color-primary);
    }
  }

  &__input {
    flex: 1;
    min-width: 0;
    border: none;
    background: transparent;
    color: var(--color-text-primary);
    font-size: 15px;
    font-family: var(--font-family);
    outline: none;
    resize: none;
    overflow-y: auto;
    line-height: 22px;
    height: 22px;
    max-height: 110px;
    padding: 0;
    margin: 0;

    &::placeholder {
      color: var(--color-text-placeholder);
    }

    @include mobile {
      font-size: 14px;
    }
  }

  &__clear {
    @include btn-reset;
    width: 28px;
    height: 28px;
    border-radius: 50%;
    color: var(--color-text-secondary);
    font-size: 12px;
    flex-shrink: 0;

    &:hover {
      background: var(--color-bg-hover);
      color: var(--color-text-primary);
    }
  }

  &__submit {
    @include btn-reset;
    height: 40px;
    padding: 0 20px;
    border-radius: var(--radius-full);
    background: linear-gradient(135deg, var(--color-primary), var(--color-accent));
    color: white;
    font-size: var(--font-size-sm);
    font-weight: var(--font-weight-bold);
    flex-shrink: 0;
    gap: 6px;
    box-shadow: 0 2px 12px var(--color-primary-glow);
    transition: all 0.25s var(--ease-out);

    &:hover:not(:disabled) {
      transform: translateY(-1px);
      box-shadow: 0 6px 24px var(--color-primary-glow);
    }

    &:active:not(:disabled) {
      transform: translateY(0);
    }

    @include mobile {
      height: 36px;
      padding: 0 14px;
    }
  }

  &__submit-text {
    @include mobile {
      display: none;
    }
  }

  // ---- 工具行（卡片下半） ----
  &__tools {
    width: 100%;
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 6px 12px 8px 20px;
    gap: var(--spacing-sm);

    @include mobile {
      flex-wrap: wrap;
      justify-content: center;
      padding: 6px 10px;
    }
  }

  &__options {
    display: flex;
    align-items: center;
    gap: 6px;
    flex: 1;
    min-width: 0;
    @include mobile { flex: 1 0 100%; justify-content: center; }
    overflow-x: auto;
    @include hide-scrollbar;
  }

  &__actions {
    display: flex;
    gap: 4px;
    flex-shrink: 0;
  }
}

// ---- Pill 按钮 ----
.action-pill {
  @include btn-reset;
  padding: 4px 12px;
  border-radius: var(--radius-full);
  font-size: var(--font-size-xs);
  color: var(--color-text-secondary);
  gap: 4px;
  border: 1px solid transparent;

  &:hover {
    color: var(--color-primary);
    background: var(--color-primary-light);
    border-color: rgba(251, 114, 153, 0.15);
  }

  @include mobile {
    span { display: none; }
    padding: 4px 8px;
  }
}

// ---- 工具行动画 ----
.tools-fade-enter-active { transition: all 0.3s var(--ease-out); }
.tools-fade-leave-active { transition: all 0.2s ease; }
.tools-fade-enter-from { opacity: 0; transform: translateY(-6px); }
.tools-fade-leave-to { opacity: 0; transform: translateY(-4px); }

// ---- 历史记录 ----
.history-panel {
  position: absolute;
  top: calc(100%);
  left: 50%;
  transform: translateX(-50%);
  width: 100%;
  max-width: 420px;
  @include glass-elevated;
  border-radius: var(--radius-md);
  box-shadow: var(--shadow-lg);
  z-index: 50;
  overflow: hidden;
  margin-top: var(--spacing-xs);

  &__head {
    padding: var(--spacing-sm) var(--spacing-md);
    border-bottom: 1px solid var(--color-border);
    display: flex;
    justify-content: space-between;
    align-items: center;
    font-size: var(--font-size-sm);
    color: var(--color-text-secondary);

    button {
      @include btn-reset;
      font-size: var(--font-size-xs);
      color: var(--color-danger);
      padding: 2px 8px;
      border-radius: var(--radius-sm);
      &:hover { background: rgba(255, 71, 87, 0.1); }
    }
  }

  &__list {
    max-height: 220px;
    overflow-y: auto;
  }
}

.history-item {
  display: flex;
  align-items: center;
  padding: var(--spacing-sm) var(--spacing-md);
  cursor: pointer;
  transition: background var(--transition-fast);
  border-bottom: 1px solid var(--color-border);

  &:hover { background: var(--color-bg-hover); }
  &:last-child { border-bottom: none; }

  &__title {
    flex: 1;
    font-size: var(--font-size-sm);
    color: var(--color-text-primary);
    @include text-ellipsis;
  }

  &__del {
    @include btn-reset;
    width: 24px;
    height: 24px;
    border-radius: 50%;
    color: var(--color-text-secondary);
    font-size: var(--font-size-xs);
    flex-shrink: 0;
    &:hover { color: var(--color-danger); background: rgba(255, 71, 87, 0.1); }
  }
}

.drop-enter-active { transition: all 0.2s var(--ease-out); }
.drop-leave-active { transition: all 0.15s ease; }
.drop-enter-from, .drop-leave-to { opacity: 0; transform: translate(-50%, -8px); }

// ---- 自定义下拉选择器 ----
.custom-select {
  position: relative;
  flex-shrink: 0;

  &__trigger {
    padding: 4px 10px;
    font-size: var(--font-size-xs);
    border: 1px solid var(--color-border);
    border-radius: var(--radius-full);
    background: var(--color-bg-input);
    color: var(--color-text-primary);
    cursor: url("/cursor-pointer.svg") 6 2, pointer;
    transition: all 0.2s;
    font-family: var(--font-family);
    display: flex;
    align-items: center;
    gap: 6px;
    white-space: nowrap;
    user-select: none;

    i {
      font-size: 10px;
      transition: transform 0.2s;
      &.rotated { transform: rotate(180deg); }
    }

    &:hover { border-color: var(--color-primary); }
  }

  &__menu {
    position: absolute;
    bottom: calc(100% + 6px);
    left: 50%;
    transform: translateX(-50%);
    min-width: 90px;
    background: var(--color-bg-elevated, #1e1e2e);
    border: 1px solid rgba(255, 255, 255, 0.1);
    border-radius: var(--radius-md, 10px);
    box-shadow: 0 8px 24px rgba(0, 0, 0, 0.3);
    overflow: hidden;
    z-index: 200;
    backdrop-filter: blur(16px);
  }

  &__item {
    padding: 8px 16px;
    font-size: var(--font-size-xs);
    color: var(--color-text-secondary);
    cursor: url("/cursor-pointer.svg") 6 2, pointer;
    transition: all 0.15s;
    white-space: nowrap;

    &:hover {
      background: rgba(251, 114, 153, 0.1);
      color: var(--color-text-primary);
    }

    &.active {
      color: #fb7299;
      font-weight: 600;
      background: rgba(251, 114, 153, 0.08);
    }
  }
}

// ---- 下拉动画 ----
.dropdown-enter-active { transition: all 0.2s ease; }
.dropdown-leave-active { transition: all 0.15s ease; }
.dropdown-enter-from, .dropdown-leave-to { opacity: 0; transform: translateX(-50%) translateY(6px); }

@include compact {
  .hero-search {
    &__card {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      grid-template-areas: "title actions" "input input" "quality format" "submit submit";
      gap: 12px 10px;
      padding: 10px clamp(12px, 4vw, 20px) 18px;
      border-radius: 22px;
    }
    &__title {
      grid-area: title;
      align-self: center;
      font-size: 20px;
      text-align: left;
      color: #fff;
      letter-spacing: .02em;
    }
    &__bar, &__tools { display: contents; }
    &__divider, &__bar-icon { display: none; }
    &__input {
      grid-area: input;
      width: 100%;
      min-height: 92px;
      max-height: 140px;
      font-size: 16px;
      border: 1px solid rgba(255, 255, 255, .14);
      border-radius: 14px;
      background: rgba(0, 0, 0, .23);
      color: #fff;
      padding: 14px;
      overflow-wrap: anywhere;
      &::placeholder { color: #d2d7e3; opacity: 1; }
      &:focus { border-color: var(--color-primary); }
    }
    &__card.hasValue &__input { padding-right: 44px; }
    &__hint {
      grid-area: input;
      pointer-events: none;
      align-self: start;
      text-align: left;
      margin: 44px 15px 0;
      color: #a8afc1;
      font-size: 13px;
    }
    &__clear {
      grid-area: input;
      place-self: start end;
      width: 44px;
      height: 44px;
      font-size: 16px;
      color: #c8cedb;
    }
    &__actions { grid-area: actions; justify-self: end; gap: 8px; }
    &__submit {
      grid-area: submit;
      flex-direction: row-reverse;
      height: 50px;
      border-radius: 14px;
      font-size: 16px;
      gap: 10px;
      background: linear-gradient(105deg, #fb7299, #ee527e);
      &:disabled { opacity: .75; box-shadow: none; }
    }
    &__submit-text { display: inline; }
  }

  .action-pill {
    padding: 0 4px;
    min-height: 44px;
    font-size: 14px;
    gap: 6px;
    color: #dce2ee;
    span { display: inline; }
    &:first-child { color: #ff9cb9; }
  }

  .touch-option {
    grid-area: format;
    position: relative;
    display: flex;
    min-width: 0;
    min-height: 48px;
    align-items: center;
    justify-content: start;
    gap: 8px;
    padding: 0 12px;
    background: rgba(255, 255, 255, .07);
    border: 1px solid rgba(255, 255, 255, .09);
    border-radius: 12px;
    color: #fff;
    font-size: 14px;
    font-weight: 600;
    &.hero-search__options { grid-area: quality; }
    &--off { opacity: .52; }
    span { min-width: 0; overflow-wrap: anywhere; line-height: 1.3; }
    i:first-child { color: #6ed4fa; }
    i:last-of-type { margin-left: auto; color: #b2b9cb; font-size: 11px; }
    &:focus-within { border-color: var(--color-primary); }
    :deep(select) {
      position: absolute;
      inset: 0;
      width: 100%;
      height: 100%;
      font-size: 16px;
      opacity: 0;
    }
  }

  .history-panel {
    position: static;
    transform: none;
    max-width: none;
    margin-top: 12px;
    text-align: left;
    background: #1a1e2b;
    &__head { padding: 0 8px 0 14px; }
    &__head button { min-height: 44px; font-size: 14px; }
  }
  .history-item {
    padding: 2px 0 2px 14px;
    &__title { min-width: 0; font-size: 14px; }
    &__del { width: 44px; height: 44px; font-size: 15px; }
  }
}

@media (max-width: 359px) {
  .touch-option { padding: 0 8px; gap: 6px; }
  .hero-search__actions { gap: 2px; }
}

@media (max-height: 540px) and (max-width: 1023.98px) {
  .hero-search__card { gap: 8px; padding-block: 4px 12px; }
  .hero-search__input { min-height: 78px; }
}
</style>
