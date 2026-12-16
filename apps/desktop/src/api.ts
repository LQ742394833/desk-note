import { invoke } from '@tauri-apps/api/core'
import type { DailyView, LiveTask, Millis, StartupSettings, TaskRecord } from '@desk-note/types'

/** 桌面端只通过 Tauri 命令访问 SQLite，页面不直接打开数据库文件。 */
export const desktopApi = {
  listTasks: () => invoke<LiveTask[]>('list_tasks'),
  listDay: (day: string) => invoke<DailyView>('list_day', { day }),
  saveTask: (taskId: string, title: string, body: string, expectedRev: number) => invoke<TaskRecord>('save_task', { taskId, title, body, expectedRev }),
  completeTask: (taskId: string, completedAt: Millis, completedDay: string, expectedRev: number) => invoke<TaskRecord>('complete_task', { taskId, completedAt, completedDay, expectedRev }),
  deleteTask: (taskId: string, expectedRev: number) => invoke<void>('delete_task', { taskId, expectedRev }),
  getStartup: () => invoke<StartupSettings>('get_startup_settings'),
  setStartup: (settings: StartupSettings) => invoke<StartupSettings>('set_startup_settings', { settings }),
  openNote: (taskId: string) => invoke<void>('open_note', { taskId }),
  setNoteMode: (taskId: string, mode: 'desktop' | 'topmost') => invoke<string>('set_note_mode', { taskId, mode }),
  // 移动端访问：启动/停止隧道并查询捕获到的公网地址
  startMobileAccess: () => invoke<MobileAccessStatus>('start_mobile_access'),
  stopMobileAccess: () => invoke<void>('stop_mobile_access'),
  mobileAccessStatus: () => invoke<MobileAccessStatus>('mobile_access_status')
}

/** 移动端隧道状态；url 在 cloudflared 捕获到公网地址后才非空。 */
export interface MobileAccessStatus {
  running: boolean
  url: string | null
}
