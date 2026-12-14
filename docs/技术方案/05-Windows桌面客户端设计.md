# 05 Windows 桌面客户端设计

[回到实施指南](./00-总体技术方案与实施指南.md)

本章落实[需求规格 V1.2](../桌面便签需求规格说明书.md#interaction) 的 FR-001、FR-003、FR-004、FR-019、FR-020，并与第 12 章共同落实 FR-021、FR-022。**登录策略选任务，固定模式选窗口层级，二者独立。** 甲置顶、乙嵌入桌面时，普通办公窗口应能遮住乙，按 `Win+D` 后应能直接在乙中输入中文并保存。

**桌面嵌入仍待实测。** 以下是待实施的设计和验收步骤。微软公开接口支持取桌面视图、重设父窗口和改变层级，但跨进程挂接 Tauri 窗口后能否同时保持输入、渲染及“显示桌面”行为，须先用原型验证。具体依赖版本由第 01 章统一锁定。

## 1. 进程、窗口和权限

| 所属位置 | 职责与约束 |
| --- | --- |
| `apps/desktop` 的 `main` | 承载工作台、配置及唯一的 TypeScript 同步协调者。关闭工作台时隐藏，保持协调者运行。 |
| `apps/desktop` 的 `note-{taskId}` | 每个任务最多一个独立窗口。复用工作台的编辑器、进度及完成操作。只加载本地应用资源，按标识读取任务，不直接接触仓库凭据。 |
| `apps/desktop/src-tauri` | 单个 Rust 应用主进程持有 SQLite 和原生窗口表，处理任务写入、托盘、登录注册及窗口层级。WebView2 的浏览器和渲染子进程不计作应用重复启动，见[微软进程模型][process]。 |

先注册 [Tauri 单实例插件][single]，再初始化数据库、托盘和窗口。手动启动显示工作台，登录启动先隐藏工作台。收到第二次手动启动请求时，已有实例依次执行 `show()`、`unminimize()`、`set_focus()`。启动尚未完成时记下一次唤回请求。重复登录启动不再打开一批窗口。只识别固定参数 `--from-autostart`，不把参数或工作目录当作命令、文件或网页地址。

启用 `tray-icon`，用 [TrayIconBuilder][tray] 提供“打开工作台”“立即同步”“退出”。收到主窗 [CloseRequested][event] 时调用 [prevent_close()][prevent] 和 [hide()][window]。托盘创建失败时显示工作台和错误，禁止把最后的管理入口隐藏。退出时停止接收新操作，确认各编辑器已保存，再停止定时器、注销网络通知、释放窗口和数据库。保存失败则保留输入，阻止此次主动退出。待上传记录留在本机，下次启动继续处理。

### 命令边界

按 [Tauri 权限机制][acl] 在构建时用 `AppManifest::commands` 显式声明自定义命令，再按窗口授予能力。Rust 以调用方真实标签核对任务归属，禁止前端传入原生句柄、启动路径或任意窗口标签。禁用远程页面的原生命令访问。

| 命令及参数 | 调用方 | 成功结果 |
| --- | --- | --- |
| `open_note({taskId})` | 工作台 | 读取任务并按本机模式打开或复用，返回 `{taskId,mode}` |
| `set_note_mode({taskId,mode})` | 工作台或该任务便签 | 切换为 `desktop` 或 `topmost`，核验并保存后返回 `{taskId,mode}` |
| `close_note({taskId})` | 工作台或该任务便签 | 收起窗口，返回 `void`，保留任务、固定模式和启动名单 |
| `get_startup_settings()` | 工作台 | 返回当前启动设置和检查结果 |
| `set_startup_settings({autoStart,policy,selectedTaskIds})` | 工作台 | 保存后重新读取，返回与查询相同的结果 |

启动设置返回 `{autoStart,policy,selectedTaskIds,registered,invalidTaskIds}`。前两项为自启意愿和显示策略，后面依次为保留的指定名单、系统启动项是否匹配、名单中已失效的任务标识。查询失败须返回错误，不能把读取失败解释为未注册。

## 2. 窗口生命周期和本地写入

```mermaid
stateDiagram-v2
    state "已收起" as Closed
    state "准备中" as Opening
    state "桌面嵌入" as Desktop
    state "窗口置顶" as Topmost
    state "异常待处理" as Failed
    [*] --> Closed
    Closed --> Opening : 校验任务并占用标签
    Opening --> Desktop : 桌面挂接核验通过
    Opening --> Topmost : 顶层核验通过
    Desktop --> Topmost : 解除挂接并置顶成功
    Topmost --> Desktop : 取消置顶并挂接成功
    Desktop --> Closed : 保存后收起
    Topmost --> Closed : 保存后收起
    Opening --> Failed : 创建或挂接失败
    Desktop --> Failed : 宿主丢失或恢复失败
    Topmost --> Failed : 恢复失败
    Failed --> Opening : 用户重试并重新校验
```

1. Rust 按 `taskId` 串行处理打开、切换和收起。创建中收到重复打开请求时共享该次结果。使用异步命令或独立线程调用 [WebviewWindowBuilder][builder]，先以 `visible(false)`、`focused(false)` 构建。Windows 同步命令和事件回调内直接创建窗口有死锁风险。原生变更经 [run_on_main_thread][ui] 回到窗口线程，核验模式后显示。调用方异步等待实际结果，期间不占用数据库事务或窗口表全局锁。
2. 两处编辑均带读取时的版本提交。Rust 在同一事务写入业务变更与待同步记录，提交后用 [emit_to][emit] 向工作台和对应便签发送 `task-changed`，仅含 `{taskId,rev}`。接收方按版本重读。若有未保存输入，保留草稿并提示核对。通知失败记录为刷新异常，不能重做已提交的追加操作。重开或恢复焦点后重新核对版本。
3. 收起前由目标编辑器完成本地保存，再隐藏并释放窗口资源。原生关闭请求同样先拦截，避免销毁未保存草稿。任务已确认删除时停止编辑并撤下窗口，遇到未决删除冲突先保留内容。关闭事件与重开请求按实例代次区分，旧回调不得移除新窗口。

**隐藏期间的同步。** [Tauri 源码][throttle]标注 Windows 不支持配置后台节流策略。建议 Rust 以 300 秒为初始检查间隔，结合[网络接口变化通知][network]及托盘操作，仅向 `main` 发送 `sync-requested`，载荷 `{reason}` 分别取 `timer`、`online`、`manual`。网络变化只触发检查。工作台在监听就绪后主动检查一次，将保存、唤回和上述信号合并为单路同步。退出时在回调外[注销通知][cancel]。须验证隐藏期间的补传，不能仅凭原生事件已发送判定同步成功。

## 3. 固定模式的原生验证方案

通过 [WebviewWindow::hwnd()][window] 获取本应用窗口。切换前暂存原父窗口、样式、扩展样式和屏幕矩形，供本次失败恢复。窗口位置跨重启记忆不在首版范围。下述两条路径都只修改自己的窗口。

### 3.1 置顶

若当前是桌面子窗口，先用 [SetParent][parent] 传入空父句柄，清除 `WS_CHILD` 并恢复创建时的顶层样式及屏幕坐标。调用 [SetWindowPos][pos]，指定 `HWND_TOPMOST`、`SWP_NOACTIVATE`，样式切换时附加 `SWP_FRAMECHANGED`，禁止带 `SWP_NOZORDER`。核对无子窗口样式且扩展样式包含 `WS_EX_TOPMOST`。这里只承诺高于普通应用窗口。

### 3.2 嵌入桌面候选路径

1. **定位宿主。** 在带消息循环的独立单线程单元中[初始化 COM][com]，按[微软获取桌面视图示例][shell]创建 `CLSID_ShellWindows`。调用 [FindWindowSW][find]，位置取 `CSIDL_DESKTOP`，类别取 `SWC_DESKTOP`，选项取 `SWFO_NEEDDISPATCH`。通过 `IServiceProvider::QueryService(SID_STopLevelBrowser)` 取得 `IShellBrowser`，调用 [QueryActiveShellView][view] 和 [IOleWindow::GetWindow][ole] 获取视图句柄。仅接受找到目标且接口有效的结果。释放接口后配对调用 `CoUninitialize`。
2. **核对进程和缩放。** 将视图所属[进程标识][pid]与 [GetShellWindow][desktop] 所属进程比对。用 [GetWindowDpiAwarenessContext][dpi] 取得双方上下文并用[专用比较函数][equal]核对。不一致时停止挂接，跨进程 `SetParent` 在缩放感知模式不同时可能重置子窗口进程的感知模式。
3. **挂接和验证。** 先用 `HWND_NOTOPMOST` 取消置顶。用 [SetWindowLongPtrW][style] 修改 `GWL_STYLE`，清除 `WS_POPUP`、设置 `WS_CHILD`，再调用 `SetParent(便签句柄, 视图句柄)`。用 [MapWindowPoints][map] 把屏幕矩形转换成宿主客户区坐标，以 `HWND_TOP` 在子窗口层级定位并刷新边框。检查 [GetAncestor(GA_PARENT)][ancestor] 与宿主一致，再回读样式。样式写入或坐标转换返回零时，须结合调用前清零的最后错误值判断。
4. **区分技术结果和验收。** 微软指出[跨线程父子关系会关联输入队列][queues]。即使挂接成功，桌面图标遮挡、输入法失焦、资源管理器卡顿或按 [Win+D][wind] 后无法编辑，均判失败。不得靠普通窗口沉底、拦截快捷键或反复抢焦点通过验收。

**故障处理。** 原生核验成功后才提交本机偏好。首次打开失败时释放未展示的空窗口，保留任务。切换中任一步失败，恢复原层级并复核，显示失败阶段及系统错误码。若恢复也失败，保留上次成功偏好并在工作台标出待处理项。资源管理器重启后[旧句柄可能被复用][reuse]，废弃旧关联，重试时重新定位宿主。禁止静默切为另一模式。切换不修改任务时间、版本或同步队列。

## 4. 登录自启和恢复顺序

首次正常启动初始化 `autoStart=true`、`policy=latest`。Rust 使用当前用户的 [Windows Run 启动项][run]，位置为 `HKCU\Software\Microsoft\Windows\CurrentVersion\Run`，只管理应用专属值 `DeskNote`。首次注册及用户显式切换时才变更，登录启动过程不反复重写。应用路径由安装位置确定，使用带引号的完整路径和固定参数 `--from-autostart`，整条命令行不超过 260 个字符。

1. 先[读取原值][read]，遇到同名外部程序拒绝覆盖。开启时以查询和设置值权限[打开或创建键][key]，通过 [RegSetValueExW][set] 写入终止符完整的 `REG_SZ`，回读并匹配路径和参数。关闭时仅[移除自有值][remove]并确认值已不存在。系统操作核对通过后更新 SQLite。写库失败时恢复原值并核对，若恢复失败明确报告两处状态。卸载时仅清理匹配的自有项。
2. 每次启动和进入设置时比对 `autoStart` 与 `registered`，覆盖写入中断等情况。发现不一致时提示用户重新应用设置，不自动覆盖系统选择。若登录启动时本机已关闭自启，停止恢复窗口及启动同步，记录异常后退出，手动启动时显示原因。Windows 允许用户在[系统启动设置][startup]禁用应用，也可能延迟启动。即使注册匹配，也须通过实际登录验证。
3. 登录启动且开关开启时，从本机一致快照选出任务，再启动在线核对。无匹配时只保留工作台入口。某一条挂接失败时，通过托盘提示并在工作台列出失败项和重试入口，其他选中任务仍独立打开。启动批次和手动打开走同一窗口表。

| 策略 | 选取规则 |
| --- | --- |
| `all` | 全部有效任务，按标识去重，各自恢复固定模式。 |
| `latest` | 仅取原始创建时间最新的一条，标题、进度和同步时间不影响顺序。 |
| `selected` | 新设或更改指定名单时至少选一条有效任务，按标识去重。同名项展示创建时间和正文摘要。已失效标识保留供提示，只打开仍有效的交集，交集为空时不改选。单独开关自启时保留策略、原名单和逐条模式，即使名单已全部失效也能关闭。 |

**阶段 2 前待产品确认**　建议有效范围包含未删除的已完成任务。按 `createdAt` 对应的实际时刻降序，同一时刻按 `taskId` 升序。首次没有固定记录时选 `desktop`。启动后拉取到新任务仅刷新工作台，不挤掉现有窗口。损坏的模式值须报错，不能当作首次设置。

## 5. 安装与退出协调

仅主窗口可以请求检查和安装。更新器的网络、验签和安装由 Rust 持有。检查更新与同步分别计时，不能共用 Gitee 凭据。更新请求、主窗隐藏与真正退出需分开处理。安装前先让各窗口保存草稿并确认完成，任何窗口未响应都中止本次安装。待上传和未确认记录落盘后暂停同步，备份并关闭数据库，允许程序真正退出。升级后核对登录启动项路径、凭据读取、固定模式与显示策略。接口见 [11-接口契约与类型定义](./11-接口契约与类型定义.md)，安装包和更新演练见 [12-测试验收与发布部署方案](./12-测试验收与发布部署方案.md)。

## 6. 实机验收和分批发布

建议先在 [Windows 11 x64 的 25H2、26H2][versions] 上做内部验证，记录系统构建号、WebView2 版本、屏幕数量和缩放比例。候选环境不等于已承诺的最低版本。下表各项均待执行。

| 用例 | 验证步骤与证据 |
| --- | --- |
| AC-01、AC-02 | 断网编辑，退出再打开。独立窗口追加一次进度后收起，工作台仍有原文和唯一一条新增进度，状态为待同步。 |
| AC-03、AC-04 | 两种模式同屏，用普通窗口同时覆盖，再按 `Win+D` 编辑桌面便签。仅切换甲两次，乙始终保留置顶设置。录屏核对焦点、窗口数量和内容。 |
| AC-26、AC-27 | 首次配置后依次建甲、乙，最后编辑并同步甲。实际重启登录，仅乙打开。重复启动应用仍只有同一份窗口。 |
| AC-28、AC-29 | 断网重启验证全部模式排除已删除项，再验证同名任务单选、多选及改名，逐项比对任务标识和固定模式。 |
| AC-30、AC-31 | 关闭自启、重启、手动打开并重新开启，确认名单不变。仅改偏好时比较仓库版本，随后删除唯一指定项并重启，核对空集合提示及工作台入口。 |

先用虚构任务验证单屏、混合缩放双屏、资源管理器重启、主窗隐藏后断网重连及托盘退出。通过后再向小范围试用者开放相同构建。桌面输入受阻、丢失草稿、重复提交或自启越权时暂停发布，保留本机数据与偏好，复核失败环境后重测。未通过桌面嵌入验收的构建不得宣称已完成 FR-004。

[process]: https://learn.microsoft.com/en-us/microsoft-edge/webview2/concepts/process-model
[single]: https://v2.tauri.app/plugin/single-instance/
[tray]: https://v2.tauri.app/learn/system-tray/
[event]: https://docs.rs/tauri/latest/tauri/enum.WindowEvent.html
[prevent]: https://docs.rs/tauri/latest/tauri/struct.CloseRequestApi.html
[window]: https://docs.rs/tauri/latest/src/tauri/webview/webview_window.rs.html
[acl]: https://v2.tauri.app/security/capabilities/
[builder]: https://docs.rs/tauri/latest/tauri/webview/struct.WebviewWindowBuilder.html
[ui]: https://docs.rs/tauri/latest/tauri/webview/struct.WebviewWindow.html#method.run_on_main_thread
[emit]: https://docs.rs/tauri/latest/tauri/trait.Emitter.html#method.emit_to
[throttle]: https://docs.rs/tauri/latest/src/tauri/webview/webview_window.rs.html#1307
[network]: https://learn.microsoft.com/en-us/windows/win32/api/netioapi/nf-netioapi-notifyipinterfacechange
[cancel]: https://learn.microsoft.com/en-us/windows/win32/api/netioapi/nf-netioapi-cancelmibchangenotify2
[parent]: https://learn.microsoft.com/en-us/windows/win32/api/winuser/nf-winuser-setparent
[pos]: https://learn.microsoft.com/en-us/windows/win32/api/winuser/nf-winuser-setwindowpos
[com]: https://learn.microsoft.com/en-us/windows/win32/api/combaseapi/nf-combaseapi-coinitializeex
[shell]: https://devblogs.microsoft.com/oldnewthing/20130318-00/?p=4933
[find]: https://learn.microsoft.com/en-us/windows/win32/api/exdisp/nf-exdisp-ishellwindows-findwindowsw
[view]: https://learn.microsoft.com/en-us/windows/win32/api/shobjidl_core/nf-shobjidl_core-ishellbrowser-queryactiveshellview
[ole]: https://learn.microsoft.com/en-us/windows/win32/api/oleidl/nf-oleidl-iolewindow-getwindow
[pid]: https://learn.microsoft.com/en-us/windows/win32/api/winuser/nf-winuser-getwindowthreadprocessid
[desktop]: https://learn.microsoft.com/en-us/windows/win32/api/winuser/nf-winuser-getshellwindow
[dpi]: https://learn.microsoft.com/en-us/windows/win32/api/winuser/nf-winuser-getwindowdpiawarenesscontext
[equal]: https://learn.microsoft.com/en-us/windows/win32/api/winuser/nf-winuser-aredpiawarenesscontextsequal
[style]: https://learn.microsoft.com/en-us/windows/win32/api/winuser/nf-winuser-setwindowlongptrw
[map]: https://learn.microsoft.com/en-us/windows/win32/api/winuser/nf-winuser-mapwindowpoints
[ancestor]: https://learn.microsoft.com/en-us/windows/win32/api/winuser/nf-winuser-getancestor
[queues]: https://devblogs.microsoft.com/oldnewthing/20130412-00/?p=4683
[wind]: https://support.microsoft.com/en-us/windows/hardware/input-devices/windows-keyboard-tips-and-tricks
[reuse]: https://learn.microsoft.com/en-us/windows/win32/api/winuser/nf-winuser-iswindow
[run]: https://learn.microsoft.com/en-us/windows/win32/setupapi/run-and-runonce-registry-keys
[read]: https://learn.microsoft.com/en-us/windows/win32/api/winreg/nf-winreg-reggetvaluew
[key]: https://learn.microsoft.com/en-us/windows/win32/api/winreg/nf-winreg-regcreatekeyexw
[set]: https://learn.microsoft.com/en-us/windows/win32/api/winreg/nf-winreg-regsetvalueexw
[remove]: https://learn.microsoft.com/en-us/windows/win32/api/winreg/nf-winreg-regdeletevaluew
[startup]: https://support.microsoft.com/en-au/windows/experience/startup-boot/configure-startup-applications-in-windows
[versions]: https://learn.microsoft.com/en-us/windows/release-health/windows11-release-information
