#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use std::{
    collections::HashMap,
    io::{Cursor, Read},
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    thread,
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tauri::{AppHandle, Manager, State, WebviewUrl, WebviewWindowBuilder};
use tauri_plugin_shell::{ShellExt, process::{CommandChild, CommandEvent}};
use tiny_http::{Header, Response, Server};

const SCHEMA: &str = r#"
CREATE TABLE IF NOT EXISTS tasks (
  task_id TEXT PRIMARY KEY NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('live', 'deleted')),
  title TEXT,
  body TEXT,
  created_at INTEGER,
  created_day TEXT,
  updated_at INTEGER,
  completed_at INTEGER,
  completed_day TEXT,
  deleted_at INTEGER
);
CREATE TABLE IF NOT EXISTS startup (
  singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
  auto_start INTEGER NOT NULL,
  policy TEXT NOT NULL,
  selected_task_ids TEXT NOT NULL DEFAULT '[]'
);
INSERT INTO startup(singleton, auto_start, policy) SELECT 1, 1, 'latest' WHERE NOT EXISTS (SELECT 1 FROM startup WHERE singleton = 1);
CREATE TABLE IF NOT EXISTS note_modes (
  task_id TEXT PRIMARY KEY NOT NULL REFERENCES tasks(task_id),
  mode TEXT NOT NULL CHECK(mode IN ('desktop', 'topmost'))
);
"#;

struct AppState {
    connection: Mutex<Connection>,
}

/// 共享的隧道句柄：命令与后台输出读取任务持有同一份 Arc。
type SharedTunnel = Arc<Mutex<TunnelState>>;

/// 移动端访问隧道的运行时状态。
/// 应用内静态服务与 cloudflared 子进程同生命周期，停止时一并回收。
#[derive(Default)]
struct TunnelState {
    // cloudflared 子进程句柄，kill() 时终止隧道
    child: Option<CommandChild>,
    // cloudflared 在 stderr 打印的 trycloudflare.com 公网地址
    url: Option<String>,
    // 静态服务线程是否已启动（进程内只需启动一次）
    server_started: bool,
    // 启动批次号：每次启动自增，后台任务只在自己批次仍有效时清理状态，
    // 避免「停止后立刻重启」时旧任务把新隧道误清掉。
    generation: u64,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct LiveTask {
    pub kind: String,
    pub task_id: String,
    pub title: String,
    pub body: String,
    pub created_at: i64,
    pub created_day: String,
    pub updated_at: i64,
    pub completed_at: Option<i64>,
    pub completed_day: Option<String>,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Replica {
    pub task_id: String,
    pub rev: i64,
    pub seq: i64,
    pub dirty: bool,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct TaskRecord {
    pub snapshot: LiveTask,
    pub replica: Replica,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct StartupSettings {
    pub auto_start: bool,
    pub policy: String,
    pub selected_task_ids: Vec<String>,
}

fn now_millis() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("系统时间必须有效")
        .as_millis() as i64
}

fn open_database(path: PathBuf) -> Result<Connection, String> {
    std::fs::create_dir_all(&path).map_err(|error| format!("创建数据目录失败: {error}"))?;
    let database_path = path.join("desk-note.sqlite3");
    let connection =
        Connection::open(database_path).map_err(|error| format!("打开数据库失败: {error}"))?;
    connection
        .pragma_update(None, "foreign_keys", true)
        .map_err(|error| format!("启用外键失败: {error}"))?;
    connection
        .pragma_update(None, "journal_mode", "WAL")
        .map_err(|error| format!("设置 WAL 失败: {error}"))?;
    connection
        .pragma_update(None, "synchronous", "FULL")
        .map_err(|error| format!("设置同步级别失败: {error}"))?;
    connection
        .execute_batch(SCHEMA)
        .map_err(|error| format!("初始化数据库失败: {error}"))?;
    // MAIN: 用户已确认移除工作进度，启动时永久清理旧表，避免历史进度继续被读取或同步。
    connection
        .execute_batch("DROP TABLE IF EXISTS progress;")
        .map_err(|error| format!("清理历史工作进度失败: {error}"))?;
    Ok(connection)
}

fn read_task(connection: &Connection, task_id: &str) -> Result<Option<LiveTask>, String> {
    let row = connection.query_row("SELECT kind, task_id, title, body, created_at, created_day, updated_at, completed_at, completed_day FROM tasks WHERE task_id = ?", [task_id], |row| {
        Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?, row.get::<_, String>(2)?, row.get::<_, String>(3)?, row.get::<_, i64>(4)?, row.get::<_, String>(5)?, row.get::<_, i64>(6)?, row.get::<_, Option<i64>>(7)?, row.get::<_, Option<String>>(8)?))
    }).optional().map_err(|error| error.to_string())?;
    let Some((
        kind,
        task_id,
        title,
        body,
        created_at,
        created_day,
        updated_at,
        completed_at,
        completed_day,
    )) = row
    else {
        return Ok(None);
    };
    if kind != "live" {
        return Ok(None);
    }
    Ok(Some(LiveTask {
        kind,
        task_id: task_id.clone(),
        title,
        body,
        created_at,
        created_day,
        updated_at,
        completed_at,
        completed_day,
    }))
}

fn read_record(connection: &Connection, task_id: &str) -> Result<TaskRecord, String> {
    let snapshot = read_task(connection, task_id)?.ok_or_else(|| "任务不存在".to_string())?;
    let replica = Replica {
        task_id: task_id.to_string(),
        rev: snapshot.updated_at,
        seq: snapshot.updated_at,
        dirty: true,
    };
    Ok(TaskRecord { snapshot, replica })
}

#[tauri::command]
fn list_tasks(state: State<'_, AppState>) -> Result<Vec<LiveTask>, String> {
    let connection = state
        .connection
        .lock()
        .map_err(|_| "数据库锁异常".to_string())?;
    let mut statement = connection
        .prepare(
            "SELECT task_id FROM tasks WHERE kind = 'live' ORDER BY created_at DESC, task_id ASC",
        )
        .map_err(|error| error.to_string())?;
    let ids = statement
        .query_map([], |row| row.get::<_, String>(0))
        .map_err(|error| error.to_string())?;
    ids.map(|id| {
        read_task(&connection, &id.map_err(|error| error.to_string())?)
            .and_then(|task| task.ok_or_else(|| "任务读取失败".to_string()))
    })
    .collect()
}

#[tauri::command]
fn save_task(
    state: State<'_, AppState>,
    task_id: String,
    title: String,
    body: String,
    expected_rev: i64,
) -> Result<TaskRecord, String> {
    if title.trim().is_empty() || title.chars().count() > 200 || body.chars().count() > 65536 {
        return Err("标题或正文长度不符合限制".to_string());
    }
    let connection = state
        .connection
        .lock()
        .map_err(|_| "数据库锁异常".to_string())?;
    let transaction = connection
        .unchecked_transaction()
        .map_err(|error| error.to_string())?;
    let current = transaction
        .query_row(
            "SELECT updated_at FROM tasks WHERE task_id = ?",
            [&task_id],
            |row| row.get::<_, i64>(0),
        )
        .optional()
        .map_err(|error| error.to_string())?;
    if current.is_none() && expected_rev != 0 {
        return Err("新建任务的版本必须为 0".to_string());
    }
    if let Some(current_rev) = current {
        if current_rev != expected_rev {
            return Err("任务已被其他窗口修改，请重新读取".to_string());
        }
    }
    let timestamp = now_millis();
    if current.is_some() {
        transaction
            .execute(
                "UPDATE tasks SET title = ?, body = ?, updated_at = ? WHERE task_id = ?",
                params![title, body, timestamp, task_id],
            )
            .map_err(|error| error.to_string())?;
    } else {
        let day = chrono_day();
        transaction.execute("INSERT INTO tasks(task_id, kind, title, body, created_at, created_day, updated_at) VALUES (?, 'live', ?, ?, ?, ?, ?)", params![task_id, title, body, timestamp, day, timestamp]).map_err(|error| error.to_string())?;
    }
    transaction.commit().map_err(|error| error.to_string())?;
    read_record(&connection, &task_id)
}

#[tauri::command]
fn complete_task(
    state: State<'_, AppState>,
    task_id: String,
    completed_at: i64,
    completed_day: String,
    expected_rev: i64,
) -> Result<TaskRecord, String> {
    let connection = state
        .connection
        .lock()
        .map_err(|_| "数据库锁异常".to_string())?;
    let current: i64 = connection
        .query_row(
            "SELECT updated_at FROM tasks WHERE task_id = ? AND kind = 'live'",
            [&task_id],
            |row| row.get(0),
        )
        .map_err(|error| error.to_string())?;
    if current != expected_rev {
        return Err("任务已被其他窗口修改，请重新读取".to_string());
    }
    connection.execute("UPDATE tasks SET completed_at = ?, completed_day = ?, updated_at = ? WHERE task_id = ?", params![completed_at, completed_day, now_millis(), task_id]).map_err(|error| error.to_string())?;
    read_record(&connection, &task_id)
}

#[tauri::command]
fn delete_task(
    state: State<'_, AppState>,
    task_id: String,
    expected_rev: i64,
) -> Result<(), String> {
    let connection = state
        .connection
        .lock()
        .map_err(|_| "数据库锁异常".to_string())?;
    let current: i64 = connection
        .query_row(
            "SELECT updated_at FROM tasks WHERE task_id = ? AND kind = 'live'",
            [&task_id],
            |row| row.get(0),
        )
        .map_err(|error| error.to_string())?;
    if current != expected_rev {
        return Err("任务已被其他窗口修改，请重新读取".to_string());
    }
    connection.execute("UPDATE tasks SET kind = 'deleted', title = NULL, body = NULL, deleted_at = ?, updated_at = NULL, created_at = NULL, created_day = NULL, completed_at = NULL, completed_day = NULL WHERE task_id = ?", params![now_millis(), task_id]).map_err(|error| error.to_string())?;
    Ok(())
}

#[tauri::command]
fn list_day(state: State<'_, AppState>, day: String) -> Result<serde_json::Value, String> {
    let tasks = list_tasks(state)?;
    let mut carried = Vec::new();
    let mut new_tasks = Vec::new();
    let mut done = Vec::new();
    for task in tasks {
        if task.created_day > day
            || task
                .completed_day
                .as_deref()
                .is_some_and(|completed| completed < day.as_str())
        {
            continue;
        }
        if task.completed_day.as_deref() == Some(day.as_str()) {
            done.push(task);
        } else if task.created_day == day {
            new_tasks.push(task);
        } else {
            carried.push(task);
        }
    }
    Ok(serde_json::json!({ "day": day, "carried": carried, "new": new_tasks, "done": done }))
}

#[tauri::command]
fn get_startup_settings(state: State<'_, AppState>) -> Result<StartupSettings, String> {
    let connection = state
        .connection
        .lock()
        .map_err(|_| "数据库锁异常".to_string())?;
    connection
        .query_row(
            "SELECT auto_start, policy, selected_task_ids FROM startup WHERE singleton = 1",
            [],
            |row| {
                let ids: String = row.get(2)?;
                Ok(StartupSettings {
                    auto_start: row.get::<_, i64>(0)? == 1,
                    policy: row.get(1)?,
                    selected_task_ids: serde_json::from_str(&ids).unwrap_or_default(),
                })
            },
        )
        .map_err(|error| error.to_string())
}

#[tauri::command]
fn set_startup_settings(
    state: State<'_, AppState>,
    settings: StartupSettings,
) -> Result<StartupSettings, String> {
    if !["all", "latest", "selected"].contains(&settings.policy.as_str()) {
        return Err("开机策略无效".to_string());
    }
    let connection = state
        .connection
        .lock()
        .map_err(|_| "数据库锁异常".to_string())?;
    let ids =
        serde_json::to_string(&settings.selected_task_ids).map_err(|error| error.to_string())?;
    connection.execute("UPDATE startup SET auto_start = ?, policy = ?, selected_task_ids = ? WHERE singleton = 1", params![settings.auto_start as i64, settings.policy, ids]).map_err(|error| error.to_string())?;
    Ok(settings)
}

/// 打开（或显示）独立便签窗口。
///
/// 必须声明为 async：Tauri 2 的同步 command 在主线程上执行，
/// 而 WebviewWindowBuilder::build() 内部要等待主线程完成 WebView2 创建回调，
/// 主线程正被本 command 占用即形成自等待死锁——表现为便签窗口白屏、
/// 整个应用挂起（AppHang）、关闭按钮无效。async command 在独立异步线程执行，
/// 主线程保持空闲，创建流程可正常完成。
#[tauri::command]
async fn open_note(app: AppHandle, task_id: String) -> Result<(), String> {
    let label = format!("note-{task_id}");
    if let Some(window) = app.get_webview_window(&label) {
        window.show().map_err(|error| error.to_string())?;
        window.set_focus().map_err(|error| error.to_string())?;
        return Ok(());
    }
    let app_for_build = app.clone();
    // build() 是阻塞调用，放到阻塞线程池执行，避免占用异步运行时 worker
    tauri::async_runtime::spawn_blocking(move || {
        WebviewWindowBuilder::new(&app_for_build, &label, WebviewUrl::App("index.html".into()))
            .title("桌面便签")
            .inner_size(360.0, 460.0)
            .min_inner_size(300.0, 240.0)
            .resizable(true)
            .always_on_top(false)
            .build()
            .map(|_| ())
            .map_err(|error| format!("打开独立便签失败: {error}"))
    })
    .await
    .map_err(|error| format!("便签窗口任务调度失败: {error}"))?
}

#[tauri::command]
fn set_note_mode(
    app: AppHandle,
    state: State<'_, AppState>,
    task_id: String,
    mode: String,
) -> Result<String, String> {
    if mode != "desktop" && mode != "topmost" {
        return Err("便签固定模式无效".to_string());
    }
    let connection = state
        .connection
        .lock()
        .map_err(|_| "数据库锁异常".to_string())?;
    connection.execute("INSERT INTO note_modes(task_id, mode) VALUES (?, ?) ON CONFLICT(task_id) DO UPDATE SET mode = excluded.mode", params![task_id, mode]).map_err(|error| error.to_string())?;
    if let Some(window) = app.get_webview_window(&format!("note-{task_id}")) {
        window
            .set_always_on_top(mode == "topmost")
            .map_err(|error| error.to_string())?;
    }
    Ok(mode)
}

#[tauri::command]
fn close_note(app: AppHandle, task_id: String) -> Result<(), String> {
    if let Some(window) = app.get_webview_window(&format!("note-{task_id}")) {
        window.hide().map_err(|error| error.to_string())?;
    }
    Ok(())
}

/// 用系统默认浏览器打开外部链接。
///
/// 更新日志里的下载说明链接由远端发布清单提供，按不可信输入处理：
/// 仅放行 http/https 协议，其余（file/ftp/javascript 等）一律拒绝，
/// 防止更新内容把用户导向本地文件或其他协议处理器。
#[tauri::command]
fn open_external_link(app: AppHandle, url: String) -> Result<(), String> {
    let parsed = url::Url::parse(&url).map_err(|_| "链接格式无效".to_string())?;
    if parsed.scheme() != "http" && parsed.scheme() != "https" {
        return Err("仅允许打开 http/https 链接".to_string());
    }
    app.shell()
        .open(parsed.as_str(), None)
        .map_err(|error| error.to_string())
}

fn chrono_day() -> String {
    // 使用操作系统本地时区，避免将 UTC 日期错误地当作工作日。
    chrono::Local::now().format("%Y-%m-%d").to_string()
}

// ============================================================================
// 移动端访问：本地静态服务 + cloudflared 快速隧道
// ----------------------------------------------------------------------------
// 数据流：浏览器 -> https://xxx.trycloudflare.com -> cloudflared -> 127.0.0.1:8787 -> mobile/dist
// 静态资源来自打包进应用的 mobile/dist，不依赖外部 dev server 或公网部署。
// ============================================================================

/// 本地静态服务监听端口。仅绑定 127.0.0.1，公网可达性完全由 cloudflared 隧道提供。
const MOBILE_SERVER_PORT: u16 = 8787;

/// 根据文件扩展名返回 MIME 类型；未知类型按二进制下载处理。
fn mime_type(path: &Path) -> &'static str {
    match path.extension().and_then(|ext| ext.to_str()).unwrap_or("") {
        "html" => "text/html; charset=utf-8",
        "js" => "text/javascript; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "json" | "webmanifest" => "application/json; charset=utf-8",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "ico" => "image/x-icon",
        "map" => "application/json; charset=utf-8",
        _ => "application/octet-stream",
    }
}

/// 启动本地静态文件服务。从 mobile/dist 提供页面，SPA 路由回退到 index.html。
/// 该函数在独立线程运行，随进程退出而结束，不提供单独停止接口。
fn start_static_server(root: PathBuf) -> Result<(), String> {
    let server = Server::http(format!("127.0.0.1:{MOBILE_SERVER_PORT}"))
        .map_err(|error| format!("静态服务端口 {MOBILE_SERVER_PORT} 启动失败: {error}"))?;
    thread::spawn(move || {
        for request in server.incoming_requests() {
            // 去掉查询串，仅取路径部分，防止把参数拼进文件路径
            let raw = request.url().split('?').next().unwrap_or("/");
            let decoded = percent_decode(raw);
            // 归一化并限制在 root 内，拒绝路径穿越
            let relative = decoded.trim_start_matches('/');
            let mut target = root.join(relative);
            if relative.is_empty() {
                target = root.join("index.html");
            }
            let allowed = target.starts_with(&root) && target.is_file();
            let target = if allowed {
                target
            } else {
                // SPA 回退：未知路径统一返回 index.html
                root.join("index.html")
            };
            let file = std::fs::File::open(&target);
            let response = match file {
                Ok(file) => {
                    let header = Header::from_bytes(&b"Content-Type"[..], mime_type(&target).as_bytes())
                        .expect("Content-Type 头合法");
                    Response::from_file(file).with_header(header).boxed()
                }
                Err(_) => Response::from_string("Not Found").with_status_code(404).boxed(),
            };
            // 客户端断开时忽略写入错误，不影响服务循环
            let _ = request.respond(response);
        }
    });
    Ok(())
}

/// 极简百分号解码，仅处理 %XX，覆盖 Vite 构建产物中的常规路径。
fn percent_decode(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut output = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        // 注意：edition 2021 不支持 let-chain，这里必须拆成嵌套判断
        if bytes[index] == b'%' && index + 2 < bytes.len() {
            if let (Some(high), Some(low)) = (hex_value(bytes[index + 1]), hex_value(bytes[index + 2])) {
                output.push(high << 4 | low);
                index += 3;
                continue;
            }
        }
        output.push(bytes[index]);
        index += 1;
    }
    String::from_utf8_lossy(&output).into_owned()
}

fn hex_value(byte: u8) -> Option<u8> {
    match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        b'A'..=b'F' => Some(byte - b'A' + 10),
        _ => None,
    }
}

/// 从 cloudflared 输出中捕获公网地址。
/// 典型输出形如：https://abcd-efgh.trycloudflare.com
fn extract_tunnel_url(text: &str) -> Option<String> {
    const MARKER: &str = "https://";
    const SUFFIX: &str = ".trycloudflare.com";
    let start = text.find(MARKER)?;
    let rest = &text[start..];
    let end = rest.find(SUFFIX)? + SUFFIX.len();
    let url = &rest[..end];
    // 仅接受字母、数字、连字符构成的合法子域，避免误抓日志里的其它链接
    let subdomain = &url[MARKER.len()..end - SUFFIX.len()];
    if !subdomain.is_empty()
        && subdomain.chars().all(|c| c.is_ascii_alphanumeric() || c == '-')
    {
        Some(url.to_string())
    } else {
        None
    }
}

/// 解析打包后的 mobile/dist 目录。开发期用 manifest 目录相对定位，安装后走 resource_dir。
fn resolve_mobile_dist(app: &AppHandle) -> Result<PathBuf, String> {
    // 优先使用打包进安装目录的资源（ map 形式映射到 mobile-dist/ ）
    let bundled = app
        .path()
        .resolve("mobile-dist", tauri::path::BaseDirectory::Resource)
        .map_err(|error| format!("解析移动端资源目录失败: {error}"))?;
    if bundled.join("index.html").is_file() {
        return Ok(bundled);
    }
    // 开发环境回退：src-tauri/../../mobile/dist
    let dev = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join("..")
        .join("mobile")
        .join("dist");
    if dev.join("index.html").is_file() {
        return Ok(dev);
    }
    Err("未找到移动端页面资源，请先执行 pnpm build:mobile".to_string())
}

/// 停止当前隧道：终止子进程并清空状态。供停止命令与退出清理共用。
fn stop_tunnel(state: &mut TunnelState) -> Result<(), String> {
    if let Some(child) = state.child.take() {
        child.kill().map_err(|error| format!("终止隧道进程失败: {error}"))?;
    }
    state.url = None;
    Ok(())
}

/// 开启移动端访问：确保静态服务已启动，拉起 cloudflared，返回初始状态。
/// 公网地址由后台任务异步捕获，前端通过 mobile_access_status 轮询获取。
#[tauri::command]
fn start_mobile_access(app: AppHandle, tunnel: State<'_, SharedTunnel>) -> Result<serde_json::Value, String> {
    let mut state = tunnel
        .lock()
        .map_err(|_| "隧道状态锁异常".to_string())?;

    // 已捕获到地址则直接返回，避免重复拉起进程
    if let Some(url) = state.url.as_deref() {
        return Ok(serde_json::json!({ "running": true, "url": url }));
    }

    let dist = resolve_mobile_dist(&app)?;
    if !state.server_started {
        start_static_server(dist)?;
        state.server_started = true;
    }

    // 启动 cloudflared sidecar。--http-host-header 固定 Host 为本地地址。
    let sidecar = app
        .shell()
        .sidecar("cloudflared")
        .map_err(|error| format!("加载 cloudflared 失败: {error}"))?;
    let local_url = format!("http://127.0.0.1:{MOBILE_SERVER_PORT}");
    // kill_on_drop：应用退出时自动终止子进程，避免遗留 cloudflared 孤儿进程
    let (mut rx, child) = sidecar
        .args([
            "tunnel",
            "--no-autoupdate",
            "--url",
            &local_url,
            "--http-host-header",
            &format!("127.0.0.1:{MOBILE_SERVER_PORT}"),
        ])
        .kill_on_drop(true)
        .spawn()
        .map_err(|error| format!("启动 cloudflared 失败: {error}"))?;
    state.child = Some(child);
    state.url = None;
    // 本次启动的批次号，后台任务携带它判断自己是否仍是最新一次启动
    state.generation = state.generation.wrapping_add(1);
    let generation = state.generation;
    // 提前释放锁，避免后台任务写状态时阻塞
    drop(state);

    // 后台任务持有同一份 Arc，读取 cloudflared 输出并捕获公网地址。
    let shared: SharedTunnel = Arc::clone(&tunnel);
    tauri::async_runtime::spawn(async move {
        while let Some(event) = rx.recv().await {
            if let CommandEvent::Stderr(line) | CommandEvent::Stdout(line) = event {
                let text = String::from_utf8_lossy(&line);
                if let Some(url) = extract_tunnel_url(&text) {
                    if let Ok(mut state) = shared.lock() {
                        // 已被新一轮启动取代时不再写入，防止旧地址覆盖新状态
                        if state.generation == generation {
                            state.url = Some(url);
                        }
                    }
                }
            }
        }
        // 输出流结束意味着 cloudflared 已退出（崩溃或被系统终止）。
        // 必须清空句柄与地址，否则前端会一直认为隧道仍在运行而卡在等待态。
        if let Ok(mut state) = shared.lock() {
            if state.generation == generation {
                if let Some(child) = state.child.take() {
                    let _ = child.kill();
                }
                state.url = None;
            }
        }
    });

    Ok(serde_json::json!({ "running": true, "url": Option::<String>::None }))
}

/// 关闭移动端访问：终止隧道，保留静态服务线程（进程内轻量，随进程退出）。
#[tauri::command]
fn stop_mobile_access(tunnel: State<'_, SharedTunnel>) -> Result<(), String> {
    let mut state = tunnel
        .lock()
        .map_err(|_| "隧道状态锁异常".to_string())?;
    stop_tunnel(&mut state)
}

/// 查询移动端访问状态，供前端轮询公网地址。
#[tauri::command]
fn mobile_access_status(tunnel: State<'_, SharedTunnel>) -> Result<serde_json::Value, String> {
    let state = tunnel
        .lock()
        .map_err(|_| "隧道状态锁异常".to_string())?;
    Ok(serde_json::json!({ "running": state.url.is_some() || state.child.is_some(), "url": state.url }))
}

pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_autostart::init(
            tauri_plugin_autostart::MacosLauncher::LaunchAgent,
            None,
        ))
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_shell::init())
        .setup(|app| {
            let data_dir = app
                .path()
                .app_data_dir()
                .map_err(|error| Box::<dyn std::error::Error>::from(error.to_string()))?;
            let connection = open_database(data_dir)
                .map_err(|error| Box::<dyn std::error::Error>::from(error))?;
            app.manage(AppState {
                connection: Mutex::new(connection),
            });
            // 移动端隧道状态作为独立共享句柄注册，命令与后台任务共用
            app.manage(Arc::new(Mutex::new(TunnelState::default())) as SharedTunnel);
            Ok(())
        })
        .plugin(tauri_plugin_updater::Builder::new().build())
        .invoke_handler(tauri::generate_handler![
            list_tasks,
            list_day,
            save_task,
            complete_task,
            delete_task,
            get_startup_settings,
            set_startup_settings,
            open_note,
            set_note_mode,
            close_note,
            open_external_link,
            start_mobile_access,
            stop_mobile_access,
            mobile_access_status
        ])
        .run(tauri::generate_context!())
        .expect("桌面便签启动失败");
}
