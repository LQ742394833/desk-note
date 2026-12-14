import { describe, expect, it } from 'vitest'
import { mergeSnapshots } from './index'
import { createPairingCode, parsePairingCode } from './gitee'

describe('三方合并', () => {
  const base = {
    kind: 'live' as const, taskId: 'task', title: '任务', body: '目标\n下单\n退款', createdAt: 1,
    createdDay: '2026-12-14', updatedAt: 1, completedAt: null, completedDay: null,
    progress: []
  }
  it('双方修改不同正文行时自动合并', () => {
    const result = mergeSnapshots(base, { ...base, body: '目标\n下单完成\n退款', updatedAt: 2 }, { ...base, body: '目标\n下单\n退款完成', updatedAt: 3 }, 'sha')
    expect(result.kind).toBe('merged')
    if (result.kind === 'merged' && result.snapshot.kind === 'live') expect(result.snapshot.body).toBe('目标\n下单完成\n退款完成')
  })
  it('双方修改同一正文行时进入人工冲突', () => {
    const result = mergeSnapshots(base, { ...base, body: '目标\n完成下单\n退款' }, { ...base, body: '目标\n下单完成\n退款' }, 'sha')
    expect(result.kind).toBe('conflict')
  })

  it('配对码只携带仓库目标并在过期后拒绝', () => {
    const now = 1797211800000
    const code = createPairingCode({ owner: 'LQ742394833', repo: 'desk-note', branch: 'main' }, now)
    expect(parsePairingCode(code, now + 1)).toEqual({ owner: 'LQ742394833', repo: 'desk-note', branch: 'main' })
    expect(() => parsePairingCode(code, now + 300000)).toThrow()
  })
})
