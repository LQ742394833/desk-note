# 07 Markdown 编辑与文件格式设计

[回到实施指南](./00-总体技术方案与实施指南.md)

## 1. 从编辑到阅读

编辑区用原生多行文本域加“编辑 / 阅读”切换。理由是 FR-018 要求精确保留 Markdown，双端需兼顾中文输入法、代码块与 iPhone 选区。首版不将富文本编辑器的 HTML 往返转换作为正文来源。桌面可同时放置预览，手机用同一草稿切换。

- 唯一可保存的正文是 `body`。编辑器输入时以 LF 为本机新增换行的约定。载入的正文未经用户修改时保留原字节，不能因打开预览、改标题、编辑进度而发生换行转换。若浏览器控件归一化换行，需保持独立的原始字符串和是否改过正文的标记。
- 按第 03 章上限处理中文组合输入、选中替换、表情和粘贴。输入过程中显示已用/总量，超限阻止新增并告知。不能在预览时截短正文。
- [markdown-it](https://github.com/markdown-it/markdown-it) 显式关闭原生 HTML、自动识别链接及排版替换。关闭图片规则，禁止无意请求外站资源。允许段落、标题、列表、引用、链接、行内及围栏代码、强调与表格。复选标记属于文本，不能调用完成接口。
- 渲染结果经 [DOMPurify](https://github.com/cure53/DOMPurify) 显式允许常用文本结构标签。仅放行链接所需的 href、title，链接限经 URL 解析验证的 https 地址，禁止事件属性、样式、表单、嵌入对象和任意协议。渲染后不再拼接 HTML。桌面外链经用户确认交由系统打开或仅提供复制，禁止原窗口导航。纯文本标题、进度直接使用 Vue 文本绑定。

## 2. 文件布局与数据权威

专用分支中每项任务对应 `notes/v1/{taskId前两位}/{taskId}.md`，例如 `notes/v1/00/00000000-0000-4000-8000-000000000001.md`。按 UUID 前两位分目录。文件路径终身不变。首行是 HTML 注释包裹的 Base64 元数据，后面是可读标题、状态、原文和时间轴。元数据不复制整篇正文。

| 顺序 | 规范 |
| --- | --- |
| 1 | 行首固定为 `<!--desk-note-v1:`，拼接规范 JSON 的标准 Base64（含必要填充，不折行），再加 `-->` 和一个 LF。整个文件严格 UTF-8，无 BOM。 |
| 2 | 生成前缀。从一级标题到 `## 便签正文` 之后的空行。格式与下面样例一致。创建、完成均显示保存的工作日期。未完成时状态写“未完成”且省略完成日这一行。 |
| 3 | 写入用户的原始正文字节，允许为空。读取长度只取元数据的 `bodyBytes`。 |
| 4 | 两个 LF 后写 `## 工作进度`、两个 LF。按记录时间、标识升序，每条写成 `- 工作日期 空格 内容` 并以 LF 结束，零条写 `暂无进度` 和一个 LF。 |

标题与进度的展示转义规则固定为先将 `&`、`<`、`>` 替换成 HTML 字符实体，再对反斜线、反引号、星号、下划线、方括号、井号和竖线逐字符加反斜线。进度内换行用 LF 后接两个空格续行。严格区分系统生成的展示段和原文。未闭合代码块会影响外站预览样式，应用仍按字节边界恢复源文。

### 元数据字段顺序

固定对象字段顺序，禁用按系统区域设置排序。以 `JSON.stringify` 紧凑序列化，不写缩进、浮点时间或多余键。时间为毫秒整数。`progress` 中的 taskId 从外层恢复，同一 entryId 不得重复。下面三段是同一个测试样本。

```json
{
  "v": 1,
  "kind": "live",
  "taskId": "00000000-0000-4000-8000-000000000001",
  "title": "支付接口联调",
  "createdAt": 1797211800000,
  "createdDay": "2026-12-14",
  "updatedAt": 1797322800000,
  "completedAt": 1797322800000,
  "completedDay": "2026-12-15",
  "progress": [
    {
      "entryId": "00000000-0000-4000-8000-000000000002",
      "recordedAt": 1797322200000,
      "workDay": "2026-12-15",
      "text": "退款测试通过"
    }
  ],
  "bodyBytes": 32,
  "bodyHash": "11cd1a4aaf605e56c59e3db6b50ab7ee9a8beb88590fff91c1e9c0b283ed04c4"
}
```

### 可直接用于互操作测试的完整文件

复制围栏内全部行，保留最后一个 LF。例子中的用户正文有一个与系统完全同名的标题。编辑器取出的内容只能是那 32 个字节。

```markdown
<!--desk-note-v1:eyJ2IjoxLCJraW5kIjoibGl2ZSIsInRhc2tJZCI6IjAwMDAwMDAwLTAwMDAtNDAwMC04MDAwLTAwMDAwMDAwMDAwMSIsInRpdGxlIjoi5pSv5LuY5o6l5Y+j6IGU6LCDIiwiY3JlYXRlZEF0IjoxNzk3MjExODAwMDAwLCJjcmVhdGVkRGF5IjoiMjAyNi0xMi0xNCIsInVwZGF0ZWRBdCI6MTc5NzMyMjgwMDAwMCwiY29tcGxldGVkQXQiOjE3OTczMjI4MDAwMDAsImNvbXBsZXRlZERheSI6IjIwMjYtMTItMTUiLCJwcm9ncmVzcyI6W3siZW50cnlJZCI6IjAwMDAwMDAwLTAwMDAtNDAwMC04MDAwLTAwMDAwMDAwMDAwMiIsInJlY29yZGVkQXQiOjE3OTczMjIyMDAwMDAsIndvcmtEYXkiOiIyMDI2LTEyLTE1IiwidGV4dCI6IumAgOasvua1i+ivlemAmui/hyJ9XSwiYm9keUJ5dGVzIjozMiwiYm9keUhhc2giOiIxMWNkMWE0YWFmNjA1ZTU2YzU5ZTNkYjZiNTBhYjdlZTlhOGJlYjg4NTkwZmZmOTFjMWU5YzBiMjgzZWQwNGM0In0=-->
# 支付接口联调

- 创建日 2026-12-14
- 状态 已完成
- 完成日 2026-12-15

## 便签正文

## 工作进度

这是正文。

## 工作进度

- 2026-12-15 退款测试通过
```

### 解码后的正文与进度数量

```json
{"body":"## 工作进度\n\n这是正文。","progressCount":1}
```

### 删除记录

删除以同一路径的版本更新传播，首行仍使用同样的注释包装，JSON 按以下顺序编码。首行后只写 `# 已删除`、两个 LF、任务标识及一个 LF。不得带原正文、标题或进度。不向线上发送物理删除请求。旧 Git 提交仍可能保留历史内容。

```json
{"v":1,"kind":"deleted","taskId":"00000000-0000-4000-8000-000000000001","deletedAt":1797322800000}
```

## 3. 编解码步骤

1. 校验业务快照。把进度按 `recordedAt` 数值升序、`entryId` 字典序排列。用 `TextEncoder` 生成正文字节，计算长度和 SHA-256 小写十六进制值。摘要用于发现意外变更，不能证明提交者身份。
2. 根据上表生成版本 1 元数据和前后缀，拼接原始字节。送往 Gitee 时再把**整个文件**单独做一次标准 Base64，区分 API 传输编码与文件首行编码。大文件分块处理，避免对多字节字符直接调用 `btoa`。
3. 读取时先检查外层传输大小、编码及路径。只解析首行注释，拒绝未知版本或缺失字段。校验 taskId 与路径、数据类型、日期、哈希格式、同一标识及长度约束。以元数据重新生成展示前缀并逐字节比较。
4. 在前缀后精确取 `bodyBytes` 个字节，检查界限并验证摘要。用严格 UTF-8 解码，禁止替换无效字节。余下部分与重新生成的时间轴逐字节比较。删除记录只校验其专用格式。
5. 整个快照再次编码必须与读取的原文件相同。失败返回 `REMOTE_INVALID`，保存路径和版本供人工核对，保留原文件及本机内容。禁止按标题拆分、修复后自动写回或把坏文件当作空任务。
6. 编码后文件体积和 Base64 请求体积均要与 P0 测得的允许值比较。单任务进度累计超量时保留本地记录，标出无法同步的原因。容量上限未核实前禁止承诺无限进度或擅自裁剪。

## 4. 验收向量

| 输入 | 必须验证 |
| --- | --- |
| 上面的完整文件 | bodyBytes=32，SHA-256 与样例相同。读取一条进度，重复编码输出完全相同。 |
| 空正文、末尾有三个空行、含表情或多行代码 | 比较原始字节与回读字节，不能 trim，标题改名不得重置正文。 |
| 正文包含注释标记、多个同名标题、伪造时间轴 | 元数据仅从第一行获取。相同内容在正文部分仅作用户文本。 |
| 改动一个字节、替换路径、重复 entryId 或添加未知版本 | 单项报错，其他任务继续。 |
| 用户输入原生 HTML、外部图片和不允许的链接 | 保留原文，预览不产生执行、外部加载或原生调用。 |

与 [08-Gitee数据同步与冲突处理设计](./08-Gitee数据同步与冲突处理设计.md) 联调前，先让编解码器独立跑过上述样本。版本变化必须新增解码分支和迁移说明，旧端遇到新格式停止处理该文件。
