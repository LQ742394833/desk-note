import type { ConflictRecord, LiveTask, ProgressEntry, TaskSnapshot } from '@desk-note/types'

export type MergeResult = { kind: 'merged'; snapshot: TaskSnapshot } | { kind: 'conflict'; conflict: ConflictRecord }

/** 以共同版本为基线合并任务，无法安全判断的字段保留冲突供用户确认。 */
export function mergeSnapshots(base: TaskSnapshot | null, local: TaskSnapshot, remote: TaskSnapshot, remoteSha: string): MergeResult {
  if (local.kind === 'deleted' && remote.kind === 'deleted') {
    return { kind: 'merged', snapshot: { kind: 'deleted', taskId: local.taskId, deletedAt: Math.min(local.deletedAt, remote.deletedAt) } }
  }
  if (local.kind === 'deleted' || remote.kind === 'deleted') {
    if (base && sameSnapshot(local, base)) return { kind: 'merged', snapshot: remote }
    if (base && sameSnapshot(remote, base)) return { kind: 'merged', snapshot: local }
    return { kind: 'conflict', conflict: { base, local, remote, remoteSha } }
  }
  if (base && local.kind === 'live' && remote.kind === 'live' && base.kind === 'live') {
    const title = mergeScalar(base.title, local.title, remote.title)
    const body = mergeLines(base.body, local.body, remote.body)
    const completedAt = mergeScalar(base.completedAt, local.completedAt, remote.completedAt)
    const completedDay = mergeScalar(base.completedDay, local.completedDay, remote.completedDay)
    if (title.kind === 'conflict' || body.kind === 'conflict' || completedAt.kind === 'conflict' || completedDay.kind === 'conflict') {
      return { kind: 'conflict', conflict: { base, local, remote, remoteSha } }
    }
    return {
      kind: 'merged',
      snapshot: {
        ...local,
        title: title.value,
        body: body.value,
        completedAt: completedAt.value as number | null,
        completedDay: completedDay.value as string | null,
        updatedAt: Math.max(local.updatedAt, remote.updatedAt),
        progress: mergeProgress(local.progress, remote.progress)
      }
    }
  }
  if (sameSnapshot(local, remote)) return { kind: 'merged', snapshot: local }
  return { kind: 'conflict', conflict: { base, local, remote, remoteSha } }
}

function mergeScalar<T>(base: T, local: T, remote: T): { kind: 'value'; value: T } | { kind: 'conflict' } {
  if (local === remote) return { kind: 'value', value: local }
  if (local === base) return { kind: 'value', value: remote }
  if (remote === base) return { kind: 'value', value: local }
  return { kind: 'conflict' }
}

function mergeLines(base: string, local: string, remote: string): { kind: 'value'; value: string } | { kind: 'conflict' } {
  if (local === remote) return { kind: 'value', value: local }
  if (local === base) return { kind: 'value', value: remote }
  if (remote === base) return { kind: 'value', value: local }
  const baseLines = base.split('\n')
  const localLines = local.split('\n')
  const remoteLines = remote.split('\n')
  if (localLines.length === baseLines.length && remoteLines.length === baseLines.length) {
    const merged = baseLines.map((line, index) => {
      const l = mergeScalar(baseLines[index], localLines[index], remoteLines[index])
      return l.kind === 'value' ? l.value : null
    })
    return merged.every(line => line !== null) ? { kind: 'value', value: merged.join('\n') } : { kind: 'conflict' }
  }
  return { kind: 'conflict' }
}

function mergeProgress(local: ProgressEntry[], remote: ProgressEntry[]): ProgressEntry[] {
  const result = new Map<string, ProgressEntry>()
  for (const entry of [...local, ...remote]) {
    const previous = result.get(entry.entryId)
    if (!previous) result.set(entry.entryId, entry)
    else if (JSON.stringify(previous) !== JSON.stringify(entry)) throw new Error('相同进度标识内容不同，不能自动合并')
  }
  return [...result.values()].sort((left, right) => left.recordedAt - right.recordedAt || left.entryId.localeCompare(right.entryId))
}

function sameSnapshot(left: TaskSnapshot, right: TaskSnapshot): boolean {
  return JSON.stringify(left) === JSON.stringify(right)
}

export * from './gitee'
