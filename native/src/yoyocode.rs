//! YoYoCode（codeg）一键接入。
//!
//! YoYoCode 有一个「全局事件 webhook」出口：每个 ACP 事件会 POST 到
//! app_metadata 表 `chat_event_webhooks` 里登记的所有 URL。它每 30 秒从
//! 数据库刷新一次配置，所以插件直接改写这一行即可生效，无需用户重启。
//!
//! 本模块只做这一件事：找到桌面版/服务器版的 codeg.db，保留用户已有的
//! webhook，插入/更新指向本机状态服务的那一条。不读取会话内容、不碰其它表。

use rusqlite::{params, Connection, OpenFlags};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::time::Duration;

const WEBHOOK_KEY: &str = "chat_event_webhooks";

fn platform_data_dir() -> PathBuf {
    dirs::data_dir().unwrap_or_else(|| PathBuf::from("."))
}

fn candidates() -> Vec<(String, PathBuf)> {
    let mut out = Vec::new();
    if let Ok(dir) = std::env::var("CODEG_DATA_DIR") {
        if !dir.trim().is_empty() {
            out.push(("CODEG_DATA_DIR".into(), PathBuf::from(dir)));
        }
    }
    let root = platform_data_dir();
    // YoYoCode 是产品名，内部仍沿用 codeg 标识；当前桌面版的数据目录是
    // net.lingyun.yoyocode（app.codeg 是旧版遗留目录）。必须优先探测新目录，
    // 否则 webhook 会写进一个 YoYoCode 根本不读的库，表现为「配置成功但没反应」。
    out.push(("YoYoCode".into(), root.join("net.lingyun.yoyocode")));
    out.push(("桌面版(旧)".into(), root.join("app.codeg")));
    out.push(("服务器版".into(), root.join("codeg")));
    // Linux 上 dirs::data_dir() 已经带 ~/.local/share；macOS 带 ~/Library/Application Support。
    out
}

#[derive(Clone, Debug)]
struct FoundDb {
    label: String,
    path: PathBuf,
    modified: u64,
    bytes: u64,
    /// candidates() 里的顺序即优先级；同目录内再按修改时间取新的。
    priority: usize,
}

fn all_dbs() -> Vec<FoundDb> {
    let mut out = Vec::new();
    for (priority, (label, dir)) in candidates().into_iter().enumerate() {
        for name in ["codeg.db", "codeg-dev.db"] {
            let path = dir.join(name);
            if let Ok(meta) = std::fs::metadata(&path) {
                if !meta.is_file() {
                    continue;
                }
                let modified = meta
                    .modified()
                    .ok()
                    .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                    .map(|d| d.as_millis() as u64)
                    .unwrap_or(0);
                out.push(FoundDb {
                    label: label.clone(),
                    path,
                    modified,
                    bytes: meta.len(),
                    priority,
                });
            }
        }
    }
    out.sort_by(|a, b| a.priority.cmp(&b.priority).then(b.modified.cmp(&a.modified)));
    out
}

pub fn detect() -> Value {
    let dbs = all_dbs();
    let recommended = dbs
        .iter()
        .find(|db| db.path.file_name().and_then(|n| n.to_str()) == Some("codeg.db"))
        .or_else(|| dbs.first());
    json!({
        "found": dbs.iter().map(|db| json!({
            "label": db.label,
            "path": db.path.to_string_lossy().to_string(),
            "modified": db.modified,
            "bytes": db.bytes,
            "dev": db.path.file_name().and_then(|n| n.to_str()) == Some("codeg-dev.db"),
        })).collect::<Vec<_>>(),
        "recommended": recommended.map(|db| db.path.to_string_lossy().to_string()),
        "endpoint": crate::status::endpoint(),
    })
}

fn connect(path: &Path) -> Result<Connection, String> {
    if !path.is_file() {
        return Err(format!("找不到 YoYoCode 数据库：{}", path.display()));
    }
    let conn = Connection::open_with_flags(
        path,
        OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .map_err(|e| format!("打开数据库失败：{e}"))?;
    conn.busy_timeout(Duration::from_secs(3))
        .map_err(|e| e.to_string())?;
    let exists: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='app_metadata'",
            [],
            |row| row.get(0),
        )
        .unwrap_or(0);
    if exists == 0 {
        return Err("这不是 YoYoCode 的数据库（缺少 app_metadata 表）".into());
    }
    Ok(conn)
}

fn read_webhooks(conn: &Connection) -> Result<Vec<Value>, String> {
    let raw: Option<String> = conn
        .query_row(
            "SELECT value FROM app_metadata WHERE key=?1 AND deleted_at IS NULL",
            params![WEBHOOK_KEY],
            |row| row.get(0),
        )
        .ok();
    match raw {
        None => Ok(Vec::new()),
        Some(text) => serde_json::from_str(&text).map_err(|e| format!("已有 webhook 配置无法解析：{e}")),
    }
}

fn write_webhooks(conn: &Connection, webhooks: &[Value]) -> Result<(), String> {
    let text = serde_json::to_string(webhooks).map_err(|e| e.to_string())?;
    let now = conn
        .query_row("SELECT strftime('%Y-%m-%d %H:%M:%f+00:00','now')", [], |row| {
            row.get::<_, String>(0)
        })
        .unwrap_or_else(|_| "2026-01-01 00:00:00+00:00".into());
    let updated = conn
        .execute(
            "UPDATE app_metadata SET value=?1, updated_at=?2, deleted_at=NULL WHERE key=?3",
            params![text, now, WEBHOOK_KEY],
        )
        .map_err(|e| e.to_string())?;
    if updated == 0 {
        conn.execute(
            "INSERT INTO app_metadata (key,value,created_at,updated_at) VALUES (?1,?2,?3,?3)",
            params![WEBHOOK_KEY, text, now],
        )
        .map_err(|e| e.to_string())?;
    }
    Ok(())
}

fn is_ours(url: &str, port: u16) -> bool {
    url.contains(&format!("127.0.0.1:{port}/status")) || url.contains(&format!("localhost:{port}/status"))
}

fn resolve_path(explicit: Option<&str>) -> Result<PathBuf, String> {
    if let Some(path) = explicit {
        if !path.trim().is_empty() {
            return Ok(PathBuf::from(path));
        }
    }
    all_dbs()
        .into_iter()
        .next()
        .map(|db| db.path)
        .ok_or_else(|| "未找到 YoYoCode 数据库，请确认已安装并启动过 YoYoCode".into())
}

/// 一键写入 webhook。重复调用是幂等的（先移除旧的本插件 URL 再插入）。
pub fn configure(explicit: Option<&str>) -> Result<Value, String> {
    crate::status::ensure_server()?;
    let endpoint = crate::status::endpoint();
    let url = endpoint["url"]
        .as_str()
        .ok_or_else(|| "状态服务未启动".to_string())?
        .to_string();
    // 端口取设置的真源；不要从 URL split(':') 猜（http://127.0.0.1:27432/... 只有 3 段）。
    let port = crate::store::settings()["statusPort"].as_u64().unwrap_or(27422) as u16;
    let path = resolve_path(explicit)?;
    let conn = connect(&path)?;
    let mut webhooks = read_webhooks(&conn)?;
    webhooks.retain(|item| {
        let old = item["url"].as_str().unwrap_or("");
        !is_ours(old, port)
    });
    webhooks.push(json!({ "url": url, "enabled": true }));
    write_webhooks(&conn, &webhooks)?;

    Ok(json!({
        "ok": true,
        "database": path.to_string_lossy().to_string(),
        "url": url,
        "totalWebhooks": webhooks.len(),
        "notice": "已写入 YoYoCode 事件 webhook；YoYoCode 会在 30 秒内自动刷新配置，无需重启。",
        "eventFilter": "YoYoCode 默认推送除 user_prompt_sent 外的所有事件；若你自定义过事件过滤，请在设置 → 事件里勾选 turn_complete / error / permission_request。",
    }))
}

/// 撤销一键配置，只删除本插件写入的那条 webhook。
pub fn unconfigure(explicit: Option<&str>) -> Result<Value, String> {
    let port = crate::store::settings()["statusPort"].as_u64().unwrap_or(27422) as u16;
    let path = resolve_path(explicit)?;
    let conn = connect(&path)?;
    let mut webhooks = read_webhooks(&conn)?;
    let before = webhooks.len();
    webhooks.retain(|item| {
        let old = item["url"].as_str().unwrap_or("");
        !is_ours(old, port)
    });
    write_webhooks(&conn, &webhooks)?;
    Ok(json!({
        "ok": true,
        "database": path.to_string_lossy().to_string(),
        "removed": before - webhooks.len(),
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn detects_own_webhook_by_port() {
        assert!(is_ours("http://127.0.0.1:27422/status?token=abc", 27422));
        assert!(!is_ours("http://127.0.0.1:27423/status?token=abc", 27422));
    }

    #[test]
    fn candidates_prefer_yoyocode_data_dir() {
        let list = candidates();
        let names: Vec<String> = list
            .iter()
            .map(|(_, p)| p.file_name().unwrap_or_default().to_string_lossy().to_string())
            .collect();
        let yoyo = names.iter().position(|n| n == "net.lingyun.yoyocode").unwrap();
        let legacy = names.iter().position(|n| n == "app.codeg").unwrap();
        assert!(yoyo < legacy, "YoYoCode 新目录必须优先于旧目录");
    }
}
