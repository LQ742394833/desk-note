import { describe, expect, it } from 'vitest'
import { decodeTaskFile, encodeTaskFile } from './index'

describe('Markdown 文件格式', () => {
  it('正文包含工作进度标题时仍能逐字节恢复', async () => {
    const task = {
      kind: 'live' as const,
      taskId: '00000000-0000-4000-8000-000000000001',
      title: '支付接口联调',
      body: '## 工作进度\n\n正文中的标题不能截断。',
      createdAt: 1797211800000,
      createdDay: '2026-12-14',
      updatedAt: 1797211801000,
      completedAt: null,
      completedDay: null,
      progress: [{ entryId: '00000000-0000-4000-8000-000000000002', recordedAt: 1, workDay: '2026-12-14', text: '完成接口联调' }]
    }
    const encoded = await encodeTaskFile(task)
    const decoded = await decodeTaskFile(encoded)
    expect(decoded).toEqual(task)
  })

  it('拒绝被修改过正文的文件', async () => {
    const task = {
      kind: 'live' as const,
      taskId: '00000000-0000-4000-8000-000000000001',
      title: '2026-12-14', body: '', createdAt: 1, createdDay: '2026-12-14', updatedAt: 1,
      completedAt: null, completedDay: null, progress: []
    }
    const encoded = await encodeTaskFile(task)
    await expect(decodeTaskFile(encoded.replace('## 便签正文', '## 便签正文修改'))).rejects.toThrow()
  })
})
