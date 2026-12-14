# Desk Note

Desk Note 是一个 Windows 桌面任务便签和 iPhone PWA。需求基线见 [需求规格说明书](docs/桌面便签需求规格说明书.md)，实施入口见 [总体技术方案与实施指南](docs/技术方案/00-总体技术方案与实施指南.md)。

## 工程结构

- `apps/desktop`：Tauri 2、Vue 3 和 Rust SQLite Windows 客户端。
- `apps/mobile`：Vue 3、Dexie 和 Service Worker iPhone PWA。
- `packages/types`：跨端类型定义。
- `packages/core`：日期、任务、每日视图和进度规则。
- `packages/markdown`：可读 Markdown 文件编码、解码和安全渲染。
- `packages/sync`：Gitee 适配器、配对码和三方合并。
- `packages/storage`：跨端本地存储契约。

## 本地开发

```powershell
pnpm install --ignore-scripts
pnpm --filter @desk-note/mobile dev
pnpm --filter @desk-note/mobile typecheck
pnpm --filter @desk-note/core test
pnpm --filter @desk-note/markdown test
pnpm --filter @desk-note/sync test
```

Windows 客户端需要 Visual Studio C++ Build Tools、Windows SDK、WebView2 和 Rust MSVC 工具链。运行 Tauri 前先完成桌面环境准备。

```powershell
pnpm --filter @desk-note/desktop tauri dev
```

Windows 发布工作流见 [GitHub Actions 发布流程](docs/技术方案/14-GitHub%20Actions发布流程.md)。工作流会在版本标签触发后构建 NSIS 安装包并创建 GitHub Release 草稿，发布前需要配置 Tauri 更新签名密钥。

## 凭据约束

Gitee Token 只在运行时输入。手机端使用 Web Crypto 加密后保存到 IndexedDB，Windows 端当前仅在本次运行内存中使用，后续接入 DPAPI 后再支持安全持久化。仓库、源码、日志和更新包中不得出现 Token、密码或签名私钥。

## 当前验证边界

共享领域规则、Markdown 文件格式、三方合并、配对码和 Vue 页面类型已完成局部检查。Gitee 实际跨域、Windows 桌面嵌入、Windows 安装包签名、iPhone 真机离线和自动更新需要在目标环境继续验收。
