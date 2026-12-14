import { invoke } from '@tauri-apps/api/core'
import type { DailyView, LiveTask, Millis, ProgressEntry, StartupSettings, TaskRecord } from '@desk-note/types'

/** 桌面端只通过 Tauri 命令访问 SQLite，页面不直接打开数据库文件。 */
export const desktopApi = {
  listTasks: () => invoke<LiveTask[]>('list_tasks'),
  listDay: (day: string) => invoke<DailyView>('list_day', { day }),
  saveTask: (taskId: string, title: string, body: string, expectedRev: number) => invoke<TaskRecord>('save_task', { taskId, title, body, expectedRev }),
  appendProgress: (taskId: string, entry: ProgressEntry, expectedRev: number) => invoke<TaskRecord>('append_progress', { taskId, entry, expectedRev }),
  completeTask: (taskId: string, completedAt: Millis, completedDay: string, expectedRev: number) => invoke<TaskRecord>('complete_task', { taskId, completedAt, completedDay, expectedRev }),
  deleteTask: (taskId: string, expectedRev: number) => invoke<void>('delete_task', { taskId, expectedRev }),
  getStartup: () => invoke<StartupSettings>('get_startup_settings'),
  setStartup: (settings: StartupSettings) => invoke<StartupSettings>('set_startup_settings', { settings }),
  openNote: (taskId: string) => invoke<void>('open_note', { taskId }),
  setNoteMode: (taskId: string, mode: 'desktop' | 'topmost') => invoke<string>('set_note_mode', { taskId, mode })
}
