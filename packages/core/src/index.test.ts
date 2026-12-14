import { describe, expect, it } from 'vitest'
import { appendProgress, buildDailyView, classifyDailyTask, completeTask, createTask, editTask, formatLocalDay } from './index'

describe('任务领域规则', () => {
  it('默认标题使用本地日期且后续编辑不重置标题', () => {
    const created = createTask(new Date(2026, 11, 14, 9, 30))
    expect(created.title).toBe('2026-12-14')
    expect(editTask(created, '接口联调', '正文', created.createdAt + 1000).title).toBe('接口联调')
    expect(formatLocalDay(new Date(2026, 11, 14))).toBe('2026-12-14')
  })

  it('未完成任务第二天延续，同日完成进入完成区', () => {
    const task = createTask(new Date(2026, 11, 14, 9))
    expect(classifyDailyTask(task, '2026-12-15')).toBe('carried')
    const done = completeTask(task, new Date(2026, 11, 15, 18))
    const view = buildDailyView([done], '2026-12-15')
    expect(view.done).toHaveLength(1)
    expect(view.new).toHaveLength(0)
  })

  it('进度重试不重复追加', () => {
    const task = createTask(new Date(2026, 11, 14))
    const entry = { entryId: '00000000-0000-4000-8000-000000000001', recordedAt: 1, workDay: '2026-12-14', text: '完成接口联调' }
    const once = appendProgress(task, entry, 2)
    const twice = appendProgress(once, entry, 3)
    expect(twice.progress).toHaveLength(1)
    expect(twice.updatedAt).toBe(2)
  })
})
