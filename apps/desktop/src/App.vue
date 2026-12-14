<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { getCurrentWindow } from '@tauri-apps/api/window'
import { createId, formatLocalDay } from '@desk-note/core'
import type { DailyView, LiveTask, ProgressEntry, StartupPolicy } from '@desk-note/types'
import { disable as disableAutostart, enable as enableAutostart } from '@tauri-apps/plugin-autostart'
import { desktopApi } from './api'
import { syncDesktopRepository } from './sync'
import { checkForDesktopUpdate, installDesktopUpdate } from './update'

const currentWindow = getCurrentWindow()
const currentWindowLabel = currentWindow.label
const noteTaskId = currentWindowLabel.startsWith('note-') ? currentWindowLabel.slice(5) : null
const isNoteWindow = computed(() => noteTaskId !== null)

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
const currentTaskStatus = computed(() => selected.value?.completedAt ? '已完成' : '进行中')
const daily = computed<DailyView>(() => ({
  day: today.value,
  carried: tasks.value.filter(task => task.createdDay < today.value && !task.completedDay),
  new: tasks.value.filter(task => task.createdDay === today.value && task.completedDay !== today.value),
  done: tasks.value.filter(task => task.completedDay === today.value)
}))
const taskGroups = computed(() => [
  { title: '此前未完成', values: daily.value.carried },
  { title: '今日新增', values: daily.value.new },
  { title: '今日完成', values: daily.value.done }
])

async function createNewTask(): Promise<void> {
  const taskId = createId()
  try {
    await desktopApi.saveTask(taskId, today.value, '', 0)
    await refresh()
    const created = tasks.value.find(task => task.taskId === taskId)
    if (created) selectTask(created)
    status.value = '新便签已保存'
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : '新建失败'
  }
}

onMounted(async () => {
  try {
    tasks.value = await desktopApi.listTasks()
    if (isNoteWindow.value) {
      const noteTask = tasks.value.find(task => task.taskId === noteTaskId)
      if (!noteTask) throw new Error('要显示的便签不存在')
      selectTask(noteTask)
      status.value = '便签已就绪'
      return
    }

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
    status.value = '已保存'
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : '保存失败'
  }
}

async function addProgress(): Promise<void> {
  if (!selected.value || !progressDraft.value.trim()) return
  const entry: ProgressEntry = { entryId: createId(), recordedAt: Date.now(), workDay: today.value, text: progressDraft.value }
  try {
    await desktopApi.appendProgress(selected.value.taskId, entry, selected.value.updatedAt)
    progressDraft.value = ''
    await refresh()
    status.value = '进度已追加'
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : '追加失败'
  }
}

async function completeCurrent(): Promise<void> {
  if (!selected.value || selected.value.completedAt) return
  try {
    await desktopApi.completeTask(selected.value.taskId, Date.now(), today.value, selected.value.updatedAt)
    await refresh()
    status.value = '任务已完成'
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : '完成失败'
  }
}

async function deleteCurrent(): Promise<void> {
  if (!selected.value || !window.confirm('确认删除这条便签吗？')) return
  try {
    await desktopApi.deleteTask(selected.value.taskId, selected.value.updatedAt)
    selectedId.value = null
    await refresh()
    status.value = '便签已删除'
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : '删除失败'
  }
}

async function saveStartup(): Promise<void> {
  try {
    await desktopApi.setStartup({ autoStart: autoStart.value, policy: startupPolicy.value, selectedTaskIds: selectedId.value ? [selectedId.value] : [] })
    if (autoStart.value) await enableAutostart()
    else await disableAutostart()
    status.value = '开机显示设置已保存'
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : '开机设置失败'
  }
}

async function setNoteMode(mode: 'desktop' | 'topmost'): Promise<void> {
  if (!selected.value) return
  try {
    await desktopApi.openNote(selected.value.taskId)
    await desktopApi.setNoteMode(selected.value.taskId, mode)
    status.value = mode === 'topmost' ? '已固定到顶层' : '已固定到桌面'
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : '固定模式设置失败'
  }
}

async function closeCurrentWindow(): Promise<void> {
  await currentWindow.close()
}

async function syncRepository(): Promise<void> {
  try {
    if (!repoOwner.value.trim() || !repoName.value.trim() || !repoBranch.value.trim() || !repoToken.value.trim()) throw new Error('请先填写 Gitee 仓库和本次同步 Token')
    const report = await syncDesktopRepository(tasks.value, { owner: repoOwner.value.trim(), repo: repoName.value.trim(), branch: repoBranch.value.trim() }, repoToken.value.trim())
    tasks.value = report.tasks
    repoToken.value = ''
    status.value = `${report.message}，上传 ${report.uploaded}，下载 ${report.downloaded}，冲突 ${report.conflicts}`
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : '同步失败'
  }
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
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : '更新检查失败'
  }
}
</script>

<template>
  <main v-if="isNoteWindow" class="note-window-shell">
    <header class="note-window-header">
      <div class="note-window-brand"><span class="brand-mark small">DN</span><div><span class="eyebrow">DESK NOTE</span><strong>桌面便签</strong></div></div>
      <button class="window-close" aria-label="关闭便签" @click="closeCurrentWindow">×</button>
    </header>
    <section v-if="selected" class="note-window-content">
      <div class="note-window-meta"><span>{{ currentTaskStatus }}</span><span>{{ selected.createdDay }}</span></div>
      <input v-model="titleDraft" maxlength="200" class="note-window-title" aria-label="便签标题" />
      <textarea v-model="bodyDraft" maxlength="65536" class="note-window-body" aria-label="便签内容" placeholder="记录今天要做的事…"></textarea>
      <div class="note-window-footer"><span>{{ status }}</span><div><button class="button primary" @click="saveCurrent">保存</button><button class="button quiet" @click="closeCurrentWindow">关闭</button></div></div>
    </section>
    <p v-else class="note-window-empty">便签不存在或已被删除。</p>
  </main>

  <main v-else class="desktop-shell">
    <header class="app-bar">
      <div class="brand-lockup"><span class="brand-mark">DN</span><div><p class="eyebrow">DESK NOTE</p><h1>工作便签</h1></div></div>
      <div class="day-chip"><span>今天</span><strong>{{ today }}</strong></div>
      <div class="header-actions"><span class="connection-dot" :class="{ failed: error }"></span><span class="status-text">{{ status }}</span><button class="button quiet" @click="checkUpdate">检查更新</button><button class="button quiet" @click="settingsOpen = !settingsOpen">{{ settingsOpen ? '收起设置' : '仓库设置' }}</button><button class="button quiet" @click="syncRepository">同步</button><button class="button primary" @click="createNewTask">＋ 新建</button></div>
    </header>

    <p v-if="error" class="error-banner">{{ error }}</p>

    <section v-if="settingsOpen" class="compact-panel">
      <div class="panel-heading"><div><span class="eyebrow">REPOSITORY / GITEE</span><h2>同步设置</h2></div><button class="window-close" aria-label="收起设置" @click="settingsOpen = false">×</button></div>
      <p class="security-note">Token 只在本次运行期间使用，不写入本地文件。</p>
      <div class="repository-fields"><label>所有者<input v-model="repoOwner" maxlength="100" /></label><label>仓库<input v-model="repoName" maxlength="100" /></label><label>分支<input v-model="repoBranch" maxlength="255" /></label><label>本次 Token<input v-model="repoToken" type="password" autocomplete="off" /></label></div>
    </section>

    <section class="workspace">
      <aside class="sidebar">
        <div class="sidebar-heading"><div><h2>任务清单</h2><span>按今天的工作节奏整理</span></div><strong>{{ tasks.length }}</strong></div>
        <button class="quick-create" @click="createNewTask">＋ 新建便签</button>
        <div v-for="group in taskGroups" :key="group.title" class="task-group">
          <div class="group-title"><span>{{ group.title }}</span><small>{{ group.values.length }}</small></div>
          <button v-for="task in group.values" :key="task.taskId" class="task-item" :class="{ active: selectedId === task.taskId }" @click="selectTask(task)" @dblclick="desktopApi.openNote(task.taskId)"><span class="task-mark"></span><span><strong>{{ task.title || '未命名便签' }}</strong><small>{{ task.body.replace(/[#*`]/g, '').slice(0, 54) || '点击开始记录' }}</small></span></button>
        </div>
        <details class="compact-details">
          <summary><span>开机显示</span><small>{{ autoStart ? '已开启' : '已关闭' }}</small></summary>
          <label class="check-line"><input v-model="autoStart" type="checkbox" /> 登录 Windows 后启动</label>
          <select v-model="startupPolicy"><option value="all">全部便签</option><option value="latest">最新一个</option><option value="selected">指定便签</option></select>
          <button class="button quiet full" @click="saveStartup">保存设置</button>
        </details>
      </aside>

      <section v-if="selected" class="note-editor">
        <div class="editor-heading"><div><span class="eyebrow">TASK NOTE</span><span class="editor-date">{{ selected.createdDay }}</span></div><span class="status-badge" :class="{ done: selected.completedAt }">{{ currentTaskStatus }}</span></div>
        <input v-model="titleDraft" maxlength="200" class="title-input" placeholder="便签标题" aria-label="便签标题" />
        <span class="length-counter">{{ titleDraft.length }}/200</span>
        <textarea v-model="bodyDraft" maxlength="65536" class="body-input" placeholder="用 Markdown 记录今天的工作…" aria-label="便签内容"></textarea>
        <span class="length-counter">{{ bodyDraft.length }}/65536</span>
        <div class="toolbar"><div class="toolbar-main"><button class="button primary" @click="saveCurrent">保存</button><button v-if="!selected.completedAt" class="button accent" @click="completeCurrent">完成任务</button></div><div class="toolbar-secondary"><button class="button quiet" @click="setNoteMode('desktop')">固定到桌面</button><button class="button quiet" @click="setNoteMode('topmost')">固定到顶层</button><button class="button danger" @click="deleteCurrent">删除</button></div></div>
        <details class="progress-editor" open><summary>追加工作进度 <small>{{ selected.progress.length }} 条记录</small></summary><textarea v-model="progressDraft" maxlength="2000" placeholder="记录今天完成的工作…"></textarea><span class="length-counter">{{ progressDraft.length }}/2000</span><button class="button quiet" @click="addProgress">追加进度</button></details>
        <details class="timeline" open><summary>进度时间轴 <small>{{ selected.progress.length }} 条</small></summary><div v-for="entry in selected.progress" :key="entry.entryId" class="timeline-row"><span>{{ entry.workDay }}</span><p>{{ entry.text }}</p></div><p v-if="!selected.progress.length" class="muted">尚无进度记录</p></details>
      </section>

      <section v-else class="welcome"><span class="welcome-mark">＋</span><h2>从一条便签开始</h2><p>记录今天最重要的一件工作。</p><button class="button primary" @click="createNewTask">新建便签</button></section>
    </section>
  </main>
</template>
