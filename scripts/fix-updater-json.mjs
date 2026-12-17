/**
 * 修正 latest.json 中的下载地址。
 *
 * 问题背景：
 * tauri-action 生成的 latest.json 把 platforms.*.url 写成 GitHub API 资产接口：
 *   https://api.github.com/repos/<owner>/<repo>/releases/assets/<id>
 * 该接口必须带 Accept: application/octet-stream 才会返回二进制，
 * 且匿名调用受每小时 60 次的限流约束。客户端 updater 不带该头、也不带认证，
 * 结果是 HTTP 403 "API rate limit exceeded"，自动更新完全不可用。
 *
 * 处理方式：
 * 把上述地址改写为公开下载直链（不需要认证、不限流）：
 *   https://github.com/<owner>/<repo>/releases/download/<tag>/<assetName>
 *
 * 用法：
 *   node scripts/fix-updater-json.mjs
 *
 * 环境变量（GitHub Actions 自动提供）：
 *   GITHUB_TOKEN       具备 contents:write 权限的令牌
 *   GITHUB_REPOSITORY  owner/repo
 *   GITHUB_REF_NAME    tag 名（如 app-v1.0.0）
 */

import { readFileSync, writeFileSync, existsSync } from 'node:fs'

const token = process.env.GITHUB_TOKEN
const repository = process.env.GITHUB_REPOSITORY
const tag = process.env.GITHUB_REF_NAME

if (!token || !repository || !tag) {
  console.error('缺少环境变量：GITHUB_TOKEN / GITHUB_REPOSITORY / GITHUB_REF_NAME')
  process.exit(1)
}

const apiBase = 'https://api.github.com'
const headers = {
  Authorization: `Bearer ${token}`,
  Accept: 'application/vnd.github+json',
  'X-GitHub-Api-Version': '2022-11-28',
  'User-Agent': 'desk-note-fix-updater-json'
}

/** 统一封装 GitHub API 请求，非 2xx 直接抛出带响应体的错误，避免静默失败。 */
async function gh(path, init = {}) {
  const response = await fetch(`${apiBase}${path}`, {
    ...init,
    headers: { ...headers, ...(init.headers ?? {}) }
  })
  if (!response.ok) {
    throw new Error(`${init.method ?? 'GET'} ${path} -> ${response.status}: ${await response.text()}`)
  }
  return response.status === 204 ? null : response
}

/** 读取真实资产列表，用于把安装包文件名与 platform key 对应起来。 */
async function listAssetNames() {
  const response = await gh(`/repos/${repository}/releases/tags/${tag}`)
  const release = await response.json()
  return release.assets
    .filter(asset => asset.name !== 'latest.json' && !asset.name.endsWith('.sig'))
    .map(asset => asset.name)
}

/**
 * 为一个 platform key 选出对应的安装包文件名。
 *
 * 现状：Windows 只产出 NSIS 安装包一个文件，但 latest.json 同时列出了
 * windows-x86_64 与 windows-x86_64-nsis 两个 key。两者都指向同一个 exe。
 * 这里按扩展名优先级匹配，找不到就报错，不返回猜测值。
 */
function pickAssetName(platformKey, assetNames) {
  const exe = assetNames.find(name => name.endsWith('.exe'))
  const msi = assetNames.find(name => name.endsWith('.msi'))
  if (exe) return exe
  if (msi) return msi
  throw new Error(`platform ${platformKey} 找不到对应的安装包，现有资产：${assetNames.join(', ')}`)
}

/** 把 API 资产地址换成公开下载直链，已是直链则保持不变。 */
function rewriteUrl(platformKey, assetNames) {
  const assetName = pickAssetName(platformKey, assetNames)
  return `https://github.com/${repository}/releases/download/${tag}/${encodeURIComponent(assetName)}`
}

const localPath = process.argv[2] ?? 'latest.json'
if (!existsSync(localPath)) {
  console.error(`找不到 ${localPath}，tauri-action 未生成更新清单`)
  process.exit(1)
}

const manifest = JSON.parse(readFileSync(localPath, 'utf8'))
const assetNames = await listAssetNames()

if (!manifest.platforms || Object.keys(manifest.platforms).length === 0) {
  throw new Error('latest.json 中没有 platforms 字段')
}

let changed = 0
for (const platformKey of Object.keys(manifest.platforms)) {
  const before = manifest.platforms[platformKey].url
  const after = rewriteUrl(platformKey, assetNames)
  if (before !== after) changed += 1
  manifest.platforms[platformKey].url = after
  console.log(`${platformKey}\n  旧: ${before}\n  新: ${after}`)
}

writeFileSync(localPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
console.log(`已改写 ${changed} 个下载地址，写回 ${localPath}`)

// 删除 Release 上原有的 latest.json，避免新旧两个同名资产并存
const release = await (await gh(`/repos/${repository}/releases/tags/${tag}`)).json()
const stale = release.assets.filter(asset => asset.name === 'latest.json')
for (const asset of stale) {
  await gh(`/repos/${repository}/releases/assets/${asset.id}`, { method: 'DELETE' })
  console.log(`已删除旧资产 ${asset.name} (id=${asset.id})`)
}

// 重新上传修正后的清单
const uploadUrl = `https://uploads.github.com/repos/${repository}/releases/${release.id}/assets?name=latest.json`
const body = readFileSync(localPath)
const upload = await fetch(uploadUrl, {
  method: 'POST',
  headers: {
    ...headers,
    'Content-Type': 'application/json',
    'Content-Length': String(body.length)
  },
  body
})
if (!upload.ok) {
  throw new Error(`上传 latest.json 失败 ${upload.status}: ${await upload.text()}`)
}
console.log('latest.json 已重新上传')