import { decodeTaskFile, encodeTaskFile } from '@desk-note/markdown'
import { GiteeClient, mergeSnapshots } from '@desk-note/sync'
import type { LiveTask, RepoTarget } from '@desk-note/types'

export interface DesktopSyncResult { tasks: LiveTask[]; uploaded: number; downloaded: number; conflicts: number; message: string }

type LegacyLiveTask = LiveTask & { progress?: unknown }

function removeLegacyProgress(task: LiveTask): LiveTask {
  const legacyTask = task as LegacyLiveTask
  if (!Object.prototype.hasOwnProperty.call(legacyTask, 'progress')) return task
  const { progress: _legacyProgress, ...currentTask } = legacyTask
  return currentTask
}

function taskPath(taskId: string): string {
  return `notes/v1/${taskId.slice(0, 2)}/${taskId}.md`
}

function taskIdFromPath(path: string): string | null {
  const match = /^notes\/v1\/([0-9a-f]{2})\/([0-9a-f-]+)\.md$/.exec(path)
  if (!match || !match[2].startsWith(match[1])) return null
  return match[2]
}

function toBase64(source: string): string {
  const bytes = new TextEncoder().encode(source)
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary)
}

function baseKey(taskId: string): string { return `desk-note-sync-base:${taskId}` }
function shaKey(taskId: string): string { return `desk-note-sync-sha:${taskId}` }

/** 桌面端同步使用运行时 Token，Token 不写入本地文件或 localStorage。 */
export async function syncDesktopRepository(tasks: LiveTask[], target: RepoTarget, token: string): Promise<DesktopSyncResult> {
  const client = new GiteeClient(target, token)
  const tree = await client.getTree()
  if (tree.truncated) throw new Error('Gitee 目录结果不完整，已停止同步')
  const remote = new Map(tree.tree.filter(item => item.type === 'blob').map(item => [item.path, item]))
  const normalizedTasks = tasks.map(removeLegacyProgress)
  const updated = [...normalizedTasks]
  let uploaded = 0
  let downloaded = 0
  let conflicts = 0
  const seenPaths = new Set<string>()
  for (const [index, task] of normalizedTasks.entries()) {
    const path = taskPath(task.taskId)
    seenPaths.add(path)
    const localText = await encodeTaskFile(task)
    const remoteItem = remote.get(path)
    if (!remoteItem) {
      const result = await client.createFile(path, toBase64(localText), `更新便签 ${task.taskId}`)
      localStorage.setItem(shaKey(task.taskId), result.sha)
      localStorage.setItem(baseKey(task.taskId), JSON.stringify(task))
      uploaded++
      continue
    }
    const baseSha = localStorage.getItem(shaKey(task.taskId))
    const baseText = localStorage.getItem(baseKey(task.taskId))
    if (baseSha === remoteItem.sha) {
      const result = await client.replaceFile(path, remoteItem.sha, toBase64(localText), `更新便签 ${task.taskId}`)
      localStorage.setItem(shaKey(task.taskId), result.sha)
      localStorage.setItem(baseKey(task.taskId), JSON.stringify(task))
      uploaded++
      continue
    }
    const remoteText = new TextDecoder('utf-8', { fatal: true }).decode(await client.getFile(path, remoteItem.sha))
    const remoteSnapshot = await decodeTaskFile(remoteText)
    if (!baseText) {
      if (JSON.stringify(remoteSnapshot) === JSON.stringify(task)) {
        if (remoteText !== localText) {
          const result = await client.replaceFile(path, remoteItem.sha, toBase64(localText), `清理便签历史进度 ${task.taskId}`)
          localStorage.setItem(shaKey(task.taskId), result.sha)
          uploaded++
        } else {
          localStorage.setItem(shaKey(task.taskId), remoteItem.sha)
        }
        localStorage.setItem(baseKey(task.taskId), JSON.stringify(task))
        continue
      }
      conflicts++
      continue
    }
    const baseSnapshot = removeLegacyProgress(JSON.parse(baseText) as LiveTask)
    const merged = mergeSnapshots(baseSnapshot, task, remoteSnapshot, remoteItem.sha)
    if (merged.kind === 'conflict') {
      conflicts++
      continue
    }
    const mergedTask = merged.snapshot
    if (mergedTask.kind === 'live') {
      const result = await client.replaceFile(path, remoteItem.sha, toBase64(await encodeTaskFile(mergedTask)), `合并便签 ${task.taskId}`)
      updated[index] = mergedTask
      localStorage.setItem(shaKey(task.taskId), result.sha)
      localStorage.setItem(baseKey(task.taskId), JSON.stringify(mergedTask))
      uploaded++
    }
  }
  for (const [path, remoteItem] of remote.entries()) {
    if (seenPaths.has(path)) continue
    const taskId = taskIdFromPath(path)
    if (!taskId) continue
    const remoteText = new TextDecoder('utf-8', { fatal: true }).decode(await client.getFile(path, remoteItem.sha))
    const remoteSnapshot = await decodeTaskFile(remoteText)
    if (remoteSnapshot.kind !== 'live' || remoteSnapshot.taskId !== taskId) continue
    updated.push(remoteSnapshot)
    localStorage.setItem(shaKey(taskId), remoteItem.sha)
    localStorage.setItem(baseKey(taskId), JSON.stringify(remoteSnapshot))
    downloaded++
  }
  return { tasks: updated, uploaded, downloaded, conflicts, message: conflicts ? '同步完成，但有便签需要人工确认' : '同步完成' }
}
