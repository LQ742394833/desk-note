import type { DeletedTask, LiveTask, ProgressEntry, TaskSnapshot } from '@desk-note/types'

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
  progress: ProgressEntry[]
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
    bodyHash: await sha256(snapshot.body),
    progress: snapshot.progress
  }
  const prefix = `${PREFIX}${encodeBase64(JSON.stringify(metadata))}${SUFFIX}\n`
  const header = buildLiveHeader(snapshot)
  const progress = buildProgressSection(snapshot.progress)
  return `${prefix}${header}${snapshot.body}${progress}`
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
  const progressSource = new TextDecoder('utf-8', { fatal: true }).decode(sourceBytes.slice(bodyEndBytes))
  const expectedProgress = buildProgressSection(liveMetadata.progress)
  if (progressSource !== expectedProgress) throw new Error('进度时间轴格式不匹配')
  return {
    kind: 'live',
    taskId: liveMetadata.taskId,
    title: liveMetadata.title,
    body,
    createdAt: liveMetadata.createdAt,
    createdDay: liveMetadata.createdDay,
    updatedAt: liveMetadata.updatedAt,
    completedAt: liveMetadata.completedAt,
    completedDay: liveMetadata.completedDay,
    progress: liveMetadata.progress
  }
}

/** 只允许安全 Markdown 的基础渲染，正文永远以原文为权威。 */
export function renderSafeMarkdown(source: string): string {
  const escaped = escapeHtml(source)
  return escaped
    .split('\n')
    .map(line => {
      if (line.startsWith('### ')) return `<h3>${line.slice(4)}</h3>`
      if (line.startsWith('## ')) return `<h2>${line.slice(3)}</h2>`
      if (line.startsWith('# ')) return `<h1>${line.slice(2)}</h1>`
      if (line.startsWith('- ')) return `<li>${line.slice(2)}</li>`
      return line ? `<p>${line}</p>` : ''
    })
    .join('')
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

function buildProgressSection(progress: ProgressEntry[]): string {
  const rows = progress.length === 0 ? '暂无进度\n' : progress.map(item => `- ${item.workDay} ${escapeDisplay(item.text)}\n`).join('')
  return `\n\n## 工作进度\n\n${rows}`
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
