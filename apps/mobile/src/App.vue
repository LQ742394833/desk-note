<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { appendProgress, buildDailyView, completeTask, createId, createTask, editTask, formatLocalDay } from '@desk-note/core'
import { parsePairingCode } from '@desk-note/sync'
import type { Day, LiveTask, RepoTarget } from '@desk-note/types'
import { db, loadMobileTasks, loadRepositoryTarget, loadRepositoryToken, saveMobileTask, saveRepositoryTarget, saveRepositoryToken } from './db'
import { syncMobileRepository } from './sync'

const today = ref<Day>(formatLocalDay(new Date()))
const tasks = ref<LiveTask[]>([])
const selectedId = ref<string | null>(null)
const titleDraft = ref('')
const bodyDraft = ref('')
const progressDraft = ref('')
const status = ref('正在读取本机记录')
const settingsOpen = ref(false)
const repoOwner = ref('')
const repoName = ref('')
const repoBranch = ref('main')
const repoToken = ref('')
const pairingCode = ref('')
const syncing = ref(false)

const view = computed(() => buildDailyView(tasks.value, today.value))
const selected = computed(() => tasks.value.find(task => task.taskId === selectedId.value) ?? null)

onMounted(async () => {
  tasks.value = await loadMobileTasks()
  const target = await loadRepositoryTarget()
  if (target) {
    repoOwner.value = target.owner
    repoName.value = target.repo
    repoBranch.value = target.branch
  }
  status.value = '已从本机读取，可离线使用'
  window.addEventListener('online', handleOnline)
  document.addEventListener('visibilitychange', handleVisibilityChange)
})

onBeforeUnmount(() => {
  window.removeEventListener('online', handleOnline)
  document.removeEventListener('visibilitychange', handleVisibilityChange)
})

function selectTask(task: LiveTask): void {
  selectedId.value = task.taskId
  titleDraft.value = task.title
  bodyDraft.value = task.body
  progressDraft.value = ''
}

async function createNewTask(): Promise<void> {
  const task = createTask(new Date())
  tasks.value = [task, ...tasks.value]
  selectTask(task)
  await saveMobileTask(task)
  status.value = '新便签已保存到本机'
}

async function saveCurrent(): Promise<void> {
  if (!selected.value) return
  const updated = editTask(selected.value, titleDraft.value, bodyDraft.value, Date.now())
  tasks.value = tasks.value.map(task => task.taskId === updated.taskId ? updated : task)
  await saveMobileTask(updated)
  status.value = '已保存到本机，联网后可同步'
}

async function addProgress(): Promise<void> {
  if (!selected.value || !progressDraft.value.trim()) return
  const entry = { entryId: createId(), recordedAt: Date.now(), workDay: today.value, text: progressDraft.value }
  const updated = appendProgress(selected.value, entry, Date.now())
  tasks.value = tasks.value.map(task => task.taskId === updated.taskId ? updated : task)
  progressDraft.value = ''
  await saveMobileTask(updated)
  status.value = '进度已追加到本机'
}

async function completeCurrent(): Promise<void> {
  if (!selected.value) return
  const updated = completeTask(selected.value, new Date())
  tasks.value = tasks.value.map(task => task.taskId === updated.taskId ? updated : task)
  await saveMobileTask(updated)
  status.value = '任务已完成并保存到本机'
}

async function deleteCurrent(): Promise<void> {
  if (!selected.value || !window.confirm('确认删除这条便签吗？')) return
  await db.transaction('rw', db.tasks, db.progress, db.replicas, async () => {
    await db.tasks.delete(selected.value!.taskId)
    await db.progress.where('taskId').equals(selected.value!.taskId).delete()
    await db.replicas.delete(selected.value!.taskId)
  })
  tasks.value = tasks.value.filter(task => task.taskId !== selected.value?.taskId)
  selectedId.value = null
  status.value = '便签已从本机删除'
}

function shiftDay(offset: number): void {
  const date = new Date(`${today.value}T12:00:00`)
  date.setDate(date.getDate() + offset)
  today.value = formatLocalDay(date)
}

function currentTarget(): RepoTarget {
  if (!repoOwner.value.trim() || !repoName.value.trim() || !repoBranch.value.trim()) throw new Error('请完整填写仓库所有者、仓库名和分支')
  return { owner: repoOwner.value.trim(), repo: repoName.value.trim(), branch: repoBranch.value.trim() }
}

async function saveRepository(): Promise<void> {
  const target = currentTarget()
  await saveRepositoryTarget(target)
  if (repoToken.value.trim()) {
    await saveRepositoryToken(repoToken.value.trim())
    repoToken.value = ''
  }
  status.value = '仓库目标已保存，凭据已加密保存'
}

async function syncNow(): Promise<void> {
  if (syncing.value) return
  syncing.value = true
  try {
    const report = await syncMobileRepository(currentTarget())
    tasks.value = await loadMobileTasks()
    status.value = `${report.message}，上传 ${report.uploaded}，下载 ${report.downloaded}，冲突 ${report.conflicts}`
  } catch (cause) {
    status.value = cause instanceof Error ? cause.message : '同步失败'
  } finally {
    syncing.value = false
  }
}

function handleOnline(): void {
  if (repoOwner.value && repoName.value && repoBranch.value) void syncNow()
}

function handleVisibilityChange(): void {
  if (document.visibilityState === 'visible') handleOnline()
}

function usePairingCode(): void {
  const target = parsePairingCode(pairingCode.value.trim(), Date.now())
  repoOwner.value = target.owner
  repoName.value = target.repo
  repoBranch.value = target.branch
  pairingCode.value = ''
  status.value = '已读取配对目标，请输入本设备 Token 后保存'
}
</script>

<template>
  <main class="app-shell">
    <header class="topbar">
      <div>
        <p class="eyebrow">DESK NOTE / MOBILE</p>
        <h1>每日工作</h1>
      </div>
      <div class="header-buttons"><button class="secondary-button" @click="settingsOpen = !settingsOpen">仓库设置</button><button class="secondary-button" @click="syncNow">立即同步</button><button class="primary-button" @click="createNewTask">新建便签</button></div>
    </header>

    <section v-if="settingsOpen" class="repository-panel">
      <div class="panel-heading"><div><p class="eyebrow">REPOSITORY / GITEE</p><h2>独立同步配置</h2></div><span class="panel-note">Token 只保存为本机密文</span></div>
      <div class="repository-fields"><label>所有者<input v-model="repoOwner" maxlength="100" placeholder="Gitee 用户名" /></label><label>仓库<input v-model="repoName" maxlength="100" placeholder="仓库名" /></label><label>分支<input v-model="repoBranch" maxlength="255" placeholder="main" /></label><label>本设备 Token<input v-model="repoToken" type="password" autocomplete="off" placeholder="只在保存时使用" /></label></div>
      <div class="pairing-row"><input v-model="pairingCode" placeholder="粘贴电脑端配对码" /><button class="secondary-button" @click="usePairingCode">读取配对码</button><button class="primary-button" @click="saveRepository">保存配置</button></div>
    </section>

    <section class="daybar">
      <button class="icon-button" aria-label="前一天" @click="shiftDay(-1)">‹</button>
      <div><span class="day-label">查看日</span><strong>{{ today }}</strong></div>
      <button class="icon-button" aria-label="后一天" @click="shiftDay(1)">›</button>
    </section>

    <p class="status-line">{{ status }}</p>

    <section class="content-grid">
      <div class="task-column">
        <TaskSection title="此前未完成" :tasks="view.carried" :selected-id="selectedId" @select="selectTask" />
        <TaskSection title="今日新增" :tasks="view.new" :selected-id="selectedId" @select="selectTask" />
        <TaskSection title="今日完成" :tasks="view.done" :selected-id="selectedId" @select="selectTask" />
      </div>

      <article v-if="selected" class="editor-card">
        <div class="editor-heading"><span>任务便签</span><span class="task-id">{{ selected.taskId.slice(0, 8) }}</span></div>
        <input v-model="titleDraft" maxlength="200" class="title-input" aria-label="便签标题" />
        <div class="counter">{{ titleDraft.length }}/200</div>
        <textarea v-model="bodyDraft" maxlength="65536" class="body-input" aria-label="Markdown 正文" placeholder="用 Markdown 记录工作内容" />
        <div class="counter">{{ bodyDraft.length }}/65536</div>
        <div class="progress-box">
          <label for="progress">追加今日进度</label>
          <textarea id="progress" v-model="progressDraft" maxlength="2000" placeholder="今天完成了什么？" />
          <div class="counter">{{ progressDraft.length }}/2000</div>
          <button class="secondary-button" @click="addProgress">追加进度</button>
        </div>
        <div class="editor-actions">
          <button class="secondary-button" @click="saveCurrent">保存便签</button>
          <button v-if="!selected.completedAt" class="complete-button" @click="completeCurrent">标记完成</button>
          <button class="danger-button" @click="deleteCurrent">删除便签</button>
        </div>
        <div class="timeline">
          <h2>工作进度</h2>
          <p v-if="!selected.progress.length" class="empty-copy">还没有进度记录</p>
          <div v-for="entry in selected.progress" :key="entry.entryId" class="timeline-item">
            <span>{{ entry.workDay }}</span><p>{{ entry.text }}</p>
          </div>
        </div>
      </article>
      <article v-else class="empty-editor"><div><strong>选择一条便签开始工作</strong><p>本机保存优先，断网时也可以继续记录。</p></div></article>
    </section>
  </main>
</template>

<script lang="ts">
import { defineComponent, h, type PropType } from 'vue'

export default defineComponent({
  components: {
    TaskSection: defineComponent({
      props: { title: { type: String, required: true }, tasks: { type: Array as PropType<LiveTask[]>, required: true }, selectedId: { type: String as PropType<string | null>, default: null } },
      emits: ['select'],
      setup(props, { emit }) {
        return () => h('section', { class: 'task-section' }, [
          h('div', { class: 'section-heading' }, [h('h2', props.title), h('span', String(props.tasks.length))]),
          props.tasks.length ? props.tasks.map(task => h('button', { class: ['task-row', { active: task.taskId === props.selectedId }], onClick: () => emit('select', task) }, [h('span', { class: 'task-dot' }), h('span', { class: 'task-row-text' }, [h('strong', task.title), h('small', task.body.replace(/[#*`]/g, '').slice(0, 80) || '暂无正文')])])) : h('p', { class: 'empty-copy' }, '没有记录')
        ])
      }
    })
  }
})
</script>
