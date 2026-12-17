<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { getCurrentWindow } from '@tauri-apps/api/window'
import { emit, listen } from '@tauri-apps/api/event'
import { invoke } from '@tauri-apps/api/core'
import { createTask, formatLocalDay } from '@desk-note/core'
import { renderReleaseNotes, renderSafeMarkdown, serializeSafeMarkdown } from '@desk-note/markdown'
import type { DailyView, LiveTask, StartupPolicy } from '@desk-note/types'
import { mergeSnapshots } from '@desk-note/sync'
import { disable as disableAutostart, enable as enableAutostart } from '@tauri-apps/plugin-autostart'
import { getVersion } from '@tauri-apps/api/app'
import QRCode from 'qrcode'
import { desktopApi } from './api'
import type { MobileAccessStatus } from './api'
import { syncDesktopRepository } from './sync'
import { checkForDesktopUpdate, installDesktopUpdate, SKIPPED_VERSION_KEY } from './update'
import type { UpdateInstallProgress } from './update'
import IconGlyph from './components/IconGlyph.vue'

const currentWindow = getCurrentWindow()
const currentWindowLabel = currentWindow.label
const noteTaskId = currentWindowLabel.startsWith('note-') ? currentWindowLabel.slice(5) : null
const isNoteWindow = computed(() => noteTaskId !== null)

type SaveState = 'saved' | 'dirty' | 'saving' | 'conflict' | 'error'
type FontScale = 'small' | 'medium' | 'large'
type ToastTone = 'success' | 'info' | 'error'
/** 强调色键名，与 styles.css 中 data-accent 五套变量组一一对应 */
type AccentKey = 'brass' | 'chart' | 'deep' | 'beacon' | 'graphite'

const FONT_SCALE_STORAGE_KEY = 'desk-note.font-scale'
const SYNC_SECTION_STORAGE_KEY = 'desk-note.sync-section-open'
const ACCENT_STORAGE_KEY = 'desk-note.accent'
// 跨窗口便签变更事件：任一窗口保存成功后广播，另一窗口刷新列表与草稿
const TASK_CHANGED_EVENT = 'desk-note:task-changed'
// 5 档深海强调色：dot 是选择器圆点的展示色，与各主题实际 accent 值近似
const ACCENT_CHOICES: Array<{ key: AccentKey; name: string; dot: string }> = [
  { key: 'brass', name: '黄铜', dot: '#c99a3d' },
  { key: 'deep', name: '深海蓝', dot: '#3f7fc0' },
  { key: 'chart', name: '海图青', dot: '#2fb3ab' },
  { key: 'beacon', name: '航标绿', dot: '#3cbf7e' },
  { key: 'graphite', name: '石墨', dot: '#7f93a5' },
]
const ACCENT_KEYS = ACCENT_CHOICES.map(choice => choice.key)
// 保存中 spinner 的最短可见时长：本地写盘过快时避免 loading 一闪而过
const MIN_SAVING_VISIBLE_MS = 450

const today = ref(formatLocalDay(new Date()))
const tasks = ref<LiveTask[]>([])
const selectedId = ref<string | null>(noteTaskId)
const titleDraft = ref('')
const bodyDraft = ref('')
const status = ref('正在读取本机记录')
const errorMessage = ref('')
const saveState = ref<SaveState>('saved')
// 独立于 saveState 的 spinner 可见状态，保证自动保存的 loading 至少显示一段时间
const savingSpin = ref(false)
let savingSpinTimer: ReturnType<typeof setTimeout> | undefined
const settingsOpen = ref(false)
const searchOpen = ref(false)
const searchQuery = ref('')
const searchSidebarInput = ref<HTMLInputElement | null>(null)
const searchGlobalInput = ref<HTMLInputElement | null>(null)
const editorRef = ref<HTMLElement | null>(null)
const autoStart = ref(true)
const startupPolicy = ref<StartupPolicy>('latest')
const startupSelectedTaskIds = ref<string[]>([])
const startupSelectedTaskId = computed({
  get: () => startupSelectedTaskIds.value[0] ?? '',
  set: (value: string) => { startupSelectedTaskIds.value = value ? [value] : [] }
})
const repoOwner = ref('')
const repoName = ref('')
const repoBranch = ref('main')
const repoToken = ref('')
const syncing = ref(false)
const syncError = ref(false)
const syncCompleted = ref(false)
const conflictDraft = ref<{ localTitle: string; localBody: string; remote: LiveTask } | null>(null)
const systemTheme = ref<'light' | 'dark'>('light')
const fontScale = ref<FontScale>('medium')
const accentKey = ref<AccentKey>('chart')
const syncSectionOpen = ref(true)
const toast = ref<{ message: string; tone: ToastTone } | null>(null)
const updatePrompt = ref<{ version: string; notes: string | null } | null>(null)
const updateCheckState = ref<'idle' | 'checking' | 'latest' | 'available' | 'error'>('idle')
const updateCheckMessage = ref('')
const checkingUpdate = ref(false)
const installingUpdate = ref(false)
const updateProgress = ref(0)
const creatingTask = ref(false)
const completingTask = ref(false)
const deletingTask = ref(false)
const savingStartup = ref(false)
const noteModeAction = ref<'desktop' | 'topmost' | null>(null)
let saveTimer: ReturnType<typeof setTimeout> | undefined
let toastTimer: ReturnType<typeof setTimeout> | undefined
let suppressAutosave = false
let themeMediaQuery: MediaQueryList | null = null
let themeChangeHandler: ((event: MediaQueryListEvent) => void) | null = null
let unlistenTaskChanged: (() => void) | null = null

/**
 * 已在界面新建、但尚未落库的任务 ID。
 * 这些任务在数据库里不存在，后端 save_task 要求 expected_rev 必须为 0，
 * 首次保存成功后再从集合中移除。
 */
const pendingNewTaskIds = new Set<string>()

/** 当前应用版本号，从 Tauri 运行时读取，避免界面写死版本与安装包不一致。 */
const appVersion = ref('')

// 移动端访问：面板开关、隧道状态、二维码与轮询定时器
const mobilePanelOpen = ref(false)
const mobileAccess = ref<MobileAccessStatus>({ running: false, url: null })
const mobileQrDataUrl = ref('')
const mobileStarting = ref(false)
const mobileError = ref('')
const mobileQrFailed = ref(false)
let mobilePollTimer: ReturnType<typeof setInterval> | undefined

/**
 * 隧道连接中：已发起启动但还没拿到公网地址。
 * cloudflared 需要 5–10 秒才会输出地址，这段时间必须有明确的等待反馈，
 * 否则界面看起来像点不动。同时覆盖从已连接状态重新启动的场景。
 */
const mobileConnecting = computed(() => mobileStarting.value || (mobileAccess.value.running && !mobileAccess.value.url))

const selected = computed(() => tasks.value.find(task => task.taskId === selectedId.value) ?? null)
const currentTaskStatus = computed(() => selected.value?.completedAt ? '已完成' : '进行中')
const daily = computed<DailyView>(() => ({
  day: today.value,
  carried: tasks.value.filter(task => !task.completedAt && task.createdDay < today.value),
  new: tasks.value.filter(task => task.createdDay === today.value && !task.completedAt),
  done: tasks.value.filter(task => task.completedDay === today.value)
}))
const taskGroups = computed(() => [
  { title: '此前未完成', tasks: daily.value.carried },
  { title: '今日新增', tasks: daily.value.new },
  { title: '今日完成', tasks: daily.value.done }
])
const filteredTaskGroups = computed(() => {
  const query = searchQuery.value.trim().toLowerCase()
  if (!query) return taskGroups.value
  return taskGroups.value.map(group => ({ ...group, tasks: group.tasks.filter(task => `${task.title}\n${task.body}`.toLowerCase().includes(query)) })).filter(group => group.tasks.length)
})
const saveStateLabel = computed(() => ({ saved: '已保存', dirty: '待保存', saving: '保存中', conflict: '需要确认', error: '保存失败' }[saveState.value]))
const gitSyncState = computed(() => {
  if (syncing.value) return { label: 'Git 同步中', detail: '正在交换便签数据', tone: 'syncing' }
  if (syncError.value) return { label: 'Git 同步失败', detail: '打开设置查看原因', tone: 'error' }
  if (!repoOwner.value.trim() || !repoName.value.trim() || !repoToken.value.trim()) return { label: 'Git 未配置', detail: '在设置中连接仓库', tone: 'pending' }
  if (syncCompleted.value) return { label: 'Git 已同步', detail: '刚刚完成同步', tone: 'ready' }
  return { label: 'Git 已就绪', detail: '点击右侧按钮立即同步', tone: 'ready' }
})
const localStateLabel = computed(() => errorMessage.value ? '需要处理' : '本机可用')
const syncSectionSummary = computed(() => {
  if (syncing.value) return '正在同步'
  if (syncError.value) return '同步失败'
  if (syncCompleted.value) return '已同步'
  if (repoOwner.value.trim() && repoName.value.trim() && repoBranch.value.trim() && repoToken.value.trim()) return '已配置'
  return '未配置'
})
const updateButtonLabel = computed(() => {
  if (checkingUpdate.value) return '检查中…'
  if (updateCheckState.value === 'latest') return '已是最新'
  if (updateCheckState.value === 'error') return '重试检查'
  return '检查更新'
})
/** 更新弹窗正文：远端发布清单的 markdown 渲染为受限 HTML，无内容时给默认说明。 */
const releaseNotesHtml = computed(() => renderReleaseNotes(updatePrompt.value?.notes || '本次更新包含稳定性和界面体验改进。'))

/** 将异常转换为可展示的中文消息，避免吞掉底层失败原因。 */
function messageFromCause(cause: unknown, fallback: string): string {
  if (cause instanceof Error) return cause.message
  if (typeof cause === 'string') return cause
  return fallback
}

/** 显示短时操作反馈，确保用户无需滚动页面即可确认结果。 */
function showToast(message: string, tone: ToastTone = 'success'): void {
  if (toastTimer) clearTimeout(toastTimer)
  toast.value = { message, tone }
  toastTimer = setTimeout(() => { toast.value = null }, 3200)
}

/** 更新文本框内容并恢复光标，保证 Markdown 快捷输入不会打断编辑位置。 */
function updateBodyInput(textarea: HTMLTextAreaElement, value: string, selectionStart: number, selectionEnd: number): void {
  bodyDraft.value = value
  nextTick(() => {
    textarea.focus()
    textarea.setSelectionRange(selectionStart, selectionEnd)
  })
}

/** 提供列表续写、空列表退出以及 Tab 缩进等 Markdown 编辑行为。 */
function handleBodyKeydown(event: KeyboardEvent): void {
  const textarea = event.currentTarget as HTMLTextAreaElement
  const value = textarea.value
  const start = textarea.selectionStart
  const end = textarea.selectionEnd
  const lineStart = value.lastIndexOf('\n', start - 1) + 1

  if (event.key === 'Tab') {
    event.preventDefault()
    const lineEndIndex = value.indexOf('\n', end)
    const lineEnd = lineEndIndex === -1 ? value.length : lineEndIndex
    const selectedLines = value.slice(lineStart, lineEnd).split('\n')
    const replacement = event.shiftKey
      ? selectedLines.map(line => line.startsWith('  ') ? line.slice(2) : line.startsWith('\t') ? line.slice(1) : line).join('\n')
      : selectedLines.map(line => `  ${line}`).join('\n')
    updateBodyInput(textarea, `${value.slice(0, lineStart)}${replacement}${value.slice(lineEnd)}`, lineStart, lineStart + replacement.length)
    return
  }

  if (event.key !== 'Enter' || start !== end) return
  const beforeCursor = value.slice(lineStart, start)
  const orderedMatch = /^(\s*)(\d+)\.\s+(.*)$/.exec(beforeCursor)
  const unorderedMatch = /^(\s*)([-*+])\s+(.*)$/.exec(beforeCursor)
  if (!orderedMatch && !unorderedMatch) return

  event.preventDefault()
  const indent = orderedMatch?.[1] ?? unorderedMatch?.[1] ?? ''
  const content = orderedMatch?.[3] ?? unorderedMatch?.[3] ?? ''
  const lineEndIndex = value.indexOf('\n', start)
  const lineEnd = lineEndIndex === -1 ? value.length : lineEndIndex
  if (!content.trim()) {
    updateBodyInput(textarea, `${value.slice(0, lineStart)}${value.slice(lineEnd)}`, lineStart, lineStart)
    return
  }

  const nextMarker = orderedMatch ? `${indent}${Number(orderedMatch[2]) + 1}. ` : `${indent}${unorderedMatch?.[2] ?? '-'} `
  const insertion = `\n${nextMarker}`
  updateBodyInput(textarea, `${value.slice(0, start)}${insertion}${value.slice(end)}`, start + insertion.length, start + insertion.length)
}

/** 切换数据与同步设置的展开状态，并保存到当前设备。 */
function toggleSyncSection(): void {
  syncSectionOpen.value = !syncSectionOpen.value
  localStorage.setItem(SYNC_SECTION_STORAGE_KEY, String(syncSectionOpen.value))
}

function replaceTask(task: LiveTask): void {
  tasks.value = tasks.value.map(item => item.taskId === task.taskId ? task : item)
}

/** 保存成功后广播给其它窗口（主窗口 ↔ 独立便签窗口）。广播失败不影响本地保存结果。 */
async function notifyTaskChanged(taskId: string): Promise<void> {
  try {
    await emit(TASK_CHANGED_EVENT, { taskId })
  } catch (cause) {
    console.warn('跨窗口便签同步通知失败', cause)
  }
}

/** 收到其它窗口的保存通知：刷新任务列表；若正是当前选中且本窗口没有未保存编辑，则同步草稿。 */
async function handleRemoteTaskChange(taskId: string): Promise<void> {
  try {
    const latest = await desktopApi.listTasks()
    tasks.value = latest
    if (taskId !== selectedId.value) return
    // 正在编辑/保存/冲突时绝不用远端内容覆盖本地草稿，避免吃掉用户输入
    if (saveState.value === 'dirty' || saveState.value === 'saving' || saveState.value === 'conflict') return
    const task = latest.find(item => item.taskId === taskId)
    if (!task) {
      // 任务已被其它窗口删除：便签窗口必须明确提示，否则表现为内容凭空消失
      if (isNoteWindow.value) errorMessage.value = '这条便签已不存在，可能已被删除'
      return
    }
    if (task.title !== titleDraft.value || task.body !== bodyDraft.value) selectTask(task)
  } catch (cause) {
    errorMessage.value = messageFromCause(cause, '读取本机数据失败')
  }
}

function selectTask(task: LiveTask): void {
  suppressAutosave = true
  selectedId.value = task.taskId
  titleDraft.value = task.title
  bodyDraft.value = task.body
  conflictDraft.value = null
  saveState.value = 'saved'
  suppressAutosave = false
  void nextTick(syncEditorFromBody)
}

/** 将当前 Markdown 同步到单框编辑面板，只在切换便签时重绘，避免输入时光标跳动。 */
function syncEditorFromBody(): void {
  if (!editorRef.value) return
  const html = renderSafeMarkdown(bodyDraft.value)
  const nextHtml = html || '<p><br></p>'
  if (editorRef.value.innerHTML !== nextHtml) editorRef.value.innerHTML = nextHtml
}

/** 从选区定位当前编辑块，供标题转换、列表转换和缩进操作使用。 */
function currentEditorBlock(): HTMLElement | null {
  const selection = window.getSelection()
  if (!selection || selection.rangeCount === 0) return null
  const node = selection.anchorNode
  const element = node?.nodeType === 1 ? node as HTMLElement : node?.parentElement
  const block = element?.closest('p,h1,h2,h3,li,div') as HTMLElement | null
  if (block && block !== editorRef.value) return block
  if (element === editorRef.value && node?.nodeType === 3) {
    const paragraph = document.createElement('p')
    paragraph.textContent = node.textContent ?? ''
    node.parentNode?.replaceChild(paragraph, node)
    const textNode = paragraph.firstChild
    const offset = Math.min(selection.anchorOffset, textNode?.textContent?.length ?? 0)
    const range = document.createRange()
    if (textNode) range.setStart(textNode, offset)
    else range.setStart(paragraph, 0)
    range.collapse(true)
    selection.removeAllRanges()
    selection.addRange(range)
    return paragraph
  }
  return null
}

/** 将光标放到编辑块末尾，保证实时转换后可以继续输入。 */
function focusEditorBlock(block: HTMLElement): void {
  const range = document.createRange()
  range.selectNodeContents(block)
  range.collapse(false)
  const selection = window.getSelection()
  selection?.removeAllRanges()
  selection?.addRange(range)
  editorRef.value?.focus()
}

/** 将编辑面板当前 DOM 序列化为 Markdown，触发现有自动保存链路。 */
function syncBodyFromEditor(editor: HTMLElement): void {
  bodyDraft.value = serializeSafeMarkdown(editor)
}

/** 将 Markdown 触发标记转换为语义化块，并把光标放回新块中。 */
function convertMarkdownMarker(block: HTMLElement, editor: HTMLElement): boolean {
  const text = block.textContent ?? ''
  const headingMarker = /^(#{1,3})$/.exec(text.trim())
  if (headingMarker) {
    const heading = document.createElement(`h${headingMarker[1].length}`)
    heading.append(document.createElement('br'))
    block.replaceWith(heading)
    syncBodyFromEditor(editor)
    focusEditorBlock(heading)
    return true
  }

  const listMarker = /^(?:[-*+]|\d+\.)$/.exec(text.trim())
  if (!listMarker) return false
  const list = document.createElement(/\d+\.$/.test(listMarker[0]) ? 'ol' : 'ul')
  const item = document.createElement('li')
  list.append(item)
  block.replaceWith(list)
  syncBodyFromEditor(editor)
  focusEditorBlock(item)
  return true
}

/** 在同一个编辑面板内完成 Markdown 块级转换和原生列表编辑。 */
function handleEditorKeydown(event: KeyboardEvent): void {
  if (event.isComposing) return
  const editor = event.currentTarget as HTMLElement
  const block = currentEditorBlock()
  if (event.key === 'Tab') {
    event.preventDefault()
    if (block?.tagName === 'LI') document.execCommand(event.shiftKey ? 'outdent' : 'indent')
    else document.execCommand('insertText', false, '  ')
    syncBodyFromEditor(editor)
    return
  }
  if ((event.key === ' ' || event.key === 'Spacebar') && block && (block.tagName === 'P' || block.tagName === 'DIV')) {
    if (convertMarkdownMarker(block, editor)) event.preventDefault()
    return
  }
  if (event.key !== 'Enter' || !block || (block.tagName !== 'P' && block.tagName !== 'DIV')) return
  const text = block.textContent ?? ''
  const headingMatch = /^(#{1,3})(?:\s+(.*))?$/.exec(text)
  const listMatch = /^(\s*)(?:(\d+)\.|[-*+])(?:\s+(.*))?$/.exec(text)
  if (!headingMatch && !listMatch) return

  event.preventDefault()
  if (headingMatch) {
    const heading = document.createElement(`h${headingMatch[1].length}`)
    heading.textContent = headingMatch[2] ?? ''
    const nextParagraph = document.createElement('p')
    block.replaceWith(heading)
    heading.after(nextParagraph)
    syncBodyFromEditor(editor)
    focusEditorBlock(nextParagraph)
    return
  }
  if (!listMatch) return
  const list = document.createElement(listMatch[2] ? 'ol' : 'ul')
  const item = document.createElement('li')
  item.textContent = listMatch[3]?.trim() ?? ''
  const nextItem = document.createElement('li')
  list.append(item, nextItem)
  block.replaceWith(list)
  syncBodyFromEditor(editor)
  focusEditorBlock(nextItem)
}

/** 处理编辑面板输入和粘贴，粘贴内容只接受纯文本。 */
function handleEditorInput(event: Event): void {
  syncBodyFromEditor(event.currentTarget as HTMLElement)
}

/** 将粘贴产生的普通段落转换为标题和列表，并合并相邻的同类列表。 */
function normalizePastedMarkdown(editor: HTMLElement): void {
  let lastBlock: HTMLElement | null = null
  for (const child of Array.from(editor.children)) {
    if (child.tagName !== 'P' && child.tagName !== 'DIV') continue
    const block = child as HTMLElement
    const text = block.textContent?.trim() ?? ''
    const headingMatch = /^(#{1,3})\s+(.+)$/.exec(text)
    const listMatch = /^(?:(\d+)\.|[-*+])\s+(.+)$/.exec(text)
    if (headingMatch) {
      const heading = document.createElement(`h${headingMatch[1].length}`)
      heading.textContent = headingMatch[2]
      block.replaceWith(heading)
      lastBlock = heading
      continue
    }
    if (!listMatch) continue
    const listType = listMatch[1] ? 'ol' : 'ul'
    const previous = block.previousElementSibling
    const list = previous?.tagName === listType.toUpperCase() ? previous : document.createElement(listType)
    const item = document.createElement('li')
    item.textContent = listMatch[2]
    list.append(item)
    if (list !== previous) block.replaceWith(list)
    else block.remove()
    lastBlock = item
  }
  syncBodyFromEditor(editor)
  if (lastBlock) focusEditorBlock(lastBlock)
}

function handleEditorPaste(event: ClipboardEvent): void {
  event.preventDefault()
  const text = event.clipboardData?.getData('text/plain') ?? ''
  if (!text) return
  document.execCommand('insertText', false, text)
  normalizePastedMarkdown(event.currentTarget as HTMLElement)
}

async function createNewTask(): Promise<void> {
  if (creatingTask.value) return
  creatingTask.value = true
  const task = createTask(new Date())
  // 登记为待落库任务：其 updatedAt 只是本地时间戳，不能当作乐观锁版本号提交
  pendingNewTaskIds.add(task.taskId)
  try {
    tasks.value = [task, ...tasks.value]
    selectTask(task)
    await saveCurrent('manual')
  } finally {
    creatingTask.value = false
  }
}

async function loadInitialData(): Promise<void> {
  // 任务列表是窗口渲染的前提，读取失败必须立刻暴露，不能与启动设置混在一起
  try {
    tasks.value = await desktopApi.listTasks()
  } catch (cause) {
    errorMessage.value = messageFromCause(cause, '读取本机数据失败')
    saveState.value = 'error'
    return
  }

  // 启动设置只影响初始选中项与开机自启，失败不应导致便签内容无法加载
  let policy: StartupPolicy = 'latest'
  let selectedIds: string[] = []
  try {
    const startup = await desktopApi.getStartup()
    autoStart.value = startup.autoStart
    startupPolicy.value = startup.policy
    startupSelectedTaskIds.value = startup.selectedTaskIds
    policy = startup.policy
    selectedIds = startup.selectedTaskIds
  } catch (cause) {
    errorMessage.value = messageFromCause(cause, '读取启动设置失败')
  }

  if (!isNoteWindow.value) {
    try {
      if (autoStart.value) await enableAutostart()
      else await disableAutostart()
    } catch (cause) {
      // 开机自启失败只影响开机行为，不应阻断便签加载
      errorMessage.value = messageFromCause(cause, '更新开机自启失败')
    }
  }

  // 便签窗口的 selectedId 已在初始化时锁定为本窗口任务，优先按它查找
  const initialTask = selectedId.value
    ? tasks.value.find(task => task.taskId === selectedId.value)
    : policy === 'selected'
      ? tasks.value.find(task => selectedIds.includes(task.taskId))
      : policy === 'latest'
        ? [...tasks.value].sort((left, right) => right.createdAt - left.createdAt)[0]
        : tasks.value[0]
  if (initialTask) selectTask(initialTask)
  // 便签窗口找不到目标任务（多为该便签已被删除）时，必须明确说明而不是留空白
  else if (isNoteWindow.value) errorMessage.value = '这条便签已不存在，可能已被删除'
  status.value = '已从本机读取，可离线使用'
}

async function refresh(): Promise<void> {
  tasks.value = await desktopApi.listTasks()
  if (selectedId.value) {
    const refreshed = tasks.value.find(task => task.taskId === selectedId.value)
    if (refreshed && saveState.value === 'saved') selectTask(refreshed)
  }
}

function isStaleSaveError(cause: unknown): boolean {
  return messageFromCause(cause, '').includes('其他窗口修改')
}

/** 后端判定为「记录不存在但版本号非 0」，说明该任务是尚未落库的新任务。 */
function isMissingTaskError(cause: unknown): boolean {
  return messageFromCause(cause, '').includes('版本必须为 0')
}

/** 处理桌面窗口间并发编辑：先尝试字段级合并，无法合并时交给用户确认。 */
async function handleStaleSave(baseTask: LiveTask, localTitle: string, localBody: string): Promise<void> {
  const latestTasks = await desktopApi.listTasks()
  const remote = latestTasks.find(task => task.taskId === baseTask.taskId)
  if (!remote) throw new Error('便签已被删除，请刷新后重试')
  tasks.value = latestTasks
  const localSnapshot: LiveTask = { ...baseTask, title: localTitle, body: localBody, updatedAt: Date.now() }
  const merged = mergeSnapshots(baseTask, localSnapshot, remote, '')
  if (merged.kind === 'merged' && merged.snapshot.kind === 'live') {
    suppressAutosave = true
    titleDraft.value = merged.snapshot.title
    bodyDraft.value = merged.snapshot.body
    suppressAutosave = false
    const result = await desktopApi.saveTask(merged.snapshot.taskId, merged.snapshot.title, merged.snapshot.body, remote.updatedAt)
    if (result.snapshot.kind !== 'live') throw new Error('保存结果不是有效的活动便签')
    replaceTask(result.snapshot)
    saveState.value = 'saved'
    status.value = '已自动合并并保存'
    errorMessage.value = ''
    void notifyTaskChanged(merged.snapshot.taskId)
    return
  }
  conflictDraft.value = { localTitle, localBody, remote }
  saveState.value = 'conflict'
  errorMessage.value = '检测到无法自动合并的修改，请选择保留本地或远端内容'
}

/** 保存当前标题和正文；自动保存与手动保存共用同一版本校验链路。 */
async function saveCurrent(source: 'manual' | 'auto' = 'manual'): Promise<void> {
  if (!selected.value) return
  if (saveTimer) clearTimeout(saveTimer)
  const baseTask = selected.value
  const localTitle = titleDraft.value
  const localBody = bodyDraft.value
  saveState.value = 'saving'
  status.value = source === 'auto' ? '自动保存中' : '保存中'
  // 待落库的新任务必须用 0 作为版本号，后端以此判定 INSERT
  const expectedRev = pendingNewTaskIds.has(baseTask.taskId) ? 0 : baseTask.updatedAt
  try {
    const result = await desktopApi.saveTask(baseTask.taskId, localTitle, localBody, expectedRev)
    if (result.snapshot.kind !== 'live') throw new Error('保存结果不是有效的活动便签')
    // 首次落库成功后，该任务转为正常任务，后续保存使用真实版本号
    pendingNewTaskIds.delete(baseTask.taskId)
    replaceTask(result.snapshot)
    saveState.value = 'saved'
    status.value = source === 'auto' ? '已自动保存到本机' : '已保存到本机'
    errorMessage.value = ''
    void notifyTaskChanged(baseTask.taskId)
    if (source === 'manual') showToast('已保存到本机')
  } catch (cause) {
    if (isStaleSaveError(cause)) {
      try {
        await handleStaleSave(baseTask, localTitle, localBody)
      } catch (mergeCause) {
        errorMessage.value = messageFromCause(mergeCause, '并发修改合并失败')
        saveState.value = 'error'
        showToast(errorMessage.value, 'error')
      }
      return
    }
    // 兜底自愈：任务在库中并不存在（例如界面新建后保存失败留下的幽灵条目），
    // 改按首次落库重试一次，避免用户被卡在无法保存的状态。
    if (isMissingTaskError(cause)) {
      pendingNewTaskIds.add(baseTask.taskId)
      try {
        const result = await desktopApi.saveTask(baseTask.taskId, localTitle, localBody, 0)
        if (result.snapshot.kind !== 'live') throw new Error('保存结果不是有效的活动便签')
        pendingNewTaskIds.delete(baseTask.taskId)
        replaceTask(result.snapshot)
        saveState.value = 'saved'
        status.value = source === 'auto' ? '已自动保存到本机' : '已保存到本机'
        errorMessage.value = ''
        void notifyTaskChanged(baseTask.taskId)
        if (source === 'manual') showToast('已保存到本机')
        return
      } catch (retryCause) {
        pendingNewTaskIds.delete(baseTask.taskId)
        errorMessage.value = messageFromCause(retryCause, '保存失败')
        saveState.value = 'error'
        status.value = '保存失败'
        showToast(errorMessage.value, 'error')
        return
      }
    }
    errorMessage.value = messageFromCause(cause, '保存失败')
    saveState.value = 'error'
    status.value = '保存失败'
    showToast(errorMessage.value, 'error')
  }
}

async function keepLocalConflict(): Promise<void> {
  if (!conflictDraft.value) return
  suppressAutosave = true
  titleDraft.value = conflictDraft.value.localTitle
  bodyDraft.value = conflictDraft.value.localBody
  suppressAutosave = false
  conflictDraft.value = null
  await saveCurrent('manual')
}

function useRemoteConflict(): void {
  if (!conflictDraft.value) return
  selectTask(conflictDraft.value.remote)
  conflictDraft.value = null
  errorMessage.value = ''
  status.value = '已采用远端版本'
}

async function completeCurrent(): Promise<void> {
  if (!selected.value || selected.value.completedAt) return
  if (completingTask.value) return
  completingTask.value = true
  try {
    const result = await desktopApi.completeTask(selected.value.taskId, Date.now(), today.value, selected.value.updatedAt)
    if (result.snapshot.kind !== 'live') throw new Error('完成结果不是有效的活动便签')
    replaceTask(result.snapshot)
    selectTask(result.snapshot)
    status.value = '任务已完成'
    showToast('任务已完成')
    void notifyTaskChanged(result.snapshot.taskId)
  } catch (cause) {
    errorMessage.value = messageFromCause(cause, '完成任务失败')
    showToast(errorMessage.value, 'error')
  } finally {
    completingTask.value = false
  }
}

async function deleteCurrent(): Promise<void> {
  if (!selected.value || deletingTask.value || !window.confirm('确认删除这条便签吗？')) return
  deletingTask.value = true
  try {
    const deletedTaskId = selected.value.taskId
    await desktopApi.deleteTask(deletedTaskId, selected.value.updatedAt)
    tasks.value = tasks.value.filter(task => task.taskId !== selected.value?.taskId)
    selectedId.value = null
    titleDraft.value = ''
    bodyDraft.value = ''
    status.value = '便签已删除'
    showToast('便签已删除')
    void notifyTaskChanged(deletedTaskId)
  } catch (cause) {
    errorMessage.value = messageFromCause(cause, '删除失败')
    showToast(errorMessage.value, 'error')
  } finally {
    deletingTask.value = false
  }
}

async function saveStartup(): Promise<void> {
  if (savingStartup.value) return
  savingStartup.value = true
  try {
    if (autoStart.value) await enableAutostart()
    else await disableAutostart()
    await desktopApi.setStartup({ autoStart: autoStart.value, policy: startupPolicy.value, selectedTaskIds: startupSelectedTaskIds.value })
    status.value = '启动设置已保存'
    showToast('启动设置已保存')
  } catch (cause) {
    errorMessage.value = messageFromCause(cause, '启动设置保存失败')
    showToast(errorMessage.value, 'error')
  } finally {
    savingStartup.value = false
  }
}

async function setNoteMode(mode: 'desktop' | 'topmost'): Promise<void> {
  if (!selected.value || noteModeAction.value) return
  noteModeAction.value = mode
  try {
    await desktopApi.openNote(selected.value.taskId)
    await desktopApi.setNoteMode(selected.value.taskId, mode)
    status.value = mode === 'desktop' ? '已固定到桌面' : '已固定到顶层'
    showToast(mode === 'desktop' ? '已固定到桌面' : '已固定到顶层')
  } catch (cause) {
    errorMessage.value = messageFromCause(cause, '固定便签失败')
    showToast(errorMessage.value, 'error')
  } finally {
    noteModeAction.value = null
  }
}

async function closeCurrentWindow(): Promise<void> {
  await currentWindow.close()
}

// 打开移动端面板时同步一次状态，供开关显示当前是否已开启
async function openMobilePanel(): Promise<void> {
  mobilePanelOpen.value = !mobilePanelOpen.value
  if (!mobilePanelOpen.value) return
  try {
    mobileAccess.value = await desktopApi.mobileAccessStatus()
    if (mobileAccess.value.url) {
      await renderMobileQr(mobileAccess.value.url)
    } else if (mobileAccess.value.running) {
      // 隧道已在运行但尚未捕获地址，继续轮询等待
      startMobilePolling()
    }
  } catch (cause) {
    mobileError.value = messageFromCause(cause, '读取移动端状态失败')
  }
}

// 生成二维码 data URL。二维码只包含公网 HTTPS 地址，不含任何凭据。
async function renderMobileQr(url: string): Promise<void> {
  try {
    mobileQrDataUrl.value = await QRCode.toDataURL(url, {
      width: 216,
      margin: 1,
      color: { dark: '#0d1b2a', light: '#ffffff' }
    })
    mobileQrFailed.value = false
  } catch {
    mobileQrDataUrl.value = ''
    mobileQrFailed.value = true
  }
}

// 轮询后端状态直到捕获到公网地址（cloudflared 启动需数秒）
function startMobilePolling(): void {
  stopMobilePolling()
  // 超时保护：隧道异常时不能永久停在等待态，90 秒后明确报错
  let attempts = 0
  const maxAttempts = 90
  mobilePollTimer = setInterval(async () => {
    attempts += 1
    try {
      const state = await desktopApi.mobileAccessStatus()
      mobileAccess.value = state
      if (state.url) {
        stopMobilePolling()
        if (!mobileQrDataUrl.value) await renderMobileQr(state.url)
        // 地址到手才结束等待态
        mobileStarting.value = false
        return
      }
      if (!state.running) {
        // 后端已无运行中的子进程，说明启动失败
        stopMobilePolling()
        mobileStarting.value = false
        mobileError.value = '隧道进程已退出，请重试'
        return
      }
      if (attempts >= maxAttempts) {
        stopMobilePolling()
        mobileStarting.value = false
        mobileError.value = '隧道建立超时，请关闭后重试或检查网络'
      }
    } catch {
      // 轮询期间短暂失败不打断，等待下次重试
    }
  }, 1000)
}

function stopMobilePolling(): void {
  if (mobilePollTimer) {
    clearInterval(mobilePollTimer)
    mobilePollTimer = undefined
  }
}

// 开启移动端访问：拉起隧道并等待公网地址
async function startMobileAccess(): Promise<void> {
  if (mobileConnecting.value || mobileAccess.value.url) return
  mobileStarting.value = true
  mobileError.value = ''
  try {
    // 后端只负责拉起进程并立即返回，地址要等轮询拿到
    mobileAccess.value = await desktopApi.startMobileAccess()
    startMobilePolling()
  } catch (cause) {
    mobileError.value = messageFromCause(cause, '开启移动端访问失败')
    mobileStarting.value = false
  }
}

// 关闭移动端访问：终止隧道并清空二维码
async function stopMobileAccess(): Promise<void> {
  stopMobilePolling()
  mobileStarting.value = false
  try {
    await desktopApi.stopMobileAccess()
    mobileAccess.value = { running: false, url: null }
    mobileQrDataUrl.value = ''
    mobileQrFailed.value = false
    mobileError.value = ''
  } catch (cause) {
    mobileError.value = messageFromCause(cause, '关闭移动端访问失败')
  }
}

// 复制公网地址到剪贴板，供无法扫码时手动输入
async function copyMobileUrl(): Promise<void> {
  if (!mobileAccess.value.url) return
  try {
    await navigator.clipboard.writeText(mobileAccess.value.url)
    showToast('访问地址已复制')
  } catch {
    mobileError.value = '复制失败，请手动选择地址'
  }
}

async function syncRepository(): Promise<void> {
  if (syncing.value) return
  if (!repoOwner.value.trim() || !repoName.value.trim() || !repoBranch.value.trim() || !repoToken.value.trim()) {
    syncError.value = false
    errorMessage.value = '请先在设置中填写 Gitee 仓库和本次同步 Token'
    settingsOpen.value = true
    return
  }
  syncing.value = true
  syncError.value = false
  try {
    const report = await syncDesktopRepository(tasks.value, { owner: repoOwner.value.trim(), repo: repoName.value.trim(), branch: repoBranch.value.trim() }, repoToken.value.trim())
    tasks.value = report.tasks
    if (selectedId.value) {
      const current = tasks.value.find(task => task.taskId === selectedId.value)
      if (current) selectTask(current)
    }
    status.value = `${report.message}，上传 ${report.uploaded}，下载 ${report.downloaded}，冲突 ${report.conflicts}`
    syncCompleted.value = true
    errorMessage.value = ''
    showToast('便签已同步')
  } catch (cause) {
    syncError.value = true
    errorMessage.value = messageFromCause(cause, '同步失败')
    showToast(errorMessage.value, 'error')
  } finally {
    syncing.value = false
  }
}

/**
 * 检查更新。
 * 手动触发（设置面板）时展示完整的检查状态与 toast；
 * 静默触发（启动后自动检查）时只在发现新版本且未被用户跳过时弹出更新窗，
 * 检查失败静默跳过，避免启动阶段被打断。
 */
async function checkUpdate(options: { silent?: boolean } = {}): Promise<void> {
  const silent = options.silent === true
  if (checkingUpdate.value || installingUpdate.value) return
  checkingUpdate.value = true
  if (!silent) {
    updateCheckState.value = 'checking'
    updateCheckMessage.value = '正在读取更新清单…'
  }
  try {
    const result = await checkForDesktopUpdate()
    if (!result.available) {
      if (silent) return
      status.value = '当前已经是最新版本'
      updateCheckState.value = 'latest'
      updateCheckMessage.value = '当前已经是最新版本'
      showToast('当前已经是最新版本', 'info')
      return
    }
    const version = result.version ?? '未知版本'
    if (silent) {
      // 用户点过「跳过此版本」的版本号不再自动弹出，手动检查不受影响
      if (localStorage.getItem(SKIPPED_VERSION_KEY) === version) return
      updatePrompt.value = { version, notes: result.notes }
      return
    }
    updatePrompt.value = { version, notes: result.notes }
    updateCheckState.value = 'available'
    updateCheckMessage.value = `发现新版本 ${version}`
    showToast(`发现新版本 ${version}`, 'info')
  } catch (cause) {
    if (silent) return
    const message = messageFromCause(cause, '更新检查失败')
    errorMessage.value = message
    updateCheckState.value = 'error'
    updateCheckMessage.value = message
    showToast(message, 'error')
  } finally {
    checkingUpdate.value = false
  }
}

/** 下载并安装用户确认的版本，实时反馈下载进度。 */
async function installAvailableUpdate(): Promise<void> {
  if (!updatePrompt.value || installingUpdate.value) return
  installingUpdate.value = true
  updateProgress.value = 0
  updateCheckMessage.value = '正在下载更新…'
  try {
    await installDesktopUpdate((progress: UpdateInstallProgress) => {
      if (progress.phase === 'install') {
        updateProgress.value = 100
        updateCheckMessage.value = '正在安装更新…'
        return
      }
      updateProgress.value = progress.contentLength ? Math.min(100, Math.round(progress.downloadedBytes / progress.contentLength * 100)) : 0
      updateCheckMessage.value = progress.contentLength ? `正在下载更新 ${updateProgress.value}%` : '正在下载更新…'
    })
    showToast('更新已安装，应用即将重启', 'success')
    updatePrompt.value = null
  } catch (cause) {
    const message = messageFromCause(cause, '更新安装失败')
    errorMessage.value = message
    updateCheckMessage.value = message
    showToast(message, 'error')
  } finally {
    installingUpdate.value = false
  }
}

function closeUpdatePrompt(): void {
  if (!installingUpdate.value) updatePrompt.value = null
}

/** 「跳过此版本」：记录版本号并关闭弹窗，启动自动检查不再提示该版本。 */
function skipUpdateVersion(): void {
  if (installingUpdate.value || !updatePrompt.value) return
  const version = updatePrompt.value.version
  localStorage.setItem(SKIPPED_VERSION_KEY, version)
  updatePrompt.value = null
  showToast(`已跳过 v${version}，可在设置中手动检查更新`, 'info')
}

/** 「稍后提醒」：仅关闭弹窗，下次启动仍会提示。 */
function remindLater(): void {
  closeUpdatePrompt()
}

/** 在系统浏览器打开更新日志中的链接，协议白名单由后端命令二次校验。 */
async function openReleaseLink(event: MouseEvent): Promise<void> {
  const anchor = (event.target as HTMLElement).closest('a')
  if (!anchor) return
  event.preventDefault()
  const url = anchor.getAttribute('href') ?? ''
  try {
    await invoke('open_external_link', { url })
  } catch (cause) {
    showToast(messageFromCause(cause, '无法打开链接'), 'error')
  }
}

function setupSystemTheme(): void {
  themeMediaQuery = window.matchMedia('(prefers-color-scheme: dark)')
  const applyTheme = (matches: boolean): void => {
    systemTheme.value = matches ? 'dark' : 'light'
    document.documentElement.dataset.theme = systemTheme.value
  }
  applyTheme(themeMediaQuery.matches)
  themeChangeHandler = event => applyTheme(event.matches)
  themeMediaQuery.addEventListener('change', themeChangeHandler)
}

/** 将界面字号偏好应用到根节点，并保存到当前设备。 */
function applyFontScale(value: FontScale): void {
  document.documentElement.dataset.fontScale = value
  localStorage.setItem(FONT_SCALE_STORAGE_KEY, value)
}

/** 将强调色偏好应用到根节点（data-accent 切换 5 套 CSS 变量组），并保存到当前设备。 */
function applyAccent(value: AccentKey): void {
  if (!ACCENT_KEYS.includes(value)) return
  document.documentElement.dataset.accent = value
  localStorage.setItem(ACCENT_STORAGE_KEY, value)
  accentKey.value = value
}

function openSearch(): void {
  searchOpen.value = true
  nextTick(() => searchGlobalInput.value?.focus())
}

function closeSearch(): void {
  searchOpen.value = false
  searchQuery.value = ''
}

function handleGlobalKeydown(event: KeyboardEvent): void {
  const modifier = event.ctrlKey || event.metaKey
  if (modifier && event.key.toLowerCase() === 'k') { event.preventDefault(); openSearch(); return }
  if (modifier && event.key.toLowerCase() === 'n' && !isNoteWindow.value) { event.preventDefault(); void createNewTask(); return }
  if (modifier && event.key.toLowerCase() === 's') { event.preventDefault(); void saveCurrent('manual'); return }
  if (event.key === 'Escape') { closeSearch(); settingsOpen.value = false }
}

watch([titleDraft, bodyDraft], () => {
  if (suppressAutosave || !selected.value) return
  conflictDraft.value = null
  saveState.value = 'dirty'
  status.value = '有未保存修改'
  if (saveTimer) clearTimeout(saveTimer)
  saveTimer = setTimeout(() => void saveCurrent('auto'), 800)
}, { flush: 'sync' })

// 保存状态进入 saving 时立刻显示 spinner；离开 saving 后延迟收起，保证 loading 最短可见时长
watch(saveState, state => {
  if (state === 'saving') {
    if (savingSpinTimer) clearTimeout(savingSpinTimer)
    savingSpin.value = true
    return
  }
  if (!savingSpin.value) return
  if (savingSpinTimer) clearTimeout(savingSpinTimer)
  savingSpinTimer = setTimeout(() => { savingSpin.value = false }, MIN_SAVING_VISIBLE_MS)
})

watch(fontScale, value => applyFontScale(value))

onMounted(() => {
  setupSystemTheme()
  const storedFontScale = localStorage.getItem(FONT_SCALE_STORAGE_KEY)
  if (storedFontScale === 'small' || storedFontScale === 'medium' || storedFontScale === 'large') fontScale.value = storedFontScale
  const storedSyncSectionOpen = localStorage.getItem(SYNC_SECTION_STORAGE_KEY)
  if (storedSyncSectionOpen === 'true' || storedSyncSectionOpen === 'false') syncSectionOpen.value = storedSyncSectionOpen === 'true'
  const storedAccent = localStorage.getItem(ACCENT_STORAGE_KEY) as AccentKey | null
  applyAccent(storedAccent && ACCENT_KEYS.includes(storedAccent) ? storedAccent : 'chart')
  applyFontScale(fontScale.value)
  document.addEventListener('keydown', handleGlobalKeydown)
  // 订阅其它窗口的便签变更广播，失败静默（预览环境没有 Tauri event 通道）
  listen<{ taskId: string }>(TASK_CHANGED_EVENT, event => { void handleRemoteTaskChange(event.payload.taskId) })
    .then(unlisten => { unlistenTaskChanged = unlisten })
    .catch(() => {})
  void loadInitialData()
  // 版本号以运行时为准；预览环境没有 Tauri 时静默失败，界面回退为空
  getVersion().then(value => { appVersion.value = value }).catch(() => {})
  // 主窗口启动 4 秒后静默检查更新，避免抢占启动阶段的编辑操作；失败不打扰
  if (!isNoteWindow.value) {
    window.setTimeout(() => { void checkUpdate({ silent: true }) }, 4000)
  }
})

onBeforeUnmount(() => {
  if (saveTimer) clearTimeout(saveTimer)
  if (savingSpinTimer) clearTimeout(savingSpinTimer)
  if (toastTimer) clearTimeout(toastTimer)
  stopMobilePolling()
  document.removeEventListener('keydown', handleGlobalKeydown)
  if (unlistenTaskChanged) unlistenTaskChanged()
  if (themeMediaQuery && themeChangeHandler) themeMediaQuery.removeEventListener('change', themeChangeHandler)
})
</script>

<template>
  <main v-if="isNoteWindow" class="note-window-shell">
    <section class="note-window-editor">
      <!-- 便签窗口没有主窗口的错误横幅，加载失败时必须在此显式提示，否则表现为窗口空白 -->
      <p v-if="errorMessage" class="note-window-error" role="alert">{{ errorMessage }}</p>
      <input v-model="titleDraft" class="note-window-title" maxlength="200" aria-label="便签标题" />
      <textarea v-model="bodyDraft" class="note-window-body" maxlength="65536" aria-label="Markdown 正文" placeholder="Markdown 正文" @keydown="handleBodyKeydown" />
      <div class="counter">{{ bodyDraft.length }}/65536</div>
      <div class="note-window-footer"><span>{{ saveStateLabel }}</span><button class="icon-action primary-button" title="保存" aria-label="保存" :aria-busy="savingSpin" :disabled="saveState === 'saving'" @click="saveCurrent('manual')"><IconGlyph :name="savingSpin ? 'spinner' : 'save'" :spin="savingSpin" /></button><button class="icon-action secondary-button" title="关闭" aria-label="关闭" @click="closeCurrentWindow"><IconGlyph name="close" /></button></div>
      <div v-if="conflictDraft" class="conflict-card"><strong>发现并发修改</strong><p>自动合并失败，请选择要保留的内容。</p><button class="icon-action primary-button" title="保留本地" aria-label="保留本地" @click="keepLocalConflict">↺</button><button class="icon-action secondary-button" title="采用远端" aria-label="采用远端" @click="useRemoteConflict">⇢</button></div>
    </section>
  </main>

  <main v-else class="desktop-shell">
    <header class="app-bar">
      <div class="brand-lockup"><svg class="energy-logo" viewBox="0 0 48 48" aria-hidden="true"><defs><linearGradient id="brandCore" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#4ed8d2"/><stop offset="1" stop-color="#7967ff"/></linearGradient></defs><circle cx="24" cy="24" r="21" fill="#0d1b2a"/><path d="M9 25c5-12 25-18 31-4M12 33c7-8 18-11 27-5M17 11c7 5 13 16 13 27" fill="none" stroke="#4ed8d2" stroke-width="1.3" opacity=".65"/><circle cx="24" cy="24" r="8" fill="url(#brandCore)"/><circle cx="21" cy="21" r="2.2" fill="#fff" opacity=".9"/></svg><div><p class="eyebrow">DESK NOTE</p><h1>工作便签</h1></div></div>
      <div class="day-chip"><span>今天</span><strong>{{ today }}</strong></div>
      <div class="header-actions"><span class="sync-state" :class="{ error: Boolean(errorMessage) }"><i></i>{{ errorMessage ? '需要处理' : status }}</span><button class="icon-action primary-button" title="新建便签" aria-label="新建便签" :disabled="creatingTask" @click="createNewTask"><IconGlyph :name="creatingTask ? 'spinner' : 'plus'" :spin="creatingTask" /></button></div>
    </header>

    <p v-if="errorMessage" class="error-banner">{{ errorMessage }}</p>

    <section class="workspace">
      <aside class="task-sidebar">
        <div class="sidebar-heading"><div><p class="eyebrow">TODAY / TASKS</p><h2>任务清单</h2></div><strong>{{ tasks.length }}</strong></div>
        <label class="search-box"><span aria-hidden="true">⌕</span><input ref="searchSidebarInput" v-model="searchQuery" maxlength="200" placeholder="搜索便签" @keydown.enter="openSearch" /><kbd>Ctrl K</kbd></label>
        <button class="quick-create icon-action" title="新建便签" aria-label="新建便签" :disabled="creatingTask" @click="createNewTask"><IconGlyph :name="creatingTask ? 'spinner' : 'plus'" :spin="creatingTask" /></button>
        <div class="task-groups">
          <section v-for="group in filteredTaskGroups" :key="group.title" class="task-group"><div class="group-heading"><span>{{ group.title }}</span><strong>{{ group.tasks.length }}</strong></div><button v-for="task in group.tasks" :key="task.taskId" class="task-row" :class="{ active: task.taskId === selectedId }" @click="selectTask(task)"><i></i><span><strong>{{ task.title }}</strong><small>{{ task.body.replace(/[#*`]/g, '').slice(0, 58) || '点击开始记录' }}</small></span></button></section>
          <p v-if="!filteredTaskGroups.length" class="empty-copy">没有匹配的便签</p>
        </div>
        <div class="sidebar-footer"><section class="status-card" aria-label="应用状态"><div class="status-card-head"><span class="status-card-title">设备状态</span><button class="status-card-settings" aria-label="打开设置" @click="settingsOpen = true"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 8.2a3.8 3.8 0 1 0 0 7.6 3.8 3.8 0 0 0 0-7.6Zm8 3.8-2.1-.7a6.2 6.2 0 0 0-.6-1.4l1-2-1.8-1.8-2 1a6.2 6.2 0 0 0-1.4-.6L12.4 4h-2.8l-.7 2.1a6.2 6.2 0 0 0-1.4.6l-2-1-1.8 1.8 1 2a6.2 6.2 0 0 0-.6 1.4L2 12v2.8l2.1.7c.1.5.4 1 .6 1.4l-1 2 1.8 1.8 2-1c.4.3.9.5 1.4.6l.7 2.1h2.8l.7-2.1c.5-.1 1-.4 1.4-.6l2 1 1.8-1.8-1-2c.3-.4.5-1 .6-1.4l2.1-.7V12Z" fill="none" stroke="currentColor" stroke-width="1.6"/></svg></button></div><div class="status-card-row status-card-row-action" role="button" tabindex="0" aria-label="移动端访问" @click="openMobilePanel" @keydown.enter="openMobilePanel"><span class="status-icon status-icon-accent">⌁</span><span class="status-copy"><strong>手机访问</strong><small>{{ mobileAccess.url ? '隧道已开启 · 点击扫码' : '点击开启移动端访问' }}</small></span><span class="status-mobile-chevron" :class="{ open: mobilePanelOpen }">›</span></div><div class="status-card-row"><span class="status-dot" :class="`status-dot-${gitSyncState.tone}`"></span><span class="status-copy"><strong>{{ gitSyncState.label }}</strong><small>{{ gitSyncState.detail }}</small></span><button class="status-sync-action" aria-label="立即同步" @click="syncRepository">↻</button></div><div class="status-card-location" :title="status"><span><i></i>{{ localStateLabel }}</span><small>{{ status }}</small></div></section></div>
      </aside>

      <article v-if="selected" class="note-editor-card"><div class="editor-heading"><span class="eyebrow">TASK NOTE</span><span class="save-state" :class="saveState">{{ saveStateLabel }}</span></div><div class="editor-meta"><span>{{ currentTaskStatus }}</span><small>{{ selected.taskId.slice(0, 8) }}</small></div><input v-model="titleDraft" class="title-input" maxlength="200" aria-label="便签标题" /><div class="markdown-editor-shell"><div class="pane-label">Markdown 编辑</div><div ref="editorRef" class="body-input markdown-editor" contenteditable="true" role="textbox" aria-multiline="true" data-placeholder="用 Markdown 记录今天的工作..." @input="handleEditorInput" @keydown="handleEditorKeydown" @paste="handleEditorPaste"></div><div class="counter">{{ bodyDraft.length }}/65536</div></div><div class="editor-actions"><button v-if="!selected.completedAt" class="icon-action complete-button" title="完成任务" aria-label="完成任务" :disabled="completingTask" @click="completeCurrent"><IconGlyph :name="completingTask ? 'spinner' : 'check'" :spin="completingTask" /></button><span class="action-spacer"></span><button class="icon-action secondary-button bolt-action" title="固定到桌面" aria-label="固定到桌面" :disabled="noteModeAction !== null" @click="setNoteMode('desktop')"><IconGlyph :name="noteModeAction === 'desktop' ? 'spinner' : 'bolt'" :size="20" :spin="noteModeAction === 'desktop'" /></button><button class="icon-action secondary-button bolt-action bolt-topmost" title="固定到顶层" aria-label="固定到顶层" :disabled="noteModeAction !== null" @click="setNoteMode('topmost')"><IconGlyph :name="noteModeAction === 'topmost' ? 'spinner' : 'bolt'" :size="20" :spin="noteModeAction === 'topmost'" /></button><button class="icon-action danger-button" title="删除便签" aria-label="删除便签" :disabled="deletingTask" @click="deleteCurrent"><IconGlyph :name="deletingTask ? 'spinner' : 'trash'" :spin="deletingTask" /></button></div><div v-if="conflictDraft" class="conflict-card"><strong>检测到并发修改</strong><p>两端同时编辑且内容无法自动合并，请手动选择。</p><button class="icon-action primary-button" title="保留本地" aria-label="保留本地" @click="keepLocalConflict">↺</button><button class="icon-action secondary-button" title="采用远端" aria-label="采用远端" @click="useRemoteConflict">⇢</button></div></article>
      <article v-else class="empty-editor"><svg class="empty-core" viewBox="0 0 48 48" aria-hidden="true"><circle cx="24" cy="24" r="21" fill="#0d1b2a"/><circle cx="24" cy="24" r="8" fill="#4ed8d2"/></svg><strong>选择一条便签开始工作</strong><p>本机保存优先，断网时也可以继续记录。</p></article>
    </section>

    <Transition name="drawer"><div v-if="settingsOpen" class="drawer-backdrop" @click.self="settingsOpen = false"><aside class="settings-drawer"><header><div><p class="eyebrow">DESK NOTE / SETTINGS</p><h2>设置</h2></div><button class="icon-button" title="关闭设置" aria-label="关闭设置" @click="settingsOpen = false">×</button></header><section class="settings-section"><h3>外观</h3><div class="setting-row"><span><strong>跟随系统主题</strong><small>当前为 {{ systemTheme === 'dark' ? '深色' : '浅色' }}模式</small></span><span class="setting-badge">已启用</span></div><label>界面字号<select v-model="fontScale"><option value="small">小号</option><option value="medium">标准</option><option value="large">大号</option></select></label><label>强调色</label><div class="accent-picker" role="radiogroup" aria-label="强调色"><button v-for="choice in ACCENT_CHOICES" :key="choice.key" type="button" class="accent-dot" :class="{ active: accentKey === choice.key }" :style="{ background: choice.dot }" role="radio" :aria-checked="accentKey === choice.key" :aria-label="choice.name" :title="choice.name" @click="applyAccent(choice.key)"></button></div></section><section class="settings-section collapsible-section" :class="{ collapsed: !syncSectionOpen }"><button class="section-toggle" type="button" :aria-expanded="syncSectionOpen" @click="toggleSyncSection"><span><strong>数据与同步</strong><small>{{ syncSectionSummary }}</small></span><span class="section-toggle-icon" aria-hidden="true">{{ syncSectionOpen ? '⌃' : '⌄' }}</span></button><div v-if="syncSectionOpen" class="section-content"><label>仓库所有者<input v-model="repoOwner" maxlength="100" placeholder="Gitee 用户名" /></label><label>仓库名称<input v-model="repoName" maxlength="100" placeholder="desk-note-data" /></label><label>分支<input v-model="repoBranch" maxlength="255" placeholder="main" /></label><label>本次同步 Token<input v-model="repoToken" type="password" autocomplete="off" placeholder="仅保存在内存中" /></label><button class="drawer-action" title="立即同步" aria-label="立即同步" :disabled="syncing" @click="syncRepository"><IconGlyph :name="syncing ? 'spinner' : 'sync'" :spin="syncing" /></button></div></section><section class="settings-section"><h3>启动行为</h3><label class="check-row"><input v-model="autoStart" type="checkbox" />登录 Windows 后启动</label><label>启动显示<select v-model="startupPolicy"><option value="all">全部便签</option><option value="latest">最新一个</option><option value="selected">指定便签</option></select></label><label v-if="startupPolicy === 'selected'">指定便签<select v-model="startupSelectedTaskId"><option value="">请选择便签</option><option v-for="task in tasks" :key="task.taskId" :value="task.taskId">{{ task.title }}</option></select></label><button class="drawer-action" title="保存启动设置" aria-label="保存启动设置" :disabled="savingStartup" @click="saveStartup"><IconGlyph :name="savingStartup ? 'spinner' : 'save'" :spin="savingStartup" /></button></section><section class="settings-section"><h3>应用更新</h3><p class="setting-note">当前版本 {{ appVersion || '—' }}，更新由 GitHub Releases 提供。</p><p class="update-feedback" :class="`update-feedback-${updateCheckState}`">{{ updateCheckMessage || '点击图标检查更新' }}</p><button class="drawer-action" title="检查更新" :aria-label="updateButtonLabel" :disabled="checkingUpdate || installingUpdate" @click="checkUpdate()"><IconGlyph :name="checkingUpdate ? 'spinner' : 'sync'" :spin="checkingUpdate" /></button></section></aside></div></Transition>

    <Transition name="modal"><div v-if="updatePrompt" class="update-backdrop" @click.self="closeUpdatePrompt"><section class="update-dialog" role="dialog" aria-modal="true" aria-labelledby="update-title"><header class="update-dialog-head"><div class="update-mark" aria-hidden="true"><svg class="energy-logo" viewBox="0 0 48 48"><defs><linearGradient id="updateCore" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#4ed8d2"/><stop offset="1" stop-color="#7967ff"/></linearGradient></defs><circle cx="24" cy="24" r="21" fill="#0d1b2a"/><circle cx="24" cy="24" r="8" fill="url(#updateCore)"/><circle cx="21" cy="21" r="2.2" fill="#fff" opacity=".9"/></svg></div><div class="update-title-block"><h2 id="update-title">发现新版本 Desk Note v{{ updatePrompt.version }}</h2><p class="update-version-line">当前版本 v{{ appVersion || '—' }} → 最新版本 v{{ updatePrompt.version }}</p></div><button class="icon-button" title="关闭" aria-label="关闭" :disabled="installingUpdate" @click="closeUpdatePrompt"><IconGlyph name="close" /></button></header><div class="update-notes-scroll" @click="openReleaseLink"><div class="update-notes-body" v-html="releaseNotesHtml"></div></div><div v-if="installingUpdate" class="update-progress"><div class="progress-track"><span :style="{ width: `${updateProgress}%` }"></span></div><small>{{ updateCheckMessage }}</small></div><footer class="update-dialog-actions"><button class="update-skip" :disabled="installingUpdate" @click="skipUpdateVersion">跳过此版本</button><span class="action-spacer"></span><button class="secondary-button update-later" :disabled="installingUpdate" @click="remindLater">稍后提醒</button><button class="primary-button update-install" :disabled="installingUpdate" @click="installAvailableUpdate"><IconGlyph :name="installingUpdate ? 'spinner' : 'download'" :spin="installingUpdate" />{{ installingUpdate ? '更新中…' : '立即更新' }}</button></footer></section></div></Transition>

    <Transition name="modal"><div v-if="mobilePanelOpen && !isNoteWindow" class="mobile-backdrop" @click.self="mobilePanelOpen = false"><section class="mobile-dialog" role="dialog" aria-modal="true" aria-labelledby="mobile-title"><header class="mobile-dialog-head"><div><p class="eyebrow">DESK NOTE / MOBILE</p><h2 id="mobile-title">移动端访问</h2></div><button class="icon-button" title="关闭" aria-label="关闭" @click="mobilePanelOpen = false"><IconGlyph name="close" /></button></header><p class="mobile-intro">开启后在本机建立临时 HTTPS 隧道，手机扫码即可查看和编辑便签。地址每次开启都会变化，关闭应用自动断开。</p><div v-if="mobileAccess.url" class="mobile-connected"><div class="qr-frame"><img v-if="mobileQrDataUrl && !mobileQrFailed" :src="mobileQrDataUrl" alt="移动端访问二维码" @error="mobileQrFailed = true" /><span v-else class="qr-placeholder">{{ mobileQrFailed ? '二维码生成失败，请复制地址手动输入' : '二维码生成中…' }}</span></div><div class="mobile-link"><span class="mobile-live-dot"></span><strong>隧道已连接</strong><code>{{ mobileAccess.url }}</code><button class="mobile-copy" @click="copyMobileUrl">复制地址</button></div><p class="mobile-hint">用手机相机扫码打开。首次进入后在「仓库设置」填写 Gitee 目标与手机专用 Token 并同步。</p><button class="mobile-stop" @click="stopMobileAccess">关闭访问</button></div><div v-else-if="mobileConnecting" class="mobile-waiting" role="status" aria-live="polite"><span class="mobile-waiting-spinner" aria-hidden="true"></span><strong>正在建立隧道</strong><small>首次开启需要 5–10 秒，请勿关闭窗口…</small></div><div v-else class="mobile-start"><button class="mobile-primary" @click="startMobileAccess">开启移动端访问</button></div><p v-if="mobileError" class="mobile-error">{{ mobileError }}</p></section></div></Transition>

    <Transition name="toast"><div v-if="toast" class="toast" :class="`toast-${toast.tone}`" role="status">{{ toast.message }}</div></Transition>

    <div v-if="searchOpen" class="search-overlay" @click.self="closeSearch"><section class="search-modal"><header class="search-modal-header"><input ref="searchGlobalInput" v-model="searchQuery" maxlength="200" placeholder="搜索标题或正文" /><button class="icon-button" aria-label="关闭搜索" @click="closeSearch">×</button></header><div class="search-results"><section v-for="group in filteredTaskGroups" :key="group.title" class="search-group"><h3>{{ group.title }}</h3><button v-for="task in group.tasks" :key="task.taskId" @click="selectTask(task); closeSearch()"><strong>{{ task.title }}</strong><span>{{ task.body.replace(/[#*`]/g, '').slice(0, 100) || '暂无正文' }}</span></button></section><p v-if="!filteredTaskGroups.length" class="empty-copy">没有匹配结果</p></div></section></div>
  </main>
</template>
