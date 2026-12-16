import { check } from '@tauri-apps/plugin-updater'
import { relaunch } from '@tauri-apps/plugin-process'

export interface UpdateCheckResult {
  available: boolean
  version: string | null
  notes: string | null
}

export interface UpdateInstallProgress {
  phase: 'download' | 'install'
  downloadedBytes: number
  contentLength: number | null
}

/** 只检查签名更新清单，不自动打断用户编辑。安装由用户确认后执行。 */
export async function checkForDesktopUpdate(): Promise<UpdateCheckResult> {
  const update = await check()
  if (!update) return { available: false, version: null, notes: null }
  return { available: true, version: update.version, notes: update.body ?? null }
}

/** 下载并安装已签名更新，安装完成后重启桌面客户端。 */
export async function installDesktopUpdate(onProgress?: (progress: UpdateInstallProgress) => void): Promise<void> {
  const update = await check()
  if (!update) throw new Error('当前没有可安装的更新')
  let downloadedBytes = 0
  let contentLength: number | null = null
  await update.downloadAndInstall(event => {
    if (event.event === 'Started') {
      contentLength = event.data.contentLength ?? null
      onProgress?.({ phase: 'download', downloadedBytes, contentLength })
      return
    }
    if (event.event === 'Progress') {
      downloadedBytes += event.data.chunkLength
      onProgress?.({ phase: 'download', downloadedBytes, contentLength })
      return
    }
    onProgress?.({ phase: 'install', downloadedBytes, contentLength })
  })
  await relaunch()
}
