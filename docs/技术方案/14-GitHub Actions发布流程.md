# 14 GitHub Actions 发布流程

## 1. 发布职责

GitHub 只负责代码、Windows 构建产物和应用更新文件；便签数据仍然保存到用户指定的 Gitee 私有仓库。GitHub Actions 在 `windows-latest` 上执行 Tauri 构建，GitHub Release 保存安装包、签名文件和 `latest.json`。

本项目的 Windows 工程位于 `apps/desktop`，工作流通过 `projectPath` 指定该目录。移动端 PWA 不进入 Windows 安装包发布流程。

## 2. 工作流文件

工作流位置：`.github/workflows/release-windows.yml`

触发方式：

- 推送形如 `app-v*` 的版本标签。
- 在 GitHub Actions 页面手动执行 `workflow_dispatch`。

每次执行依次完成 pnpm 依赖安装、TypeScript 类型检查、单元测试、桌面前端构建、Tauri NSIS 打包和 GitHub Release 草稿创建。当前 `tauri.conf.json` 只配置了 NSIS 目标。

## 3. 一次性配置

### 3.1 生成 Tauri 更新签名

在本机生成一次签名密钥，私钥放在仓库之外：

```powershell
Set-Location -LiteralPath 'D:\workspace\desk-note\apps\desktop'
$keyPath = Join-Path $env:USERPROFILE '.tauri\desk-note.key'
pnpm.cmd tauri signer generate -w $keyPath
```

将生成的公钥内容写入 `apps/desktop/src-tauri/tauri.conf.json` 的 `plugins.updater.pubkey`。私钥和私钥密码不能提交到 Git，也不能写入工作流文件。

### 3.2 配置 GitHub Secrets

在仓库 `Settings → Secrets and variables → Actions` 中新增：

| Secret | 内容 |
| --- | --- |
| `TAURI_SIGNING_PRIVATE_KEY` | Tauri 更新签名私钥的完整内容（多行文本） |
| `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` | 私钥密码；无密码时为空 |

工作流使用 GitHub 自动提供的 `GITHUB_TOKEN` 创建 Release，不需要个人 PAT。仓库 `Settings → Actions → General → Workflow permissions` 需要允许工作流读写仓库内容。

## 4. 发布一个版本

1. 修改 `apps/desktop/src-tauri/tauri.conf.json` 的 `version`，并同步 `apps/desktop/package.json` 与 `apps/desktop/src-tauri/Cargo.toml` 的版本。
2. 确认更新公钥仍与签名私钥匹配。
3. 提交并推送版本标签，例如：

```powershell
Set-Location -LiteralPath 'D:\workspace\desk-note'
git.exe add apps/desktop/src-tauri/tauri.conf.json apps/desktop/package.json apps/desktop/src-tauri/Cargo.toml
git.exe commit -m 'release: 发布 Desk Note 0.2.1'
git.exe tag app-v0.2.1
git.exe push origin master
git.exe push origin app-v0.2.1
```

4. 在 Actions 页面等待工作流完成。
5. 在 Releases 页面核对安装包、`.sig` 和 `latest.json`，确认无误后发布草稿 Release。
6. 发布后，客户端通过 `https://github.com/LQ742394833/desk-note/releases/latest/download/latest.json` 检查更新。

## 5. 安全与故障边界

- 不要把 Gitee Token、GitHub PAT、Tauri 私钥或私钥密码写入源码、`.env`、工作流或 Release 附件。
- GitHub 仓库为私有时，客户端匿名访问 Release 更新文件可能失败。若不准备在客户端增加 GitHub 鉴权，发布仓库应设为公开；便签数据仍可保持在 Gitee 私有仓库。
- 草稿 Release 的附件不能作为正式更新入口，必须人工核对后发布。
- `latest.json` 缺失、签名不匹配或版本号未递增时，客户端必须显示失败原因，不应提示“已是最新版本”。
- Windows 代码签名证书属于安装包信任链，和 Tauri 更新签名是两套密钥。没有代码签名证书仍可生成安装包，但可能出现 SmartScreen 警告。

## 6. 本地回退

GitHub Actions 失败时，可在安装了 Visual Studio C++ Build Tools、Windows SDK、Rust MSVC 工具链和 WebView2 的 Windows 机器执行：

```powershell
Set-Location -LiteralPath 'D:\workspace\desk-note\apps\desktop'
pnpm.cmd build
pnpm.cmd tauri build
```

产物位于 `apps/desktop/src-tauri/target/release/bundle/nsis/`。
