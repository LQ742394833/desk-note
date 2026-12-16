import { describe, expect, it } from 'vitest'
import { decodeTaskFile, encodeTaskFile, renderSafeMarkdown, serializeSafeMarkdown } from './index'

describe('Markdown 文件格式', () => {
  it('正文包含旧版工作进度标题时仍能恢复正文并丢弃进度', async () => {
    const task = {
      kind: 'live' as const,
      taskId: '00000000-0000-4000-8000-000000000001',
      title: '支付接口联调',
      body: '## 工作进度\n\n正文中的标题不能截断。',
      createdAt: 1797211800000,
      createdDay: '2026-12-14',
      updatedAt: 1797211801000,
      completedAt: null,
      completedDay: null
    }
    const encoded = await encodeTaskFile(task)
    const legacy = `${encoded}\n\n## 工作进度\n\n- 2026-12-14 完成接口联调\n`
    const decoded = await decodeTaskFile(legacy)
    expect(decoded).toEqual(task)
  })

  it('拒绝被修改过正文的文件', async () => {
    const task = {
      kind: 'live' as const,
      taskId: '00000000-0000-4000-8000-000000000001',
      title: '2026-12-14', body: '', createdAt: 1, createdDay: '2026-12-14', updatedAt: 1,
      completedAt: null, completedDay: null
    }
    const encoded = await encodeTaskFile(task)
    await expect(decodeTaskFile(encoded.replace('## 便签正文', '## 便签正文修改'))).rejects.toThrow()
  })

  it('安全渲染有序和无序列表并转义 HTML', () => {
    expect(renderSafeMarkdown('1. 第一项\n2. 第二项\n\n- 备注')).toBe('<ol><li>第一项</li><li>第二项</li></ol><ul><li>备注</li></ul>')
    expect(renderSafeMarkdown('<script>alert(1)</script>')).toBe('<p>&lt;script&gt;alert(1)&lt;/script&gt;</p>')
  })

  it('将编辑面板中的基础块序列化回 Markdown', () => {
    const root = {
      childNodes: [
        { nodeType: 1, tagName: 'H2', textContent: '今日重点' },
        { nodeType: 1, tagName: 'OL', textContent: '第一项第二项', children: [
          { tagName: 'LI', textContent: '第一项' },
          { tagName: 'LI', textContent: '第二项' }
        ] },
        { nodeType: 1, tagName: 'P', textContent: '补充说明' }
      ]
    } as unknown as HTMLElement
    expect(serializeSafeMarkdown(root)).toBe('## 今日重点\n\n1. 第一项\n2. 第二项\n\n补充说明')
  })
})
