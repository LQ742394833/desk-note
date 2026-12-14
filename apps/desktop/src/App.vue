<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { createId, formatLocalDay } from '@desk-note/core'
import type { DailyView, LiveTask, ProgressEntry, StartupPolicy } from '@desk-note/types'
import { disable as disableAutostart, enable as enableAutostart } from '@tauri-apps/plugin-autostart'
import { desktopApi } from './api'
import { syncDesktopRepository } from './sync'
import { checkForDesktopUpdate, installDesktopUpdate } from './update'

const today = ref(formatLocalDay(new Date()))
const tasks = ref<LiveTask[]>([])
const selectedId = ref<string | null>(null)
const titleDraft = ref('')
const bodyDraft = ref('')
const progressDraft = ref('')
const status = ref('正在连接本地数据库')
const error = ref('')
const startupPolicy = ref<StartupPolicy>('latest')
const autoStart = ref(true)
const settingsOpen = ref(false)
const repoOwner = ref('')
const repoName = ref('')
const repoBranch = ref('main')
const repoToken = ref('')

const selected = computed(() => tasks.value.find(task => task.taskId === selectedId.value) ?? null)
const daily = computed<DailyView>(() => ({
  day: today.value,
  carried: tasks.value.filter(task => task.createdDay < today.value && !task.completedDay),
  new: tasks.value.filter(task => task.createdDay === today.value && task.completedDay !== today.value),
  done: tasks.value.filter(task => task.completedDay === today.value)
}))

async function createNewTask(): Promise<void> {
  const taskId = createId()
  try {
    await desktopApi.saveTask(taskId, today.value, '', 0)
    await refresh()
    const created = tasks.value.find(task => task.taskId === taskId)
    if (created) selectTask(created)
    status.value = '新便签已保存到 SQLite'
  } catch (cause) { error.value = cause instanceof Error ? cause.message : '新建失败' }
}

onMounted(async () => {
  try {
    tasks.value = await desktopApi.listTasks()
    const settings = await desktopApi.getStartup()
    startupPolicy.value = settings.policy
    autoStart.value = settings.autoStart
    if (settings.autoStart) await enableAutostart()
    else await disableAutostart()
    const startupTask = settings.policy === 'selected'
      ? tasks.value.find(task => settings.selectedTaskIds.includes(task.taskId))
      : settings.policy === 'latest'
        ? [...tasks.value].sort((left, right) => right.createdAt - left.createdAt)[0]
        : tasks.value[0]
    if (startupTask) selectTask(startupTask)
    status.value = '本机数据库已就绪'
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : '无法打开本地数据库'
    status.value = '启动失败'
  }
})

function selectTask(task: LiveTask): void {
  selectedId.value = task.taskId
  titleDraft.value = task.title
  bodyDraft.value = task.body
  progressDraft.value = ''
}

async function refresh(): Promise<void> {
  tasks.value = await desktopApi.listTasks()
  if (selectedId.value) {
    const current = tasks.value.find(task => task.taskId === selectedId.value)
    if (current) selectTask(current)
  }
}

async function saveCurrent(): Promise<void> {
  if (!selected.value) return
  try {
    await desktopApi.saveTask(selected.value.taskId, titleDraft.value, bodyDraft.value, selected.value.updatedAt)
    await refresh()
    status.value = '已保存到 SQLite'
  } catch (cause) { error.value = cause instanceof Error ? cause.message : '保存失败' }
}

async function addProgress(): Promise<void> {
  if (!selected.value || !progressDraft.value.trim()) return
  const entry: ProgressEntry = { entryId: createId(), recordedAt: Date.now(), workDay: today.value, text: progressDraft.value }
  try {
    await desktopApi.appendProgress(selected.value.taskId, entry, selected.value.updatedAt)
    progressDraft.value = ''
    await refresh()
    status.value = '进度已追加到 SQLite'
  } catch (cause) { error.value = cause instanceof Error ? cause.message : '追加失败' }
}

async function completeCurrent(): Promise<void> {
  if (!selected.value || selected.value.completedAt) return
  try {
    await desktopApi.completeTask(selected.value.taskId, Date.now(), today.value, selected.value.updatedAt)
    await refresh()
    status.value = '任务已完成'
  } catch (cause) { error.value = cause instanceof Error ? cause.message : '完成失败' }
}

async function deleteCurrent(): Promise<void> {
  if (!selected.value || !window.confirm('确认删除这条便签吗？')) return
  try {
    await desktopApi.deleteTask(selected.value.taskId, selected.value.updatedAt)
    selectedId.value = null
    await refresh()
    status.value = '便签已删除并保留删除记录'
  } catch (cause) { error.value = cause instanceof Error ? cause.message : '删除失败' }
}

async function saveStartup(): Promise<void> {
  try {
    await desktopApi.setStartup({ autoStart: autoStart.value, policy: startupPolicy.value, selectedTaskIds: selectedId.value ? [selectedId.value] : [] })
    if (autoStart.value) await enableAutostart()
    else await disableAutostart()
    status.value = '开机显示设置已保存'
  } catch (cause) { error.value = cause instanceof Error ? cause.message : '开机设置失败' }
}

async function setNoteMode(mode: 'desktop' | 'topmost'): Promise<void> {
  if (!selected.value) return
  try {
    await desktopApi.openNote(selected.value.taskId)
    await desktopApi.setNoteMode(selected.value.taskId, mode)
    status.value = mode === 'topmost' ? '便签已固定到顶层' : '便签已设置为桌面模式，待实机验证嵌入行为'
  } catch (cause) { error.value = cause instanceof Error ? cause.message : '固定模式设置失败' }
}

async function syncRepository(): Promise<void> {
  try {
    if (!repoOwner.value.trim() || !repoName.value.trim() || !repoBranch.value.trim() || !repoToken.value.trim()) throw new Error('请先填写 Gitee 仓库和本次同步 Token')
    const report = await syncDesktopRepository(tasks.value, { owner: repoOwner.value.trim(), repo: repoName.value.trim(), branch: repoBranch.value.trim() }, repoToken.value.trim())
    tasks.value = report.tasks
    repoToken.value = ''
    status.value = `${report.message}，上传 ${report.uploaded}，下载 ${report.downloaded}，冲突 ${report.conflicts}`
  } catch (cause) { error.value = cause instanceof Error ? cause.message : '同步失败' }
}

async function checkUpdate(): Promise<void> {
  try {
    const result = await checkForDesktopUpdate()
    if (!result.available) {
      status.value = '当前已经是最新版本'
      return
    }
    const notes = result.notes ? `\n\n更新说明：${result.notes}` : ''
    if (!window.confirm(`发现新版本 ${result.version}，现在下载并安装吗？${notes}`)) {
      status.value = `发现新版本 ${result.version}，已稍后安装`
      return
    }
    status.value = `正在下载 ${result.version}`
    await installDesktopUpdate()
  } catch (cause) { error.value = cause instanceof Error ? cause.message : '更新检查失败' }
}
</script>

<template>
  <main class="desktop-shell">
    <header class="desktop-header">
      <div><p class="eyebrow">DESK NOTE / WINDOWS</p><h1>今日工作台</h1><p class="subtitle">{{ today }} · 本机保存优先</p></div>
      <div class="header-actions"><span class="connection-dot" :class="{ failed: error }"></span><span>{{ status }}</span><button class="small-button" @click="checkUpdate">检查更新</button><button class="small-button" @click="settingsOpen = !settingsOpen">仓库设置</button><button class="small-button" @click="syncRepository">立即同步</button><button class="small-button" @click="createNewTask">新建便签</button></div>
    </header>
    <p v-if="error" class="error-banner">{{ error }}</p>
    <section v-if="settingsOpen" class="repository-panel"><div><p class="eyebrow">REPOSITORY / GITEE</p><h2>同步配置</h2><p class="security-note">Token 仅在当前运行期间使用，不写入本地文件。后续 Windows DPAPI 接入后再支持安全持久化。</p></div><div class="repository-fields"><label>所有者<input v-model="repoOwner" maxlength="100" /></label><label>仓库<input v-model="repoName" maxlength="100" /></label><label>分支<input v-model="repoBranch" maxlength="255" /></label><label>本次 Token<input v-model="repoToken" type="password" autocomplete="off" /></label></div></section>
    <section class="workspace">
      <aside class="sidebar">
        <div class="sidebar-heading"><h2>工作任务</h2><span>{{ tasks.length }}</span></div>
        <div v-for="group in [{ title: '此前未完成', values: daily.carried }, { title: '今日新增', values: daily.new }, { title: '今日完成', values: daily.done }]" :key="group.title" class="task-group">
          <div class="group-title"><span>{{ group.title }}</span><small>{{ group.values.length }}</small></div>
          <button v-for="task in group.values" :key="task.taskId" class="task-item" :class="{ active: selectedId === task.taskId }" @click="selectTask(task)" @dblclick="desktopApi.openNote(task.taskId)"><span class="task-mark"></span><span><strong>{{ task.title }}</strong><small>{{ task.body.replace(/[#*`]/g, '').slice(0, 62) || '暂无正文' }}</small></span></button>
        </div>
        <div class="startup-settings">
          <h2>开机显示</h2>
          <label><input v-model="autoStart" type="checkbox" /> 登录 Windows 后启动</label>
          <select v-model="startupPolicy"><option value="all">全部便签</option><option value="latest">最新一个</option><option value="selected">指定便签</option></select>
          <button class="small-button" @click="saveStartup">保存设置</button>
        </div>
      </aside>
      <section v-if="selected" class="note-editor">
        <div class="editor-top"><span class="section-kicker">TASK NOTE</span><span class="task-key">{{ selected.taskId }}</span></div>
        <input v-model="titleDraft" maxlength="200" class="title-input" />
        <span class="length-counter">{{ titleDraft.length }}/200</span>
        <textarea v-model="bodyDraft" maxlength="65536" class="body-input" placeholder="Markdown 正文"></textarea>
        <span class="length-counter">{{ bodyDraft.length }}/65536</span>
        <div class="toolbar"><button class="action-button" @click="saveCurrent">保存</button><button v-if="!selected.completedAt" class="action-button accent" @click="completeCurrent">完成任务</button><button class="small-button" @click="setNoteMode('desktop')">固定到桌面</button><button class="small-button" @click="setNoteMode('topmost')">固定到顶层</button><button class="danger-button" @click="deleteCurrent">删除</button></div>
        <div class="progress-editor"><label>追加工作进度</label><textarea v-model="progressDraft" maxlength="2000" placeholder="记录今天完成的工作"></textarea><span class="length-counter">{{ progressDraft.length }}/2000</span><button class="small-button" @click="addProgress">追加进度</button></div>
        <div class="timeline"><h2>进度时间轴</h2><div v-for="entry in selected.progress" :key="entry.entryId" class="timeline-row"><span>{{ entry.workDay }}</span><p>{{ entry.text }}</p></div><p v-if="!selected.progress.length" class="muted">尚无进度记录</p></div>
      </section>
      <section v-else class="welcome"><span class="welcome-mark">✦</span><h2>选择一个任务</h2><p>便签内容保存在当前 Windows 用户的 SQLite 数据库中。</p></section>
    </section>
  </main>
</template>
