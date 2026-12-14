import { check } from '@tauri-apps/plugin-updater'

export interface UpdateCheckResult {
  available: boolean
  version: string | null
  notes: string | null
}

/** 只检查签名更新清单，不自动打断用户编辑。安装由用户确认后执行。 */
export async function checkForDesktopUpdate(): Promise<UpdateCheckResult> {
  const update = await check()
  if (!update) return { available: false, version: null, notes: null }
  return { available: true, version: update.version, notes: update.body ?? null }
}
