import type { DailyView, Day, Id, LiveTask, Replica, StartupSettings, TaskRecord, TaskSnapshot } from '@desk-note/types'

/** 跨 SQLite 和 IndexedDB 共用的本地任务存储契约。 */
export interface TaskStore {
  listTasks(): Promise<LiveTask[]>
  getTask(taskId: Id): Promise<TaskRecord | null>
  listDay(day: Day): Promise<DailyView>
  saveTask(snapshot: TaskSnapshot, expectedRev: number): Promise<TaskRecord>
  saveReplica(replica: Replica): Promise<void>
  getReplica(taskId: Id): Promise<Replica | null>
  getStartupSettings(): Promise<StartupSettings>
  setStartupSettings(settings: StartupSettings): Promise<void>
}
