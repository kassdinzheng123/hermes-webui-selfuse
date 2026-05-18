<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { useMessage } from 'naive-ui'
import type MarkdownIt from 'markdown-it'
import MarkdownItConstructor from 'markdown-it'
import { handleCodeBlockCopyClick, renderHighlightedCodeBlock } from './highlight'
import { repairNestedMarkdownFences } from './markdownFenceRepair'
import {
  MERMAID_MAX_DIAGRAMS_PER_MESSAGE,
  MERMAID_MAX_SOURCE_LENGTH,
  MERMAID_RENDER_TIMEOUT_MS,
  decodeMermaidSource,
  isMermaidFence,
  renderMermaidPlaceholder,
} from './mermaidRenderer'
import { downloadFile, getDownloadUrl } from '@/api/hermes/download'

const props = withDefaults(defineProps<{
    content: string
    mentionNames?: string[]
    deferHtmlRender?: boolean
    deferHtmlPlaceholder?: boolean
}>(), {
    mentionNames: () => [],
    deferHtmlRender: false,
    deferHtmlPlaceholder: false,
})

const { t } = useI18n()
const message = useMessage()

const md: MarkdownIt = new MarkdownItConstructor({
  html: true,
  breaks: true,
  linkify: true,
  typographer: true,
  highlight(str: string, lang: string): string {
    return renderHighlightedCodeBlock(str, lang, t('common.copy'))
  },
})

const defaultFenceRenderer = md.renderer.rules.fence?.bind(md.renderer.rules)

const HTML_LANGUAGE_ALIASES = new Set(['html', 'htm'])
const HTML_DOCUMENT_REGEX = /^(?:<!doctype\s+html\b[^>]*>\s*)?<html\b[\s\S]*<\/html>$/i

function normalizeFenceLanguage(info?: string): string {
  return (info || '').trim().split(/\s+/)[0].toLowerCase()
}

function isHtmlPreviewContent(content: string): boolean {
  return HTML_DOCUMENT_REGEX.test(content.trim())
}

function shouldRenderHtmlPreview(info: string | undefined, content: string): boolean {
  const language = normalizeFenceLanguage(info)
  return HTML_LANGUAGE_ALIASES.has(language) || (!language && isHtmlPreviewContent(content))
}

function escapeHtmlAttribute(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function isStandaloneHtmlFence(content: string): boolean {
  const trimmed = content.trim()
  const open = trimmed.match(/^(`{3,}|~{3,})[ \t]*(?:html|htm)(?:[ \t][^\n]*)?\n/i)
  if (!open) return false

  const fence = escapeRegExp(open[1])
  const rest = trimmed.slice(open[0].length)
  const anyCloseRe = new RegExp(`\n${fence}[ \t]*(?:\n|$)`)
  const closingAtEndRe = new RegExp(`\n${fence}[ \t]*$`)

  return !anyCloseRe.test(rest) || closingAtEndRe.test(trimmed)
}

function shouldDeferHtmlPreview(content: string): boolean {
  const trimmed = content.trim()
  return isHtmlPreviewContent(trimmed) || isStandaloneHtmlFence(trimmed)
}

function buildHtmlPreviewResizeScript(previewId: string): string {
  return `<script>
(() => {
  const previewId = ${JSON.stringify(previewId)};
  let resizeObserver;
  let mutationObserver;
  let frame = 0;
  const readHeight = () => {
    const doc = document.documentElement;
    const body = document.body;
    return Math.ceil(Math.max(
      doc ? doc.scrollHeight : 0,
      doc ? doc.offsetHeight : 0,
      body ? body.scrollHeight : 0,
      body ? body.offsetHeight : 0,
      1
    ));
  };
  const postHeight = () => {
    parent.postMessage({ type: 'hermes-html-preview-size', previewId, height: readHeight() }, '*');
  };
  const schedule = () => {
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(() => requestAnimationFrame(postHeight));
  };
  window.addEventListener('load', schedule);
  document.addEventListener('DOMContentLoaded', schedule);
  try {
    mutationObserver = new MutationObserver(schedule);
    mutationObserver.observe(document.documentElement, { childList: true, subtree: true, attributes: true, characterData: true });
  } catch (_) {}
  try {
    if ('ResizeObserver' in window) {
      resizeObserver = new ResizeObserver(schedule);
      resizeObserver.observe(document.documentElement);
      if (document.body) resizeObserver.observe(document.body);
    }
  } catch (_) {}
  setTimeout(schedule, 0);
  setTimeout(schedule, 100);
  setTimeout(schedule, 500);
  setInterval(postHeight, 1000);
})();
<\/script>`
}

function injectHtmlPreviewResizeScript(htmlDoc: string, previewId?: string): string {
  if (!previewId) return htmlDoc
  const script = buildHtmlPreviewResizeScript(previewId)
  if (/<\/body>/i.test(htmlDoc)) {
    return htmlDoc.replace(/<\/body>/i, `${script}</body>`)
  }
  if (/<\/html>/i.test(htmlDoc)) {
    return htmlDoc.replace(/<\/html>/i, `${script}</html>`)
  }
  return `${htmlDoc}${script}`
}

function buildHtmlPreviewSrcDoc(htmlContent: string, previewId?: string): string {
  let srcDoc: string
  if (!htmlContent.trim()) {
    srcDoc = '<!DOCTYPE html><html><body></body></html>'
  } else if (/<\/body>/i.test(htmlContent)) {
    srcDoc = htmlContent
  } else if (/<\/html>/i.test(htmlContent)) {
    srcDoc = htmlContent.replace(/<\/html>/i, '<body></body></html>')
  } else {
    srcDoc = `<!DOCTYPE html><html><body>${htmlContent}</body></html>`
  }

  return injectHtmlPreviewResizeScript(srcDoc, previewId)
}

function getHtmlPreviewIndex(env: any): number {
  if (!Array.isArray(env.htmlPreviews)) {
    env.htmlPreviews = []
  }
  const index = env.htmlPreviews.length
  env.htmlPreviews.push(String(env.currentHtmlPreviewContent || ''))
  return index
}

function estimateStreamingTokens(content: string): number {
  const text = content.trim()
  if (!text) return 0
  const cjkChars = text.match(/[\u3400-\u9fff\uf900-\ufaff]/g)?.length || 0
  const nonCjkText = text.replace(/[\u3400-\u9fff\uf900-\ufaff]/g, ' ')
  const wordLike = nonCjkText.match(/[A-Za-z0-9_]+(?:[-'][A-Za-z0-9_]+)?|[^\sA-Za-z0-9_]/g)?.length || 0
  return Math.max(1, Math.round(cjkChars + wordLike * 1.3))
}

function renderHtmlPreviewFrame(htmlContent: string, index: number, surface = false): string {
  const previewId = `${componentId}-html-preview-${index}`
  const srcDoc = escapeHtmlAttribute(buildHtmlPreviewSrcDoc(htmlContent.trim(), previewId))
  return `<section class="html-preview-card${surface ? ' html-preview-card--surface' : ''}">
    <div class="html-preview-header">
      <div class="html-preview-title">
        <span class="html-preview-dot"></span>
        <span>HTML Preview</span>
      </div>
      <div class="html-preview-actions">
        <button type="button" class="html-preview-action" data-html-preview-action="open" data-html-preview-index="${index}">Open</button>
        <button type="button" class="html-preview-action" data-html-preview-action="download" data-html-preview-index="${index}">Download</button>
      </div>
    </div>
    <iframe
      class="html-preview-frame"
      title="HTML Preview"
      data-html-preview-id="${previewId}"
      sandbox="allow-scripts allow-forms allow-popups allow-modals"
      referrerpolicy="no-referrer"
      srcdoc="${srcDoc}"
    ></iframe>
  </section>`
}

function renderHtmlRenderingPlaceholder(): string {
  return `<section class="html-preview-card html-preview-card--surface html-preview-card--loading" aria-live="polite" aria-busy="true">
    <div class="html-rendering-placeholder">
      <span class="html-rendering-text">渲染中…</span>
    </div>
  </section>`
}

md.renderer.rules.fence = (tokens, idx, options, env, self) => {
  const token = tokens[idx]
  if (isMermaidFence(token.info)) {
    return renderMermaidPlaceholder(token.content)
  }

  if (shouldRenderHtmlPreview(token.info, token.content)) {
    env.currentHtmlPreviewContent = token.content
    const index = getHtmlPreviewIndex(env)
    delete env.currentHtmlPreviewContent
    return renderHtmlPreviewFrame(token.content, index, true)
  }

  if (defaultFenceRenderer) {
    return defaultFenceRenderer(tokens, idx, options, env, self)
  }

  return self.renderToken(tokens, idx, options)
}

const markdownBody = ref<HTMLElement | null>(null)
const componentId = `hermes-mermaid-${Math.random().toString(36).slice(2)}`
const previewUrl = ref<string | null>(null)
const htmlPreviewContent = ref<string | null>(null)
const htmlPreviewScale = ref(1)
const htmlPreviewRefreshKey = ref(0)
const htmlPreviewFullscreen = ref(false)
let renderGeneration = 0
let unmounted = false

function isLocalFilePath(path: string): boolean {
  return path.startsWith('/') || /^[a-zA-Z]:[\\/]/.test(path)
}

function normalizeLocalFilePath(path: string): string {
  return /^[a-zA-Z]:\\/.test(path) ? path.replace(/\\/g, '/') : path
}

const showHtmlRenderingPlaceholder = computed(() => (
  props.deferHtmlRender &&
  props.deferHtmlPlaceholder &&
  shouldDeferHtmlPreview(props.content)
))

const htmlRenderingTokenCount = computed(() => estimateStreamingTokens(props.content))
const formattedHtmlRenderingTokenCount = computed(() => htmlRenderingTokenCount.value.toLocaleString())

const renderResult = computed(() => {
  const normalizedContent = props.content.trim()
  const env: { htmlPreviews: string[]; currentHtmlPreviewContent?: string } = { htmlPreviews: [] }
  let html: string
  if (props.deferHtmlRender && showHtmlRenderingPlaceholder.value) {
    html = renderHtmlRenderingPlaceholder()
  } else if (isHtmlPreviewContent(normalizedContent) && !props.deferHtmlRender) {
    env.currentHtmlPreviewContent = normalizedContent
    const index = getHtmlPreviewIndex(env)
    delete env.currentHtmlPreviewContent
    html = renderHtmlPreviewFrame(normalizedContent, index, true)
  } else {
    html = md.render(repairNestedMarkdownFences(props.content), env)
  }

  // Replace image src paths with download URLs
  html = html.replace(/\bsrc=(["'])([^"']+)\1/g, (match, quote, path) => {
    if (!isLocalFilePath(path)) return match
    const downloadUrl = getDownloadUrl(normalizeLocalFilePath(path))
    return `src=${quote}${downloadUrl}${quote}`
  })

  // Replace local file links with file card UI or video player
  // Match <a href="/tmp/file.pdf">filename</a> or <a href="C:/tmp/file.pdf">filename</a>
  html = html.replace(/<a href="([^"]+)">([^<]+)<\/a>/g, (match, rawPath, filename) => {
    if (!isLocalFilePath(rawPath)) return match

    const path = normalizeLocalFilePath(rawPath)
    const fileName = filename.trim()
    const ext = path.split('.').pop()?.toLowerCase()

    // Video files: render as video player
    if (ext === 'mp4' || ext === 'webm' || ext === 'mov') {
      const downloadUrl = getDownloadUrl(path)
      return `<div class="markdown-video-container">
        <video class="markdown-video" controls preload="metadata" src="${downloadUrl}"></video>
        <div class="markdown-video-footer">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5">
            <polygon points="5 3 19 12 5 21 5 3"/>
          </svg>
          <span class="att-name">${fileName}</span>
        </div>
      </div>`
    }

    // Other files: render as file card
    return `<div class="markdown-file-card" data-path="${path}" data-filename="${fileName}" title="${t('download.downloadFile')}">
      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5">
        <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
        <polyline points="14 2 14 8 20 8" />
      </svg>
      <span class="att-name">${fileName}</span>
      <svg class="att-download-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
        <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
        <polyline points="7 10 12 15 17 10" />
        <line x1="12" y1="15" x2="12" y2="3" />
      </svg>
    </div>`
  })

  if (props.mentionNames && props.mentionNames.length > 0) {
    const escaped = props.mentionNames.map(n => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    const re = new RegExp(`(?<=[\\s>]|^)@(${escaped.join('|')})(?=\\s|$)`, 'gi')
    html = html.replace(re, '<span class="mention-highlight">@$1</span>')
  }
  return { html, htmlPreviews: env.htmlPreviews }
})

const renderedHtml = computed(() => renderResult.value.html)
const htmlPreviews = computed(() => renderResult.value.htmlPreviews)
const htmlPreviewSrcDoc = computed(() => buildHtmlPreviewSrcDoc(htmlPreviewContent.value || ''))

function openHtmlPreview(content: string): void {
  htmlPreviewContent.value = content
  htmlPreviewScale.value = 1
  htmlPreviewRefreshKey.value += 1
  htmlPreviewFullscreen.value = false
}

function closeHtmlPreview(): void {
  htmlPreviewContent.value = null
  htmlPreviewFullscreen.value = false
}

function refreshHtmlPreview(): void {
  htmlPreviewRefreshKey.value += 1
}

function zoomHtmlPreview(delta: number): void {
  htmlPreviewScale.value = Math.min(2, Math.max(0.5, Math.round((htmlPreviewScale.value + delta) * 10) / 10))
}

function sanitizeFilename(value: string): string {
  return value.replace(/[\\/:*?"<>|]+/g, '-').replace(/\s+/g, ' ').trim().slice(0, 80)
}

function htmlPreviewFilename(content: string): string {
  const title = content.match(/<title[^>]*>([^<]+)<\/title>/i)?.[1]
  const safeTitle = title ? sanitizeFilename(title) : ''
  return `${safeTitle || 'html-preview'}.html`
}

function downloadHtmlPreview(content: string): void {
  const blob = new Blob([content], { type: 'text/html;charset=utf-8' })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = htmlPreviewFilename(content)
  document.body.appendChild(a)
  a.click()
  document.body.removeChild(a)
  URL.revokeObjectURL(url)
}

function renderMermaidFallback(element: HTMLElement, source: string): void {
  element.outerHTML = renderHighlightedCodeBlock(source, 'mermaid', t('common.copy'))
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  let timeoutId: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, reject) => {
    timeoutId = setTimeout(() => {
      reject(new Error(`${label} timed out after ${timeoutMs}ms`))
    }, timeoutMs)
  })

  return Promise.race([promise, timeout]).finally(() => {
    if (timeoutId !== undefined) {
      clearTimeout(timeoutId)
    }
  })
}

function getScrollParent(el: HTMLElement | null): HTMLElement | null {
  if (!el) return null
  let current: HTMLElement | null = el.parentElement
  while (current) {
    const { overflow, overflowY } = getComputedStyle(current)
    if (overflow === 'auto' || overflow === 'scroll' || overflowY === 'auto' || overflowY === 'scroll') {
      return current
    }
    current = current.parentElement
  }
  return null
}

function cleanupMermaidRenderArtifacts(id: string): void {
  document.getElementById(id)?.remove()
  document.getElementById(`d${id}`)?.remove()
}

async function renderMermaidDiagrams(): Promise<void> {
  const generation = ++renderGeneration
  await nextTick()

  const root = markdownBody.value
  if (unmounted || generation !== renderGeneration || !root) return

  const pendingDiagrams = Array.from(root.querySelectorAll<HTMLElement>('[data-mermaid-pending="true"]'))
  if (pendingDiagrams.length === 0) return

  const diagramsToRender = pendingDiagrams.slice(0, MERMAID_MAX_DIAGRAMS_PER_MESSAGE)
  const diagramsToFallback = pendingDiagrams.slice(MERMAID_MAX_DIAGRAMS_PER_MESSAGE)

  for (const element of diagramsToFallback) {
    renderMermaidFallback(element, decodeMermaidSource(element.getAttribute('data-mermaid-source')))
  }

  const renderCandidates = diagramsToRender
    .map(element => ({
      element,
      source: decodeMermaidSource(element.getAttribute('data-mermaid-source')),
    }))

  const validDiagrams = [] as typeof renderCandidates
  for (const candidate of renderCandidates) {
    if (unmounted || generation !== renderGeneration || !root.contains(candidate.element)) return

    if (!candidate.source || candidate.source.length > MERMAID_MAX_SOURCE_LENGTH) {
      renderMermaidFallback(candidate.element, candidate.source)
      continue
    }

    validDiagrams.push(candidate)
  }

  if (validDiagrams.length === 0) return

  let mermaid: typeof import('mermaid').default

  try {
    mermaid = (await withTimeout(import('mermaid'), MERMAID_RENDER_TIMEOUT_MS, 'Mermaid import')).default
    if (unmounted || generation !== renderGeneration) return

    mermaid.initialize({
      startOnLoad: false,
      securityLevel: 'strict',
    })
  } catch {
    if (unmounted || generation !== renderGeneration) return
    for (const { element, source } of validDiagrams) {
      if (root.contains(element)) {
        renderMermaidFallback(element, source)
      }
    }
    return
  }

  for (const [index, { element, source }] of validDiagrams.entries()) {
    if (unmounted || generation !== renderGeneration || !root.contains(element)) return

    try {
      const id = `${componentId}-${generation}-${index}`
      const result = await withTimeout(mermaid.render(id, source), MERMAID_RENDER_TIMEOUT_MS, 'Mermaid render')
      cleanupMermaidRenderArtifacts(id)
      if (unmounted || generation !== renderGeneration || !root.contains(element)) return

      element.removeAttribute('data-mermaid-pending')
      element.removeAttribute('data-mermaid-source')
      element.innerHTML = result.svg
      // After mermaid renders, scroll the nearest scrollable ancestor to bottom
      nextTick(() => {
        const scrollParent = getScrollParent(markdownBody.value)
        if (scrollParent) {
          scrollParent.scrollTop = scrollParent.scrollHeight
        }
      })
    } catch {
      cleanupMermaidRenderArtifacts(`${componentId}-${generation}-${index}`)
      if (unmounted || generation !== renderGeneration || !root.contains(element)) return
      renderMermaidFallback(element, source)
    }
  }
}

function handleHtmlPreviewSizeMessage(event: MessageEvent): void {
  const data = event.data
  if (!data || typeof data !== 'object') return
  if (data.type !== 'hermes-html-preview-size') return
  const previewId = typeof data.previewId === 'string' ? data.previewId : ''
  if (!previewId.startsWith(`${componentId}-html-preview-`)) return
  const rawHeight = Number(data.height)
  if (!Number.isFinite(rawHeight) || rawHeight <= 0) return

  const root = markdownBody.value
  if (!root) return
  const iframe = Array.from(root.querySelectorAll<HTMLIFrameElement>('.html-preview-frame'))
    .find(frame => frame.dataset.htmlPreviewId === previewId)
  if (!iframe) return

  iframe.style.height = `${Math.ceil(Math.min(rawHeight, 120000))}px`
}

onMounted(() => {
  window.addEventListener('message', handleHtmlPreviewSizeMessage)
  void renderMermaidDiagrams()
})

watch(renderedHtml, () => {
  void renderMermaidDiagrams()
}, { flush: 'post' })

onBeforeUnmount(() => {
  window.removeEventListener('message', handleHtmlPreviewSizeMessage)
  unmounted = true
  renderGeneration += 1
})

async function handleMarkdownClick(event: MouseEvent): Promise<void> {
  const copyResult = await handleCodeBlockCopyClick(event)
  if (copyResult !== null) {
    if (copyResult) {
      message.success(t('common.copied'))
    } else {
      message.error(t('chat.copyFailed'))
    }
    return
  }

  const target = event.target as HTMLElement

  const htmlAction = target.closest('[data-html-preview-action]') as HTMLElement | null
  if (htmlAction) {
    event.preventDefault()
    event.stopPropagation()
    const index = Number(htmlAction.dataset.htmlPreviewIndex || 0)
    const content = htmlPreviews.value[index]
    if (!content) return
    if (htmlAction.dataset.htmlPreviewAction === 'download') {
      downloadHtmlPreview(content)
      return
    }
    openHtmlPreview(content)
    return
  }

  // Handle image clicks for preview
  const img = target.closest('img') as HTMLImageElement | null
  if (img) {
    event.preventDefault()
    previewUrl.value = img.src
    return
  }

  // Handle file card clicks for download
  const fileCard = target.closest('.markdown-file-card') as HTMLElement | null
  if (fileCard) {
    event.preventDefault()
    event.stopPropagation()
    const path = fileCard.getAttribute('data-path')
    const fileName = fileCard.getAttribute('data-filename')
    if (path) {
      message.info(t('download.downloading'))
      downloadFile(path, fileName || undefined).catch((err: Error) => {
        message.error(err.message || t('download.downloadFailed'))
      })
    }
    return
  }

  // Handle file path link clicks for download
  const link = target.closest('a') as HTMLAnchorElement | null
  if (!link) return

  const href = link.getAttribute('href')
  if (!href) return

  // Let http(s) links behave normally — use window.open to prevent
  // the hash-based router from intercepting the click
  if (href.startsWith('http://') || href.startsWith('https://')) {
    event.preventDefault()
    window.open(href, '_blank', 'noopener,noreferrer')
    return
  }

  // Full download URL: open directly (already has /api/hermes/download?path=...)
  if (href.startsWith('/api/hermes/download?')) {
    event.preventDefault()
    event.stopPropagation()
    const linkText = link.textContent || ''
    const fileName = linkText.startsWith('File: ') ? linkText.slice(6).trim() : linkText.trim()
    message.info(t('download.downloading'))
    // Parse the real file path from the existing query param
    const url = new URL(href, window.location.origin)
    const realPath = url.searchParams.get('path') || href
    downloadFile(realPath, fileName || undefined).catch((err: Error) => {
      message.error(err.message || t('download.downloadFailed'))
    })
    return
  }

  // File path links: intercept and download
  if (isLocalFilePath(href)) {
    event.preventDefault()
    event.stopPropagation()
    const linkText = link.textContent || ''
    const fileName = linkText.startsWith('File: ') ? linkText.slice(6).trim() : linkText.trim()
    message.info(t('download.downloading'))
    downloadFile(normalizeLocalFilePath(href), fileName || undefined).catch((err: Error) => {
      message.error(err.message || t('download.downloadFailed'))
    })
  }
}
</script>

<template>
  <div v-if="showHtmlRenderingPlaceholder" ref="markdownBody" class="markdown-body" @click="handleMarkdownClick">
    <section class="html-preview-card html-preview-card--surface html-preview-card--loading" aria-live="polite" aria-busy="true">
      <div class="html-rendering-placeholder">
        <span class="html-rendering-spinner"></span>
        <span class="html-rendering-text">渲染中…</span>
        <span class="html-rendering-token-count">{{ formattedHtmlRenderingTokenCount }} tokens</span>
      </div>
    </section>
  </div>
  <div v-else ref="markdownBody" class="markdown-body" v-html="renderedHtml" @click="handleMarkdownClick"></div>
  <Teleport to="body">
    <div v-if="previewUrl" class="image-preview-overlay" @click.self="previewUrl = null">
      <img :src="previewUrl" class="image-preview-img" @click="previewUrl = null" />
    </div>
  </Teleport>
  <Teleport to="body">
    <div v-if="htmlPreviewContent" class="html-preview-overlay" :class="{ fullscreen: htmlPreviewFullscreen }">
      <div class="html-preview-modal">
        <header class="html-preview-modal-header">
          <div class="html-preview-modal-title">
            <span class="html-preview-dot"></span>
            <span>HTML Preview</span>
          </div>
          <div class="html-preview-modal-actions">
            <button type="button" @click="zoomHtmlPreview(-0.1)">−</button>
            <span>{{ Math.round(htmlPreviewScale * 100) }}%</span>
            <button type="button" @click="zoomHtmlPreview(0.1)">+</button>
            <button type="button" @click="refreshHtmlPreview">Reload</button>
            <button type="button" @click="downloadHtmlPreview(htmlPreviewContent)">Download</button>
            <button type="button" @click="htmlPreviewFullscreen = !htmlPreviewFullscreen">
              {{ htmlPreviewFullscreen ? 'Exit Fullscreen' : 'Fullscreen' }}
            </button>
            <button type="button" @click="closeHtmlPreview">Close</button>
          </div>
        </header>
        <div class="html-preview-modal-body">
          <iframe
            :key="htmlPreviewRefreshKey"
            class="html-preview-modal-frame"
            :srcdoc="htmlPreviewSrcDoc"
            title="HTML Preview"
            sandbox="allow-scripts allow-forms allow-popups allow-modals allow-downloads"
            referrerpolicy="no-referrer"
            :style="{ width: `${100 / htmlPreviewScale}%`, height: `${100 / htmlPreviewScale}%`, transform: `scale(${htmlPreviewScale})` }"
          ></iframe>
        </div>
      </div>
    </div>
  </Teleport>
</template>

<style lang="scss">
@use '@/styles/variables' as *;

.markdown-body {
  font-family: $font-message;
  font-size: var(--chat-font-size);
  line-height: 1.65;
  min-width: 0;
  max-width: 100%;
  box-sizing: border-box;
  overflow-x: auto;

  p {
    margin: 0 0 8px;

    &:last-child {
      margin-bottom: 0;
    }
  }

  ul, ol {
    padding-left: 20px;
    margin: 4px 0 8px;
  }

  li {
    margin: 2px 0;
  }

  strong {
    color: $text-primary;
    font-weight: 600;
  }

  em {
    color: $text-secondary;
  }

  a {
    color: $accent-primary;
    text-decoration: underline;
    text-underline-offset: 2px;

    &:hover {
      color: $accent-hover;
    }
  }

  img {
    display: block;
    max-width: 200px;
    max-height: 160px;
    object-fit: contain;
    cursor: pointer;
    border-radius: 4px;
    margin: 8px 0;
  }

  .markdown-video-container {
    margin: 12px 0;
    border-radius: $radius-sm;
    overflow: hidden;
    background: #000;
    border: 1px solid $border-color;
  }

  .markdown-video {
    display: block;
    width: 100%;
    max-width: 640px;
    max-height: 480px;
    object-fit: contain;
  }

  .markdown-video-footer {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 8px 12px;
    background: rgba(0, 0, 0, 0.85);
    color: #fff;
    font-size: 12px;

    .att-name {
      flex: 1;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
  }

  .markdown-file-card {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 6px 10px;
    font-size: 12px;
    color: $text-secondary;
    background-color: rgba(0, 0, 0, 0.04);
    border: 1px solid $border-light;
    border-radius: $radius-sm;
    margin: 8px 0;
    cursor: pointer;
    transition: background-color 0.15s ease, border-color 0.15s ease;

    &:hover {
      background-color: rgba(0, 0, 0, 0.08);
      border-color: $border-color;
    }

    .att-name {
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
      max-width: 160px;
    }

    .att-download-icon {
      flex-shrink: 0;
      opacity: 0.6;
      transition: opacity 0.15s ease;
    }

    &:hover .att-download-icon {
      opacity: 1;
    }
  }

  blockquote {
    margin: 8px 0;
    padding: 4px 12px;
    border-left: 3px solid $border-color;
    color: $text-secondary;
  }

  code:not(.hljs) {
    background: $code-bg;
    padding: 2px 6px;
    border-radius: 4px;
    font-family: $font-code;
    font-size: 13px;
    color: $accent-primary;
  }

  table {
    width: 100%;
    border-collapse: collapse;
    margin: 8px 0;
    display: block;
    overflow-x: auto;

    th, td {
      padding: 6px 12px;
      border: 1px solid $border-color;
      text-align: left;
      font-size: 13px;
    }

    th {
      background: rgba(var(--accent-primary-rgb), 0.08);
      color: $text-primary;
      font-weight: 600;
    }

    td {
      color: $text-secondary;
    }
  }

  hr {
    border: none;
    border-top: 1px solid $border-color;
    margin: 12px 0;
  }

  .mermaid-diagram {
    margin: 10px 0;
    padding: 14px;
    border: 1px solid $border-color;
    border-radius: 8px;
    background: rgba(var(--accent-primary-rgb), 0.04);
    overflow-x: auto;

    svg {
      max-width: 100%;
      height: auto;
      display: block;
      margin: 0 auto;
    }
  }

  .mermaid-loading {
    color: $text-secondary;
    font-size: 13px;
    font-family: $font-code;
    min-height: 60px;
    display: flex;
    align-items: center;
    justify-content: center;
  }

  .html-preview-card {
    display: flex;
    flex-direction: column;
    width: min(100%, 980px);
    min-width: min(100%, 320px);
    min-height: 0;
    margin: 10px 0;
    overflow: visible;
    border: 1px solid $border-color;
    border-radius: $radius-md;
    background: $bg-card;
    box-shadow: 0 10px 30px rgba(0, 0, 0, 0.08);
  }

  .html-preview-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    min-height: 34px;
    padding: 0 12px;
    border-bottom: 1px solid $border-light;
    color: $text-secondary;
    background: rgba(var(--accent-primary-rgb), 0.04);
    font-family: $font-ui;
    font-size: 12px;
    font-weight: 600;
  }

  .html-preview-title,
  .html-preview-actions {
    display: flex;
    align-items: center;
    gap: 8px;
  }

  .html-preview-action {
    appearance: none;
    border: 1px solid $border-light;
    border-radius: 999px;
    background: $bg-card;
    color: $text-secondary;
    cursor: pointer;
    font: inherit;
    font-size: 11px;
    line-height: 1;
    padding: 5px 9px;
    transition: color 0.15s ease, border-color 0.15s ease, background-color 0.15s ease;

    &:hover {
      color: $text-primary;
      border-color: $border-color;
      background: rgba(var(--accent-primary-rgb), 0.06);
    }
  }

  .html-preview-dot {
    width: 8px;
    height: 8px;
    border-radius: 999px;
    background: $success;
    box-shadow: 0 0 0 3px rgba(var(--success-rgb), 0.12);
  }

  .html-preview-frame {
    display: block;
    width: 100%;
    height: 1px;
    min-height: 80px;
    border: 0;
    background: #ffffff;
  }

  .html-preview-card--loading {
    justify-content: center;
    min-height: 180px;
    height: min(34vh, 280px);
    background:
      linear-gradient(135deg, rgba(var(--accent-primary-rgb), 0.05), rgba(var(--accent-info-rgb), 0.04)),
      $bg-card;
  }

  .html-rendering-placeholder {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 10px;
    color: $text-secondary;
    font-family: $font-ui;
    font-size: 13px;
    font-weight: 600;
  }

  .html-rendering-text {
    white-space: nowrap;
  }

  .html-rendering-token-count {
    padding: 3px 8px;
    border: 1px solid rgba(var(--accent-primary-rgb), 0.18);
    border-radius: 999px;
    background: rgba(var(--accent-primary-rgb), 0.08);
    color: $text-muted;
    font-family: $font-code;
    font-size: 11px;
    font-weight: 600;
    line-height: 1;
    white-space: nowrap;
    transition: color 0.15s ease, background-color 0.15s ease;
  }

  .html-rendering-spinner {
    width: 16px;
    height: 16px;
    border: 2px solid rgba(var(--accent-primary-rgb), 0.18);
    border-top-color: $accent-primary;
    border-radius: 50%;
    animation: html-rendering-spin 0.8s linear infinite;
  }
}

@keyframes html-rendering-spin {
  to {
    transform: rotate(360deg);
  }
}

.message.assistant:has(.html-preview-card--surface) {
  .msg-body {
    width: 100% !important;
    max-width: 100% !important;
  }

  .msg-content {
    flex: 1 1 auto;
    min-width: 0;
  }

  .message-bubble,
  .markdown-body,
  .html-preview-card {
    width: 100%;
  }

  .message-bubble {
    padding: 0;
    overflow: hidden;
    background: transparent !important;
    background-color: transparent !important;
  }

  .markdown-body {
    line-height: 1;
    overflow: visible;
  }

  .html-preview-card--surface {
    height: auto;
    margin: 0;
    border-radius: 10px;
    box-shadow: none;
  }
}

.image-preview-overlay {
  position: fixed;
  inset: 0;
  z-index: 9999;
  background: rgba(0, 0, 0, 0.85);
  display: flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
}

.image-preview-img {
  max-width: 90vw;
  max-height: 90vh;
  object-fit: contain;
  border-radius: 4px;
  cursor: pointer;
}

.html-preview-overlay {
  position: fixed;
  inset: 0;
  z-index: 10000;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 24px;
  background: rgba(0, 0, 0, 0.72);

  &.fullscreen {
    padding: 0;

    .html-preview-modal {
      width: 100vw;
      height: 100vh;
      border-radius: 0;
    }
  }
}

.html-preview-modal {
  display: flex;
  flex-direction: column;
  width: min(1180px, 94vw);
  height: min(820px, 88vh);
  overflow: hidden;
  border: 1px solid $border-color;
  border-radius: $radius-lg;
  background: $bg-card;
  box-shadow: 0 24px 80px rgba(0, 0, 0, 0.35);
}

.html-preview-modal-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  min-height: 48px;
  padding: 8px 12px;
  border-bottom: 1px solid $border-color;
  background: $bg-card;
}

.html-preview-modal-title,
.html-preview-modal-actions {
  display: flex;
  align-items: center;
  gap: 8px;
}

.html-preview-modal-title {
  color: $text-primary;
  font-size: 13px;
  font-weight: 700;
}

.html-preview-modal-actions {
  flex-wrap: wrap;
  justify-content: flex-end;

  button {
    min-height: 28px;
    padding: 4px 9px;
    border: 1px solid $border-light;
    border-radius: 999px;
    background: $bg-card;
    color: $text-secondary;
    cursor: pointer;
    font-family: $font-ui;
    font-size: 12px;

    &:hover {
      color: $text-primary;
      border-color: $border-color;
      background: rgba(var(--accent-primary-rgb), 0.06);
    }
  }
}

.html-preview-modal-body {
  position: relative;
  flex: 1;
  overflow: auto;
  background:
    radial-gradient(rgba(var(--text-primary-rgb), 0.1) 1px, transparent 1px),
    $bg-secondary;
  background-size: 20px 20px;
}

.html-preview-modal-frame {
  display: block;
  min-width: 320px;
  min-height: 320px;
  border: 0;
  background: #ffffff;
  transform-origin: top left;
}
</style>
