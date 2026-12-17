import type { DeletedTask, LiveTask, TaskSnapshot } from '@desk-note/types'

const PREFIX = '<!--desk-note-v1:'
const SUFFIX = '-->'

interface LiveMetadata {
  v: 1
  kind: 'live'
  taskId: string
  title: string
  createdAt: number
  createdDay: string
  updatedAt: number
  completedAt: number | null
  completedDay: string | null
  bodyBytes: number
  bodyHash: string
}

interface DeletedMetadata {
  v: 1
  kind: 'deleted'
  taskId: string
  deletedAt: number
}

type FileMetadata = LiveMetadata | DeletedMetadata

/** 用 UTF-8 字节长度定位正文边界，避免正文中的同名 Markdown 标题造成误截断。 */
export async function encodeTaskFile(snapshot: TaskSnapshot): Promise<string> {
  if (snapshot.kind === 'deleted') return encodeDeleted(snapshot)
  const bodyBytes = new TextEncoder().encode(snapshot.body).byteLength
  const metadata: LiveMetadata = {
    v: 1,
    kind: 'live',
    taskId: snapshot.taskId,
    title: snapshot.title,
    createdAt: snapshot.createdAt,
    createdDay: snapshot.createdDay,
    updatedAt: snapshot.updatedAt,
    completedAt: snapshot.completedAt,
    completedDay: snapshot.completedDay,
    bodyBytes,
    bodyHash: await sha256(snapshot.body)
  }
  const prefix = `${PREFIX}${encodeBase64(JSON.stringify(metadata))}${SUFFIX}\n`
  const header = buildLiveHeader(snapshot)
  return `${prefix}${header}${snapshot.body}`
}

/** 严格解码版本文件，遇到未知版本、非法字节或摘要不匹配时直接失败。 */
export async function decodeTaskFile(source: string): Promise<TaskSnapshot> {
  const firstLineEnd = source.indexOf('\n')
  if (firstLineEnd <= 0) throw new Error('便签文件缺少元数据行')
  const firstLine = source.slice(0, firstLineEnd)
  if (!firstLine.startsWith(PREFIX) || !firstLine.endsWith(SUFFIX)) throw new Error('便签文件元数据格式无效')
  const metadata = JSON.parse(decodeBase64(firstLine.slice(PREFIX.length, -SUFFIX.length))) as FileMetadata
  if (metadata.v !== 1 || !metadata.taskId || typeof metadata.kind !== 'string') throw new Error('不支持的便签文件版本')
  if (metadata.kind === 'deleted') {
    const expected = `${firstLine}\n# 已删除\n\n任务标识 ${metadata.taskId}\n`
    if (source !== expected) throw new Error('删除记录格式无效')
    return { kind: 'deleted', taskId: metadata.taskId, deletedAt: metadata.deletedAt }
  }
  const liveMetadata = metadata as LiveMetadata
  const header = buildLiveHeaderFromMetadata(liveMetadata)
  const bodyStart = firstLineEnd + 1 + header.length
  const bodyBytes = new TextEncoder().encode(source.slice(bodyStart)).byteLength
  const sourceBytes = new TextEncoder().encode(source)
  const prefixBytes = new TextEncoder().encode(`${firstLine}\n${header}`).byteLength
  const bodyStartBytes = prefixBytes
  const bodyEndBytes = bodyStartBytes + liveMetadata.bodyBytes
  if (bodyEndBytes > sourceBytes.byteLength) throw new Error('正文长度超出文件范围')
  const body = new TextDecoder('utf-8', { fatal: true }).decode(sourceBytes.slice(bodyStartBytes, bodyEndBytes))
  if (new TextEncoder().encode(body).byteLength !== liveMetadata.bodyBytes) throw new Error('正文字节长度不匹配')
  if (await sha256(body) !== liveMetadata.bodyHash) throw new Error('正文摘要不匹配')
  const legacySuffix = new TextDecoder('utf-8', { fatal: true }).decode(sourceBytes.slice(bodyEndBytes))
  if (legacySuffix && !legacySuffix.startsWith('\n\n## 工作进度\n\n')) throw new Error('便签文件尾部格式无效')
  return {
    kind: 'live',
    taskId: liveMetadata.taskId,
    title: liveMetadata.title,
    body,
    createdAt: liveMetadata.createdAt,
    createdDay: liveMetadata.createdDay,
    updatedAt: liveMetadata.updatedAt,
    completedAt: liveMetadata.completedAt,
    completedDay: liveMetadata.completedDay
  }
}

/** 只允许安全 Markdown 的基础渲染，正文永远以原文为权威。 */
export function renderSafeMarkdown(source: string): string {
  const escaped = escapeHtml(source)
  const lines = escaped.split('\n')
  const output: string[] = []
  let listType: 'ul' | 'ol' | null = null
  for (const line of lines) {
    const ordered = /^(\d+)\.\s+(.+)$/.exec(line)
    const unordered = /^[-*+]\s+(.+)$/.exec(line)
    if (ordered || unordered) {
      const nextListType = ordered ? 'ol' : 'ul'
      if (listType !== nextListType) {
        if (listType) output.push(`</${listType}>`)
        output.push(`<${nextListType}>`)
        listType = nextListType
      }
      output.push(`<li>${ordered?.[2] ?? unordered?.[1]}</li>`)
      continue
    }
    if (listType) {
      output.push(`</${listType}>`)
      listType = null
    }
    if (line.startsWith('### ')) output.push(`<h3>${line.slice(4)}</h3>`)
    else if (line.startsWith('## ')) output.push(`<h2>${line.slice(3)}</h2>`)
    else if (line.startsWith('# ')) output.push(`<h1>${line.slice(2)}</h1>`)
    else if (line) output.push(`<p>${line}</p>`)
  }
  if (listType) output.push(`</${listType}>`)
  return output.join('')
}

/**
 * 渲染更新日志（Release Notes）为受限 HTML。
 *
 * 与编辑器用的 renderSafeMarkdown 分开实现：更新日志来自远端发布清单，
 * 按「不可信输入」处理——先整体 HTML 转义，再在转义后的文本上做行内替换，
 * 链接协议白名单仅限 http/https，其余一律不生成标签。
 * 支持：# 标题、- / * / 1. 列表、**加粗**、[文本](链接)。
 */
export function renderReleaseNotes(source: string): string {
  const escaped = escapeHtml(source)
  const lines = escaped.split('\n')
  const output: string[] = []
  let listType: 'ul' | 'ol' | null = null
  for (const line of lines) {
    const ordered = /^(\d+)\.\s+(.+)$/.exec(line)
    const unordered = /^[-*+]\s+(.+)$/.exec(line)
    if (ordered || unordered) {
      const nextListType = ordered ? 'ol' : 'ul'
      const itemText = (ordered?.[2] ?? unordered?.[1]) ?? ''
      if (listType !== nextListType) {
        if (listType) output.push(`</${listType}>`)
        output.push(`<${nextListType}>`)
        listType = nextListType
      }
      output.push(`<li>${renderNotesInline(itemText)}</li>`)
      continue
    }
    if (listType) {
      output.push(`</${listType}>`)
      listType = null
    }
    if (line.startsWith('### ')) output.push(`<h3>${renderNotesInline(line.slice(4))}</h3>`)
    else if (line.startsWith('## ')) output.push(`<h2>${renderNotesInline(line.slice(3))}</h2>`)
    else if (line.startsWith('# ')) output.push(`<h1>${renderNotesInline(line.slice(2))}</h1>`)
    else if (line) output.push(`<p>${renderNotesInline(line)}</p>`)
  }
  if (listType) output.push(`</${listType}>`)
  return output.join('')
}

/** 行内格式：先链接后加粗。输入必须是已 HTML 转义的文本。 */
function renderNotesInline(escapedLine: string): string {
  // Markdown 链接语法 [文本](url)
  const withLinks = escapedLine.replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, (_match, text: string, url: string) => {
    return `<a href="${url}" target="_blank" rel="noopener noreferrer">${text}</a>`
  })
  // 裸 URL 自动转链接。前缀限定空白、括号或冒号（「官网：https://…」这类写法常见于发布说明），
  // 避免误命中已生成的 href 属性（其前缀是引号）；尾部的中英文标点留在链接外
  const withBare = withLinks.replace(/(^|[\s（(：:])(https?:\/\/[^\s]+)/g, (_match, prefix: string, url: string) => {
    const trimmed = url.replace(/[.,;!?）】"'，。；！？、）]+$/, '')
    const tail = url.slice(trimmed.length)
    return `${prefix}<a href="${trimmed}" target="_blank" rel="noopener noreferrer">${trimmed}</a>${tail}`
  })
  return withBare.replace(/\*\*([^*]+)\*\*/g, (_match, text: string) => `<strong>${text}</strong>`)
}

/** 将安全编辑面板中的基础块级 HTML 序列化回 Markdown，作为唯一持久化格式。 */
export function serializeSafeMarkdown(root: HTMLElement): string {
  return Array.from(root.childNodes)
    .map(node => serializeMarkdownBlock(node))
    .filter(Boolean)
    .join('\n\n')
}

function serializeMarkdownBlock(node: Node): string {
  if (node.nodeType === 3) return node.textContent?.trim() ?? ''
  if (node.nodeType !== 1) return ''
  const element = node as HTMLElement
  const text = element.textContent?.trim() ?? ''
  if (!text) return ''
  if (element.tagName === 'H1') return `# ${text}`
  if (element.tagName === 'H2') return `## ${text}`
  if (element.tagName === 'H3') return `### ${text}`
  if (element.tagName === 'OL' || element.tagName === 'UL') {
    return Array.from(element.children)
      .filter(child => child.tagName === 'LI')
      .map((child, index) => `${element.tagName === 'OL' ? `${index + 1}.` : '-'} ${child.textContent?.trim() ?? ''}`)
      .join('\n')
  }
  return text
}

function encodeDeleted(snapshot: DeletedTask): string {
  const metadata: DeletedMetadata = { v: 1, kind: 'deleted', taskId: snapshot.taskId, deletedAt: snapshot.deletedAt }
  return `${PREFIX}${encodeBase64(JSON.stringify(metadata))}${SUFFIX}\n# 已删除\n\n任务标识 ${snapshot.taskId}\n`
}

function buildLiveHeader(task: LiveTask): string {
  return buildLiveHeaderFromMetadata({ title: task.title, createdDay: task.createdDay, completedAt: task.completedAt, completedDay: task.completedDay, taskId: task.taskId })
}

function buildLiveHeaderFromMetadata(metadata: Pick<LiveMetadata, 'title' | 'createdDay' | 'completedAt' | 'completedDay' | 'taskId'>): string {
  const status = metadata.completedAt === null ? '未完成' : '已完成'
  const completedLine = metadata.completedAt === null ? '' : `- 完成日 ${metadata.completedDay}\n`
  return `# ${escapeDisplay(metadata.title)}\n\n- 创建日 ${metadata.createdDay}\n- 状态 ${status}\n${completedLine}- 任务标识 ${metadata.taskId}\n\n## 便签正文\n\n`
}

function escapeDisplay(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('\n', '  \n')
}

function escapeHtml(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#39;')
}

function encodeBase64(value: string): string {
  const bytes = new TextEncoder().encode(value)
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary)
}

function decodeBase64(value: string): string {
  const binary = atob(value)
  return new TextDecoder('utf-8', { fatal: true }).decode(Uint8Array.from(binary, char => char.charCodeAt(0)))
}

async function sha256(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('')
}
