import Dexie, { type Table } from 'dexie'
import type { LiveTask, ProgressEntry, RepoTarget, TaskSnapshot } from '@desk-note/types'

export type MobileTask = LiveTask

export interface MobileReplica {
  taskId: string
  baseSha: string | null
  base: TaskSnapshot | null
  dirty: boolean
  conflict: { base: TaskSnapshot | null; local: TaskSnapshot; remote: TaskSnapshot; remoteSha: string } | null
}

interface AppSetting { key: string; value: unknown }
interface VaultRecord { key: string; cryptoKey: CryptoKey; iv: number[]; cipher: number[] }

class DeskNoteDatabase extends Dexie {
  tasks!: Table<MobileTask, string>
  progress!: Table<ProgressEntry & { taskId: string }, string>
  replicas!: Table<MobileReplica, string>
  settings!: Table<AppSetting, string>
  vault!: Table<VaultRecord, string>

  constructor() {
    super('desk-note')
    this.version(1).stores({
      tasks: 'taskId, kind, createdDay, completedDay, [kind+createdAt]',
      progress: 'entryId, taskId, workDay, [taskId+recordedAt]',
      replicas: 'taskId, dirty',
      settings: 'key',
      vault: 'key'
    })
  }
}

export const db = new DeskNoteDatabase()

/** 将任务和进度在一个 IndexedDB 事务中保存。 */
export async function saveMobileTask(task: MobileTask): Promise<void> {
  await db.transaction('rw', db.tasks, db.progress, db.replicas, async () => {
    await db.tasks.put({ ...task, progress: [] })
    await db.progress.where('taskId').equals(task.taskId).delete()
    if (task.progress.length) await db.progress.bulkPut(task.progress.map(entry => ({ ...entry, taskId: task.taskId })))
    const replica = await db.replicas.get(task.taskId)
    await db.replicas.put({ taskId: task.taskId, baseSha: replica?.baseSha ?? null, base: replica?.base ?? null, dirty: true, conflict: replica?.conflict ?? null })
  })
}

/** 保存仓库目标，不保存 Token 明文。 */
export async function saveRepositoryTarget(target: RepoTarget): Promise<void> {
  await db.settings.put({ key: 'repository-target', value: target })
}

export async function loadRepositoryTarget(): Promise<RepoTarget | null> {
  const item = await db.settings.get('repository-target')
  return item?.value as RepoTarget | null
}

/** 使用 IndexedDB 可结构化克隆的不可导出 AES-GCM 密钥保护 Token。 */
export async function saveRepositoryToken(token: string): Promise<void> {
  if (!token.trim()) throw new Error('Token 不能为空')
  const cryptoKey = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'])
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const cipher = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, cryptoKey, new TextEncoder().encode(token))
  await db.vault.put({ key: 'gitee', cryptoKey, iv: [...iv], cipher: [...new Uint8Array(cipher)] })
}

export async function loadRepositoryToken(): Promise<string | null> {
  const record = await db.vault.get('gitee')
  if (!record) return null
  const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: new Uint8Array(record.iv) }, record.cryptoKey, new Uint8Array(record.cipher))
  return new TextDecoder().decode(plain)
}

export async function loadReplica(taskId: string): Promise<MobileReplica | null> {
  return await db.replicas.get(taskId) ?? null
}

export async function saveReplica(replica: MobileReplica): Promise<void> {
  await db.replicas.put(replica)
}

/** 从本地数据库读取完整任务，断网时也只走本地事务。 */
export async function loadMobileTasks(): Promise<MobileTask[]> {
  const tasks = await db.tasks.toArray()
  const entries = await db.progress.toArray()
  const grouped = new Map<string, ProgressEntry[]>()
  for (const entry of entries) grouped.set(entry.taskId, [...(grouped.get(entry.taskId) ?? []), entry])
  return tasks.filter(task => task.kind === 'live').map(task => ({ ...task, progress: grouped.get(task.taskId) ?? [] }))
}
