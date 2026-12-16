<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { getCurrentWindow } from '@tauri-apps/api/window'
import { createTask, formatLocalDay } from '@desk-note/core'
import type { DailyView, LiveTask, StartupPolicy } from '@desk-note/types'
import { mergeSnapshots } from '@desk-note/sync'
import { disable as disableAutostart, enable as enableAutostart } from '@tauri-apps/plugin-autostart'
import { desktopApi } from './api'
import { syncDesktopRepository } from './sync'
import { checkForDesktopUpdate, installDesktopUpdate } from './update'

const currentWindow = getCurrentWindow()
const currentWindowLabel = currentWindow.label
const noteTaskId = currentWindowLabel.startsWith('note-') ? currentWindowLabel.slice(5) : null
const isNoteWindow = computed(() => noteTaskId !== null)

type SaveState = 'saved' | 'dirty' | 'saving' | 'conflict' | 'error'
type FontScale = 'small' | 'medium' | 'large'

const FONT_SCALE_STORAGE_KEY = 'desk-note.font-scale'

const today = ref(formatLocalDay(new Date()))
const tasks = ref<LiveTask[]>([])
const selectedId = ref<string | null>(noteTaskId)
const titleDraft = ref('')
const bodyDraft = ref('')
const status = ref('正在读取本机记录')
const errorMessage = ref('')
const saveState = ref<SaveState>('saved')
const settingsOpen = ref(false)
const searchOpen = ref(false)
const searchQuery = ref('')
const searchSidebarInput = ref<HTMLInputElement | null>(null)
const searchGlobalInput = ref<HTMLInputElement | null>(null)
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
let saveTimer: ReturnType<typeof setTimeout> | undefined
let suppressAutosave = false
let themeMediaQuery: MediaQueryList | null = null
let themeChangeHandler: ((event: MediaQueryListEvent) => void) | null = null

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

/** 将异常转换为可展示的中文消息，避免吞掉底层失败原因。 */
function messageFromCause(cause: unknown, fallback: string): string {
  if (cause instanceof Error) return cause.message
  if (typeof cause === 'string') return cause
  return fallback
}

function replaceTask(task: LiveTask): void {
  tasks.value = tasks.value.map(item => item.taskId === task.taskId ? task : item)
}

function selectTask(task: LiveTask): void {
  suppressAutosave = true
  selectedId.value = task.taskId
  titleDraft.value = task.title
  bodyDraft.value = task.body
  conflictDraft.value = null
  saveState.value = 'saved'
  suppressAutosave = false
}

async function createNewTask(): Promise<void> {
  const task = createTask(new Date())
  tasks.value = [task, ...tasks.value]
  selectTask(task)
  await saveCurrent('manual')
}

async function loadInitialData(): Promise<void> {
  try {
    tasks.value = await desktopApi.listTasks()
    const startup = await desktopApi.getStartup()
    autoStart.value = startup.autoStart
    startupPolicy.value = startup.policy
    startupSelectedTaskIds.value = startup.selectedTaskIds
    if (!isNoteWindow.value && autoStart.value) await enableAutostart()
    else if (!isNoteWindow.value) await disableAutostart()
    const initialTask = selectedId.value
      ? tasks.value.find(task => task.taskId === selectedId.value)
      : startup.policy === 'selected'
        ? tasks.value.find(task => startup.selectedTaskIds.includes(task.taskId))
        : startup.policy === 'latest'
          ? [...tasks.value].sort((left, right) => right.createdAt - left.createdAt)[0]
          : tasks.value[0]
    if (initialTask) selectTask(initialTask)
    status.value = '已从本机读取，可离线使用'
  } catch (cause) {
    errorMessage.value = messageFromCause(cause, '读取本机数据失败')
    saveState.value = 'error'
  }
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
  try {
    const result = await desktopApi.saveTask(baseTask.taskId, localTitle, localBody, baseTask.updatedAt)
    if (result.snapshot.kind !== 'live') throw new Error('保存结果不是有效的活动便签')
    replaceTask(result.snapshot)
    saveState.value = 'saved'
    status.value = source === 'auto' ? '已自动保存到本机' : '已保存到本机'
    errorMessage.value = ''
  } catch (cause) {
    if (isStaleSaveError(cause)) {
      try {
        await handleStaleSave(baseTask, localTitle, localBody)
      } catch (mergeCause) {
        errorMessage.value = messageFromCause(mergeCause, '并发修改合并失败')
        saveState.value = 'error'
      }
      return
    }
    errorMessage.value = messageFromCause(cause, '保存失败')
    saveState.value = 'error'
    status.value = '保存失败'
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
  try {
    const result = await desktopApi.completeTask(selected.value.taskId, Date.now(), today.value, selected.value.updatedAt)
    if (result.snapshot.kind !== 'live') throw new Error('完成结果不是有效的活动便签')
    replaceTask(result.snapshot)
    selectTask(result.snapshot)
    status.value = '任务已完成'
  } catch (cause) {
    errorMessage.value = messageFromCause(cause, '完成任务失败')
  }
}

async function deleteCurrent(): Promise<void> {
  if (!selected.value || !window.confirm('确认删除这条便签吗？')) return
  try {
    await desktopApi.deleteTask(selected.value.taskId, selected.value.updatedAt)
    tasks.value = tasks.value.filter(task => task.taskId !== selected.value?.taskId)
    selectedId.value = null
    titleDraft.value = ''
    bodyDraft.value = ''
    status.value = '便签已删除'
  } catch (cause) {
    errorMessage.value = messageFromCause(cause, '删除失败')
  }
}

async function saveStartup(): Promise<void> {
  try {
    if (autoStart.value) await enableAutostart()
    else await disableAutostart()
    await desktopApi.setStartup({ autoStart: autoStart.value, policy: startupPolicy.value, selectedTaskIds: startupSelectedTaskIds.value })
    status.value = '启动设置已保存'
  } catch (cause) {
    errorMessage.value = messageFromCause(cause, '启动设置保存失败')
  }
}

async function setNoteMode(mode: 'desktop' | 'topmost'): Promise<void> {
  if (!selected.value) return
  await desktopApi.openNote(selected.value.taskId)
  await desktopApi.setNoteMode(selected.value.taskId, mode)
  status.value = mode === 'desktop' ? '已固定到桌面' : '已固定到顶层'
}

async function closeCurrentWindow(): Promise<void> {
  await currentWindow.close()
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
  } catch (cause) {
    syncError.value = true
    errorMessage.value = messageFromCause(cause, '同步失败')
  } finally {
    syncing.value = false
  }
}

async function checkUpdate(): Promise<void> {
  try {
    const result = await checkForDesktopUpdate()
    if (!result.available) {
      status.value = '当前已经是最新版本'
      return
    }
    if (window.confirm(`发现新版本 ${result.version}，现在安装吗？`)) await installDesktopUpdate()
  } catch (cause) {
    errorMessage.value = messageFromCause(cause, '更新检查失败')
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

watch(fontScale, value => applyFontScale(value))

onMounted(() => {
  setupSystemTheme()
  const storedFontScale = localStorage.getItem(FONT_SCALE_STORAGE_KEY)
  if (storedFontScale === 'small' || storedFontScale === 'medium' || storedFontScale === 'large') fontScale.value = storedFontScale
  applyFontScale(fontScale.value)
  document.addEventListener('keydown', handleGlobalKeydown)
  void loadInitialData()
})

onBeforeUnmount(() => {
  if (saveTimer) clearTimeout(saveTimer)
  document.removeEventListener('keydown', handleGlobalKeydown)
  if (themeMediaQuery && themeChangeHandler) themeMediaQuery.removeEventListener('change', themeChangeHandler)
})
</script>

<template>
  <main v-if="isNoteWindow" class="note-window-shell">
    <header class="note-window-bar">
      <div class="brand-lockup compact"><svg class="energy-logo" viewBox="0 0 48 48" aria-hidden="true"><defs><linearGradient id="noteCore" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#4ed8d2"/><stop offset="1" stop-color="#7967ff"/></linearGradient></defs><circle cx="24" cy="24" r="20" fill="#0d1b2a"/><path d="M12 25c5-9 19-12 25-2M13 31c7-7 16-8 23-3" fill="none" stroke="#4ed8d2" stroke-width="1.5" opacity=".7"/><circle cx="24" cy="24" r="7" fill="url(#noteCore)"/><circle cx="21" cy="21" r="2" fill="#fff" opacity=".8"/></svg><span>桌面便签</span></div>
      <button class="icon-button" aria-label="关闭便签窗口" @click="closeCurrentWindow">×</button>
    </header>
    <section class="note-window-editor">
      <input v-model="titleDraft" class="note-window-title" maxlength="200" aria-label="便签标题" />
      <div class="counter">{{ titleDraft.length }}/200</div>
      <textarea v-model="bodyDraft" class="note-window-body" maxlength="65536" aria-label="Markdown 正文" placeholder="Markdown 正文" />
      <div class="counter">{{ bodyDraft.length }}/65536</div>
      <div class="note-window-footer"><span>{{ saveStateLabel }}</span><button class="primary-button" @click="saveCurrent('manual')">保存</button><button class="secondary-button" @click="closeCurrentWindow">关闭</button></div>
      <div v-if="conflictDraft" class="conflict-card"><strong>发现并发修改</strong><p>自动合并失败，请选择要保留的内容。</p><button class="primary-button" @click="keepLocalConflict">保留本地</button><button class="secondary-button" @click="useRemoteConflict">采用远端</button></div>
    </section>
  </main>

  <main v-else class="desktop-shell">
    <header class="app-bar">
      <div class="brand-lockup"><svg class="energy-logo" viewBox="0 0 48 48" aria-hidden="true"><defs><linearGradient id="brandCore" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#4ed8d2"/><stop offset="1" stop-color="#7967ff"/></linearGradient></defs><circle cx="24" cy="24" r="21" fill="#0d1b2a"/><path d="M9 25c5-12 25-18 31-4M12 33c7-8 18-11 27-5M17 11c7 5 13 16 13 27" fill="none" stroke="#4ed8d2" stroke-width="1.3" opacity=".65"/><circle cx="24" cy="24" r="8" fill="url(#brandCore)"/><circle cx="21" cy="21" r="2.2" fill="#fff" opacity=".9"/></svg><div><p class="eyebrow">DESK NOTE</p><h1>工作便签</h1></div></div>
      <div class="day-chip"><span>今天</span><strong>{{ today }}</strong></div>
      <div class="header-actions"><span class="sync-state" :class="{ error: Boolean(errorMessage) }"><i></i>{{ errorMessage ? '需要处理' : status }}</span><button class="primary-button" @click="createNewTask">＋ 新建</button></div>
    </header>

    <p v-if="errorMessage" class="error-banner">{{ errorMessage }}</p>

    <section class="workspace">
      <aside class="task-sidebar">
        <div class="sidebar-heading"><div><p class="eyebrow">TODAY / TASKS</p><h2>任务清单</h2></div><strong>{{ tasks.length }}</strong></div>
        <label class="search-box"><span aria-hidden="true">⌕</span><input ref="searchSidebarInput" v-model="searchQuery" maxlength="200" placeholder="搜索便签" @keydown.enter="openSearch" /><kbd>Ctrl K</kbd></label>
        <button class="quick-create" @click="createNewTask">＋ 新建便签</button>
        <div class="task-groups">
          <section v-for="group in filteredTaskGroups" :key="group.title" class="task-group"><div class="group-heading"><span>{{ group.title }}</span><strong>{{ group.tasks.length }}</strong></div><button v-for="task in group.tasks" :key="task.taskId" class="task-row" :class="{ active: task.taskId === selectedId }" @click="selectTask(task)"><i></i><span><strong>{{ task.title }}</strong><small>{{ task.body.replace(/[#*`]/g, '').slice(0, 58) || '点击开始记录' }}</small></span></button></section>
          <p v-if="!filteredTaskGroups.length" class="empty-copy">没有匹配的便签</p>
        </div>
        <div class="sidebar-footer"><section class="status-card" aria-label="应用状态"><div class="status-card-head"><span class="status-card-title">设备状态</span><button class="status-card-settings" aria-label="打开设置" @click="settingsOpen = true"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 8.2a3.8 3.8 0 1 0 0 7.6 3.8 3.8 0 0 0 0-7.6Zm8 3.8-2.1-.7a6.2 6.2 0 0 0-.6-1.4l1-2-1.8-1.8-2 1a6.2 6.2 0 0 0-1.4-.6L12.4 4h-2.8l-.7 2.1a6.2 6.2 0 0 0-1.4.6l-2-1-1.8 1.8 1 2a6.2 6.2 0 0 0-.6 1.4L2 12v2.8l2.1.7c.1.5.4 1 .6 1.4l-1 2 1.8 1.8 2-1c.4.3.9.5 1.4.6l.7 2.1h2.8l.7-2.1c.5-.1 1-.4 1.4-.6l2 1 1.8-1.8-1-2c.3-.4.5-1 .6-1.4l2.1-.7V12Z" fill="none" stroke="currentColor" stroke-width="1.6"/></svg></button></div><div class="status-card-row"><span class="status-icon status-icon-accent">⌁</span><span class="status-copy"><strong>手机访问</strong><small>PWA 可独立离线使用</small></span></div><div class="status-card-row"><span class="status-dot" :class="`status-dot-${gitSyncState.tone}`"></span><span class="status-copy"><strong>{{ gitSyncState.label }}</strong><small>{{ gitSyncState.detail }}</small></span><button class="status-sync-action" aria-label="立即同步" @click="syncRepository">↻</button></div><div class="status-card-location" :title="status"><span><i></i>{{ localStateLabel }}</span><small>{{ status }}</small></div></section></div>
      </aside>

      <article v-if="selected" class="note-editor-card"><div class="editor-heading"><span class="eyebrow">TASK NOTE</span><span class="save-state" :class="saveState">{{ saveStateLabel }}</span></div><div class="editor-meta"><span>{{ currentTaskStatus }}</span><small>{{ selected.taskId.slice(0, 8) }}</small></div><input v-model="titleDraft" class="title-input" maxlength="200" aria-label="便签标题" /><div class="counter">{{ titleDraft.length }}/200</div><textarea v-model="bodyDraft" class="body-input" maxlength="65536" aria-label="Markdown 正文" placeholder="用 Markdown 记录今天的工作..." /><div class="counter">{{ bodyDraft.length }}/65536</div><div class="editor-actions"><button class="primary-button" @click="saveCurrent('manual')">保存</button><button v-if="!selected.completedAt" class="complete-button" @click="completeCurrent">完成任务</button><span class="action-spacer"></span><button class="secondary-button" @click="setNoteMode('desktop')">固定到桌面</button><button class="secondary-button" @click="setNoteMode('topmost')">固定到顶层</button><button class="danger-button" @click="deleteCurrent">删除</button></div><div v-if="conflictDraft" class="conflict-card"><strong>检测到并发修改</strong><p>两端同时编辑且内容无法自动合并，请手动选择。</p><button class="primary-button" @click="keepLocalConflict">保留本地</button><button class="secondary-button" @click="useRemoteConflict">采用远端</button></div></article>
      <article v-else class="empty-editor"><svg class="empty-core" viewBox="0 0 48 48" aria-hidden="true"><circle cx="24" cy="24" r="21" fill="#0d1b2a"/><circle cx="24" cy="24" r="8" fill="#4ed8d2"/></svg><strong>选择一条便签开始工作</strong><p>本机保存优先，断网时也可以继续记录。</p></article>
    </section>

    <Transition name="drawer"><div v-if="settingsOpen" class="drawer-backdrop" @click.self="settingsOpen = false"><aside class="settings-drawer"><header><div><p class="eyebrow">DESK NOTE / SETTINGS</p><h2>设置</h2></div><button class="icon-button" aria-label="关闭设置" @click="settingsOpen = false">×</button></header><section class="settings-section"><h3>外观</h3><div class="setting-row"><span><strong>跟随系统主题</strong><small>当前为 {{ systemTheme === 'dark' ? '深色' : '浅色' }}模式</small></span><span class="setting-badge">已启用</span></div><label>界面字号<select v-model="fontScale"><option value="small">小号</option><option value="medium">标准</option><option value="large">大号</option></select></label></section><section class="settings-section"><h3>数据与同步</h3><label>仓库所有者<input v-model="repoOwner" maxlength="100" placeholder="Gitee 用户名" /></label><label>仓库名称<input v-model="repoName" maxlength="100" placeholder="desk-note-data" /></label><label>分支<input v-model="repoBranch" maxlength="255" placeholder="main" /></label><label>本次同步 Token<input v-model="repoToken" type="password" autocomplete="off" placeholder="仅保存在内存中" /></label><button class="drawer-button" @click="syncRepository">{{ syncing ? '同步中…' : '立即同步' }}</button></section><section class="settings-section"><h3>启动行为</h3><label class="check-row"><input v-model="autoStart" type="checkbox" />登录 Windows 后启动</label><label>启动显示<select v-model="startupPolicy"><option value="all">全部便签</option><option value="latest">最新一个</option><option value="selected">指定便签</option></select></label><label v-if="startupPolicy === 'selected'">指定便签<select v-model="startupSelectedTaskId"><option value="">请选择便签</option><option v-for="task in tasks" :key="task.taskId" :value="task.taskId">{{ task.title }}</option></select></label><button class="drawer-button" @click="saveStartup">保存启动设置</button></section><section class="settings-section"><h3>应用更新</h3><p class="setting-note">当前版本 0.2.1，更新由 GitHub Releases 提供。</p><button class="drawer-button" @click="checkUpdate">检查更新</button></section></aside></div></Transition>

    <div v-if="searchOpen" class="search-overlay" @click.self="closeSearch"><section class="search-modal"><header class="search-modal-header"><input ref="searchGlobalInput" v-model="searchQuery" maxlength="200" placeholder="搜索标题或正文" /><button class="icon-button" aria-label="关闭搜索" @click="closeSearch">×</button></header><div class="search-results"><section v-for="group in filteredTaskGroups" :key="group.title" class="search-group"><h3>{{ group.title }}</h3><button v-for="task in group.tasks" :key="task.taskId" @click="selectTask(task); closeSearch()"><strong>{{ task.title }}</strong><span>{{ task.body.replace(/[#*`]/g, '').slice(0, 100) || '暂无正文' }}</span></button></section><p v-if="!filteredTaskGroups.length" class="empty-copy">没有匹配结果</p></div></section></div>
  </main>
</template>
