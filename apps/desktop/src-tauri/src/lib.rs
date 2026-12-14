#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use std::{
    path::PathBuf,
    sync::Mutex,
    time::{SystemTime, UNIX_EPOCH},
};
use tauri::{AppHandle, Manager, State, WebviewUrl, WebviewWindowBuilder};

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
CREATE TABLE IF NOT EXISTS progress (
  entry_id TEXT PRIMARY KEY NOT NULL,
  task_id TEXT NOT NULL REFERENCES tasks(task_id),
  recorded_at INTEGER NOT NULL,
  work_day TEXT NOT NULL,
  text TEXT NOT NULL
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

#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct ProgressEntry {
    pub entry_id: String,
    pub recorded_at: i64,
    pub work_day: String,
    pub text: String,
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
    pub progress: Vec<ProgressEntry>,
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
    Ok(connection)
}

fn read_progress(connection: &Connection, task_id: &str) -> Result<Vec<ProgressEntry>, String> {
    let mut statement = connection.prepare("SELECT entry_id, recorded_at, work_day, text FROM progress WHERE task_id = ? ORDER BY recorded_at, entry_id").map_err(|error| error.to_string())?;
    let rows = statement
        .query_map([task_id], |row| {
            Ok(ProgressEntry {
                entry_id: row.get(0)?,
                recorded_at: row.get(1)?,
                work_day: row.get(2)?,
                text: row.get(3)?,
            })
        })
        .map_err(|error| error.to_string())?;
    rows.map(|row| row.map_err(|error| error.to_string()))
        .collect()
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
        progress: read_progress(connection, &task_id)?,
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
fn append_progress(
    state: State<'_, AppState>,
    task_id: String,
    entry: ProgressEntry,
    expected_rev: i64,
) -> Result<TaskRecord, String> {
    if entry.text.trim().is_empty() || entry.text.chars().count() > 2000 {
        return Err("进度不能为空且最多 2000 个长度单位".to_string());
    }
    let connection = state
        .connection
        .lock()
        .map_err(|_| "数据库锁异常".to_string())?;
    let transaction = connection
        .unchecked_transaction()
        .map_err(|error| error.to_string())?;
    let current: i64 = transaction
        .query_row(
            "SELECT updated_at FROM tasks WHERE task_id = ? AND kind = 'live'",
            [&task_id],
            |row| row.get(0),
        )
        .map_err(|error| error.to_string())?;
    if current != expected_rev {
        return Err("任务已被其他窗口修改，请重新读取".to_string());
    }
    transaction.execute("INSERT OR IGNORE INTO progress(entry_id, task_id, recorded_at, work_day, text) VALUES (?, ?, ?, ?, ?)", params![entry.entry_id, task_id, entry.recorded_at, entry.work_day, entry.text]).map_err(|error| error.to_string())?;
    transaction
        .execute(
            "UPDATE tasks SET updated_at = ? WHERE task_id = ?",
            params![now_millis(), task_id],
        )
        .map_err(|error| error.to_string())?;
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
    connection
        .execute("DELETE FROM progress WHERE task_id = ?", [&task_id])
        .map_err(|error| error.to_string())?;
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

#[tauri::command]
fn open_note(app: AppHandle, task_id: String) -> Result<(), String> {
    let label = format!("note-{task_id}");
    if let Some(window) = app.get_webview_window(&label) {
        window.show().map_err(|error| error.to_string())?;
        window.set_focus().map_err(|error| error.to_string())?;
        return Ok(());
    }
    WebviewWindowBuilder::new(&app, &label, WebviewUrl::App("index.html".into()))
        .title("桌面便签")
        .inner_size(360.0, 460.0)
        .min_inner_size(300.0, 240.0)
        .resizable(true)
        .always_on_top(false)
        .build()
        .map(|_| ())
        .map_err(|error| format!("打开独立便签失败: {error}"))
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

fn chrono_day() -> String {
    // 使用操作系统本地时区，避免将 UTC 日期错误地当作工作日。
    chrono::Local::now().format("%Y-%m-%d").to_string()
}

pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_autostart::init(
            tauri_plugin_autostart::MacosLauncher::LaunchAgent,
            None,
        ))
        .plugin(tauri_plugin_process::init())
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
            Ok(())
        })
        .plugin(tauri_plugin_updater::Builder::new().build())
        .invoke_handler(tauri::generate_handler![
            list_tasks,
            list_day,
            save_task,
            append_progress,
            complete_task,
            delete_task,
            get_startup_settings,
            set_startup_settings,
            open_note,
            set_note_mode,
            close_note
        ])
        .run(tauri::generate_context!())
        .expect("桌面便签启动失败");
}
