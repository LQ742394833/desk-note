import type { RepoTarget } from '@desk-note/types'

/** Gitee 文件响应的最小字段。所有令牌只在实例内存中短暂使用。 */
export interface GiteeFileResult {
  path: string
  sha: string
  content?: string
}

export interface GiteeTreeItem { path: string; type: 'blob' | 'tree'; sha: string }
export interface GiteeTreeResult { sha: string; truncated: boolean; tree: GiteeTreeItem[] }

/** 受限的 Gitee V5 适配器，只根据固定目标拼接请求。 */
export class GiteeClient {
  private readonly baseUrl = 'https://gitee.com/api/v5'

  constructor(private readonly target: RepoTarget, private readonly token: string) {
    if (!token.trim()) throw new Error('Gitee Token 不能为空')
    if (!target.owner || !target.repo || !target.branch) throw new Error('仓库目标不完整')
  }

  async getTree(): Promise<GiteeTreeResult> {
    return this.request<GiteeTreeResult>(`/repos/${this.segment(this.target.owner)}/${this.segment(this.target.repo)}/git/trees/${this.segment(this.target.branch)}?recursive=1`)
  }

  async getFile(path: string, sha: string): Promise<Uint8Array> {
    const result = await this.request<{ content: string; encoding: string; sha: string }>(`/repos/${this.segment(this.target.owner)}/${this.segment(this.target.repo)}/git/blobs/${this.segment(sha)}`)
    if (result.encoding !== 'base64') throw new Error('Gitee Blob 编码不是 Base64')
    return decodeBase64(result.content.replaceAll('\n', ''))
  }

  async createFile(path: string, base64Content: string, message: string): Promise<GiteeFileResult> {
    return this.writeFile('POST', path, base64Content, message)
  }

  async replaceFile(path: string, sha: string, base64Content: string, message: string): Promise<GiteeFileResult> {
    return this.writeFile('PUT', path, base64Content, message, sha)
  }

  private async writeFile(method: 'POST' | 'PUT', path: string, base64Content: string, message: string, sha?: string): Promise<GiteeFileResult> {
    const payload: Record<string, string> = { branch: this.target.branch, content: base64Content, message }
    if (sha) payload.sha = sha
    const response = await this.request<{ content?: { path?: string; sha?: string }; path?: string; sha?: string }>(`/repos/${this.segment(this.target.owner)}/${this.segment(this.target.repo)}/contents/${this.path(path)}`, { method, body: JSON.stringify(payload) })
    const resultPath = response.content?.path ?? response.path
    const resultSha = response.content?.sha ?? response.sha
    if (!resultPath || !resultSha) throw new Error('Gitee 写入响应缺少文件版本')
    return { path: resultPath, sha: resultSha }
  }

  private async request<T>(path: string, init: RequestInit = {}): Promise<T> {
    const response = await fetch(`${this.baseUrl}${path}`, {
      ...init,
      headers: { Accept: 'application/json', 'Content-Type': 'application/json', Authorization: `token ${this.token}`, ...(init.headers ?? {}) },
      redirect: 'error'
    })
    if (!response.ok) throw new Error(`Gitee 请求失败（${response.status}）`)
    return await response.json() as T
  }

  private segment(value: string): string {
    if (!value || value === '.' || value === '..' || value.includes('/') || value.includes('\\')) throw new Error('Gitee 路径片段无效')
    return encodeURIComponent(value)
  }

  private path(value: string): string {
    const parts = value.split('/')
    if (parts.some(part => !part || part === '.' || part === '..' || part.includes('\\'))) throw new Error('Gitee 文件路径无效')
    return parts.map(part => encodeURIComponent(part)).join('/')
  }
}

/** 生成不包含 Token 的短期配对码，扫码后仍需用户确认目标并输入设备自己的授权。 */
export function createPairingCode(target: RepoTarget, nowMs: number, durationMs = 300000): string {
  if (!Number.isSafeInteger(nowMs) || durationMs !== 300000) throw new Error('配对时间参数无效')
  const payload = { v: 1, type: 'desk-note-repository', target, issuedAt: nowMs, expiresAt: nowMs + durationMs, nonce: crypto.randomUUID() }
  return encodeBase64Url(JSON.stringify(payload))
}

/** 严格解析配对码，拒绝多余字段、错误版本、过期时间和任意 URL。 */
export function parsePairingCode(code: string, nowMs: number): RepoTarget {
  if (!Number.isSafeInteger(nowMs)) throw new Error('当前时间无效')
  const payload = JSON.parse(decodeBase64Url(code)) as Record<string, unknown>
  const keys = Object.keys(payload).sort().join(',')
  if (keys !== 'expiresAt,issuedAt,nonce,target,type,v' || payload.v !== 1 || payload.type !== 'desk-note-repository') throw new Error('配对码格式无效')
  if (typeof payload.issuedAt !== 'number' || typeof payload.expiresAt !== 'number' || payload.expiresAt - payload.issuedAt !== 300000 || payload.issuedAt > nowMs || nowMs >= payload.expiresAt) throw new Error('配对码已过期')
  const target = payload.target
  if (!target || typeof target !== 'object') throw new Error('配对目标无效')
  const repoTarget = target as Record<string, unknown>
  if (typeof repoTarget.owner !== 'string' || typeof repoTarget.repo !== 'string' || typeof repoTarget.branch !== 'string') throw new Error('配对目标字段无效')
  return { owner: repoTarget.owner, repo: repoTarget.repo, branch: repoTarget.branch }
}

function encodeBase64Url(value: string): string {
  const bytes = new TextEncoder().encode(value)
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '')
}

function decodeBase64Url(value: string): string {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) throw new Error('配对码编码无效')
  const padded = value.replaceAll('-', '+').replaceAll('_', '/') + '='.repeat((4 - value.length % 4) % 4)
  const binary = atob(padded)
  return new TextDecoder('utf-8', { fatal: true }).decode(Uint8Array.from(binary, char => char.charCodeAt(0)))
}

function decodeBase64(value: string): Uint8Array {
  const binary = atob(value)
  return Uint8Array.from(binary, char => char.charCodeAt(0))
}
