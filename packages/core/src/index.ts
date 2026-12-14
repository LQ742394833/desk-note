import type { DailyView, Day, Id, LiveTask, Millis, ProgressEntry, TaskSnapshot } from '@desk-note/types'

const DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/

/** 返回本地日历日期，禁止使用 UTC 字符串截取。 */
export function formatLocalDay(value: Date): Day {
  const year = value.getFullYear()
  const month = String(value.getMonth() + 1).padStart(2, '0')
  const day = String(value.getDate()).padStart(2, '0')
  return `${year}-${month}-${day}`
}

/** 校验 yyyy-MM-dd 是否为真实公历日期。 */
export function isValidDay(value: string): value is Day {
  if (!DAY_PATTERN.test(value)) return false
  const [year, month, day] = value.split('-').map(Number)
  const date = new Date(year, month - 1, day)
  return date.getFullYear() === year && date.getMonth() === month - 1 && date.getDate() === day
}

/** 生成当前端可重试复用的 UUID v4。 */
export function createId(): Id {
  return crypto.randomUUID()
}

/** 业务层统一约束用户输入长度，长度单位与文档保持为 UTF-16 代码单元。 */
export function validateTextLengths(title: string, body: string, progressText?: string): void {
  if (!title.trim() || title.length > 200) throw new Error('标题不能为空且最多 200 个长度单位')
  if (body.length > 65536) throw new Error('正文最多 65536 个长度单位')
  if (progressText !== undefined && (!progressText.trim() || progressText.length > 2000)) {
    throw new Error('进度不能为空且最多 2000 个长度单位')
  }
}

/** 创建任务时仅初始化一次日期标题，后续打开不得重新覆盖用户标题。 */
export function createTask(now: Date, body = ''): LiveTask {
  const createdAt = now.getTime()
  const createdDay = formatLocalDay(now)
  return {
    kind: 'live',
    taskId: createId(),
    title: createdDay,
    body,
    createdAt,
    createdDay,
    updatedAt: createdAt,
    completedAt: null,
    completedDay: null,
    progress: []
  }
}

/** 根据查看日将任务放入唯一分区，同日完成优先于同日新增。 */
export function classifyDailyTask(task: LiveTask, day: Day): keyof Pick<DailyView, 'carried' | 'new' | 'done'> | null {
  if (!isValidDay(day)) throw new Error('查看日格式无效')
  if (task.createdDay > day || (task.completedDay !== null && task.completedDay < day)) return null
  if (task.completedDay === day) return 'done'
  if (task.createdDay === day) return 'new'
  if (task.completedDay === null || task.completedDay > day) return 'carried'
  return null
}

/** 构造每日视图，进度只按工作日筛选，任务本身不会被复制。 */
export function buildDailyView(tasks: LiveTask[], day: Day): DailyView {
  const view: DailyView = { day, carried: [], new: [], done: [] }
  for (const task of tasks) {
    const section = classifyDailyTask(task, day)
    if (section) view[section].push({ ...task, progress: task.progress.filter(entry => entry.workDay === day) })
  }
  return view
}

/** 追加一条进度，重试使用相同 entryId 时保持幂等。 */
export function appendProgress(task: LiveTask, entry: ProgressEntry, now: Millis): LiveTask {
  validateTextLengths(task.title, task.body, entry.text)
  if (!isValidDay(entry.workDay)) throw new Error('工作日格式无效')
  const existing = task.progress.find(item => item.entryId === entry.entryId)
  if (existing) {
    if (JSON.stringify(existing) !== JSON.stringify(entry)) throw new Error('同一进度标识内容不一致')
    return task
  }
  return { ...task, updatedAt: now, progress: [...task.progress, entry].sort(compareProgress) }
}

/** 标题或正文修改只更新业务时间，不改变创建日和任务标识。 */
export function editTask(task: LiveTask, title: string, body: string, now: Millis): LiveTask {
  validateTextLengths(title, body)
  return { ...task, title, body, updatedAt: now }
}

/** 完成操作幂等，完成日期和时间必须同时写入。 */
export function completeTask(task: LiveTask, now: Date): LiveTask {
  if (task.completedAt !== null) return task
  return { ...task, completedAt: now.getTime(), completedDay: formatLocalDay(now), updatedAt: now.getTime() }
}

/** 进度按记录时间和稳定标识排序，确保两端展示一致。 */
export function compareProgress(left: ProgressEntry, right: ProgressEntry): number {
  return left.recordedAt - right.recordedAt || left.entryId.localeCompare(right.entryId)
}

/** 将删除操作转换为只保留身份的传播记录。 */
export function deleteTask(task: TaskSnapshot, now: Millis): TaskSnapshot {
  if (task.kind === 'deleted') return task
  return { kind: 'deleted', taskId: task.taskId, deletedAt: now }
}
