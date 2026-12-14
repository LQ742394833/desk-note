import { decodeTaskFile, encodeTaskFile } from '@desk-note/markdown'
import { GiteeClient, mergeSnapshots } from '@desk-note/sync'
import type { LiveTask, RepoTarget, TaskSnapshot } from '@desk-note/types'
import { db, loadRepositoryToken, saveReplica, loadReplica, type MobileTask } from './db'

export interface MobileSyncReport { uploaded: number; downloaded: number; conflicts: number; message: string }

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

/** 使用本机副本、远端 Blob SHA 和三方合并规则执行一次手机前台同步。 */
export async function syncMobileRepository(target: RepoTarget): Promise<MobileSyncReport> {
  const token = await loadRepositoryToken()
  if (!token) throw new Error('尚未配置 Gitee Token')
  const client = new GiteeClient(target, token)
  const tree = await client.getTree()
  if (tree.truncated) throw new Error('Gitee 目录结果不完整，已停止同步')
  const remote = new Map(tree.tree.filter(item => item.type === 'blob').map(item => [item.path, item]))
  const tasks = await db.tasks.where('kind').equals('live').toArray() as MobileTask[]
  let uploaded = 0
  let downloaded = 0
  let conflicts = 0
  const seenPaths = new Set<string>()
  for (const task of tasks) {
    const path = taskPath(task.taskId)
    seenPaths.add(path)
    const item = remote.get(path)
    const replica = await loadReplica(task.taskId)
    const localSnapshot: LiveTask = { ...task, progress: await db.progress.where('taskId').equals(task.taskId).toArray() }
    const encoded = await encodeTaskFile(localSnapshot)
    if (!item) {
      const result = await client.createFile(path, toBase64(encoded), `更新便签 ${task.taskId}`)
      await saveReplica({ taskId: task.taskId, baseSha: result.sha, base: localSnapshot, dirty: false, conflict: null })
      uploaded++
      continue
    }
    if (!replica?.dirty && replica?.baseSha === item.sha) continue
    if (replica?.dirty && replica.baseSha === item.sha) {
      const result = await client.replaceFile(path, item.sha, toBase64(encoded), `更新便签 ${task.taskId}`)
      await saveReplica({ taskId: task.taskId, baseSha: result.sha, base: localSnapshot, dirty: false, conflict: null })
      uploaded++
      continue
    }
    const remoteBytes = await client.getFile(path, item.sha)
    const remoteText = new TextDecoder('utf-8', { fatal: true }).decode(remoteBytes)
    const remoteSnapshot = await decodeTaskFile(remoteText)
    if (!replica?.dirty) {
      await applyRemoteSnapshot(remoteSnapshot)
      await saveReplica({ taskId: task.taskId, baseSha: item.sha, base: remoteSnapshot, dirty: false, conflict: null })
      downloaded++
      continue
    }
    const merged = mergeSnapshots(replica.base, localSnapshot, remoteSnapshot, item.sha)
    if (merged.kind === 'conflict') {
      await saveReplica({ taskId: task.taskId, baseSha: replica.baseSha, base: replica.base, dirty: true, conflict: merged.conflict })
      conflicts++
      continue
    }
    const mergedText = await encodeTaskFile(merged.snapshot)
    const result = await client.replaceFile(path, item.sha, toBase64(mergedText), `合并便签 ${task.taskId}`)
    await applyRemoteSnapshot(merged.snapshot)
    await saveReplica({ taskId: task.taskId, baseSha: result.sha, base: merged.snapshot, dirty: false, conflict: null })
    uploaded++
  }
  for (const [path, remoteItem] of remote.entries()) {
    if (seenPaths.has(path)) continue
    const taskId = taskIdFromPath(path)
    if (!taskId) continue
    const remoteText = new TextDecoder('utf-8', { fatal: true }).decode(await client.getFile(path, remoteItem.sha))
    const remoteSnapshot = await decodeTaskFile(remoteText)
    if (remoteSnapshot.kind !== 'live' || remoteSnapshot.taskId !== taskId) continue
    await applyRemoteSnapshot(remoteSnapshot)
    await saveReplica({ taskId, baseSha: remoteItem.sha, base: remoteSnapshot, dirty: false, conflict: null })
    downloaded++
  }
  return { uploaded, downloaded, conflicts, message: conflicts ? '同步完成，但有便签需要人工确认' : '同步完成' }
}

async function applyRemoteSnapshot(snapshot: TaskSnapshot): Promise<void> {
  if (snapshot.kind === 'deleted') {
    await db.tasks.delete(snapshot.taskId)
    await db.progress.where('taskId').equals(snapshot.taskId).delete()
    return
  }
  await db.transaction('rw', db.tasks, db.progress, async () => {
    await db.tasks.put({ ...snapshot, progress: [] })
    await db.progress.where('taskId').equals(snapshot.taskId).delete()
    if (snapshot.progress.length) await db.progress.bulkPut(snapshot.progress.map(entry => ({ ...entry, taskId: snapshot.taskId })))
  })
}
