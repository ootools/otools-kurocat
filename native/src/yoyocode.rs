//! YoYoCode（codeg）一键接入。
//!
//! YoYoCode 有一个「全局事件 webhook」出口：每个 ACP 事件会 POST 到
//! app_metadata 表 `chat_event_webhooks` 里登记的所有 URL。它每 30 秒从
//! 数据库刷新一次配置，所以插件直接改写这一行即可生效，无需用户重启。
//!
//! 本模块只做这一件事：找到桌面版/服务器版的 yoyocode.db（旧名 codeg.db 也认），
//! 保留用户已有的 webhook，插入/更新指向本机状态服务的那一条。不读取会话内容、不碰其它表。

use rusqlite::{params, Connection, OpenFlags};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::time::Duration;

const WEBHOOK_KEY: &str = "chat_event_webhooks";

/// 编程伴侣预设：只给桌宠状态服务订阅这些事件。
/// 不含 user_prompt_sent——它会把用户提示词原文推给外部 webhook，属于需显式
/// opt-in 的隐私事件。其余 4 个基础事件走 YoYoCode 全局过滤，5 个状态事件是
/// webhook-only，不会推送到任何 IM 渠道（这正是这个预设的意义）。
const COMPANION_EVENTS: &[&str] = &[
    "turn_complete",
    "error",
    "permission_request",
    "question_request",
    "thinking",
    "tool_call",
    "permission_resolved",
    "session_started",
    "turn_retrying",
];

fn platform_data_dir() -> PathBuf {
    dirs::data_dir().unwrap_or_else(|| PathBuf::from("."))
}

/// 新版数据库文件名优先（YoYoCode 启动时会把旧名 rename 过来）。
/// 顺序即优先级：`yoyocode.db` > `yoyocode-dev.db` > `codeg.db` > `codeg-dev.db`。
const DB_NAMES: &[(&str, bool, bool)] = &[
    ("yoyocode.db", false, true),
    ("yoyocode-dev.db", true, true),
    ("codeg.db", false, false),
    ("codeg-dev.db", true, false),
];

fn candidates() -> Vec<(String, PathBuf)> {
    let mut out = Vec::new();
    if let Ok(dir) = std::env::var("CODEG_DATA_DIR") {
        if !dir.trim().is_empty() {
            out.push(("CODEG_DATA_DIR".into(), PathBuf::from(dir)));
        }
    }
    // 注意：CODEG_HOME 只影响 pets/uploads 等根目录，不影响数据库位置。
    // 新版 YoYoCode 的 DB 目录是 CODEG_DATA_DIR 或 <data-dir>/net.lingyun.yoyocode，
    // 把 CODEG_HOME 当候选会误读到 ~/.codeg 下的旧库（配置成功但新版不读）。
    let root = platform_data_dir();
    // YoYoCode 是产品名，内部仍沿用 codeg 标识；桌面版的数据目录是
    // net.lingyun.yoyocode。旧版的 app.codeg 已不再探测（见下方注释）。
    out.push(("YoYoCode".into(), root.join("net.lingyun.yoyocode")));
    // 旧桌面版的 app.codeg 目录不再探测：那边的库 YoYoCode 已经不读了，
    // 探测它只会让用户看到「配置成功但没反应」。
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
    /// candidates() 里的顺序即优先级；同目录内再按新库名/修改时间取优。
    priority: usize,
    dev: bool,
    /// 新版文件名 yoyocode.db / yoyocode-dev.db。
    fresh: bool,
}

fn all_dbs() -> Vec<FoundDb> {
    scan_dbs(candidates())
}

fn scan_dbs(candidates: Vec<(String, PathBuf)>) -> Vec<FoundDb> {
    let mut out = Vec::new();
    for (priority, (label, dir)) in candidates.into_iter().enumerate() {
        for (name, dev, fresh) in DB_NAMES {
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
                    dev: *dev,
                    fresh: *fresh,
                });
            }
        }
    }
    out.sort_by(|a, b| {
        a.priority
            .cmp(&b.priority)
            .then(b.fresh.cmp(&a.fresh))
            .then(b.modified.cmp(&a.modified))
    });
    out
}

pub fn detect() -> Value {
    let dbs = all_dbs();
    // 已按 目录优先级 → 新库名 → 修改时间 排好；第一个非 dev 库就是推荐项。
    let recommended = dbs.iter().find(|db| !db.dev).or_else(|| dbs.first());
    json!({
        "found": dbs.iter().map(|db| json!({
            "label": db.label,
            "path": db.path.to_string_lossy().to_string(),
            "modified": db.modified,
            "bytes": db.bytes,
            "dev": db.dev,
            "fresh": db.fresh,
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

/// 从 webhook URL 里解析本机状态服务端口；只认 `127.0.0.1` / `localhost` 的 `/status`。
fn local_status_port(url: &str) -> Option<u16> {
    if !url.contains("/status") {
        return None;
    }
    let rest = url
        .strip_prefix("http://127.0.0.1:")
        .or_else(|| url.strip_prefix("http://localhost:"))
        .or_else(|| url.strip_prefix("https://127.0.0.1:"))
        .or_else(|| url.strip_prefix("https://localhost:"))?;
    rest.split('/').next()?.parse::<u16>().ok()
}

/// 状态服务换了端口或 token 后，把已经写入的本插件 webhook 同步到新端点。
///
/// 端口被占时 KuroCat 会 +1..+24 顺延并生成新 token，而 YoYoCode 那边仍拿着旧
/// URL → 全部 401，气泡再也不出现。这里只改 URL 形态是本机 `/status` 且端口落在
/// KuroCat 可能使用范围内的记录，其它 webhook 一概不动；没配置过就静默跳过。
pub fn resync_if_configured(configured_port: u16) {
    let Some(url) = crate::status::endpoint()["url"].as_str().map(str::to_string) else {
        return;
    };
    let Ok(path) = resolve_path(None) else { return; };
    let Ok(conn) = connect(&path) else { return; };
    let Ok(mut webhooks) = read_webhooks(&conn) else { return; };
    let mut changed = false;
    for item in &mut webhooks {
        let old = item["url"].as_str().unwrap_or("").to_string();
        let Some(port) = local_status_port(&old) else { continue; };
        if port < configured_port || port > configured_port.saturating_add(24) || old == url {
            continue;
        }
        item["url"] = json!(url);
        if item.get("events").is_none() {
            item["events"] = json!(COMPANION_EVENTS);
        }
        changed = true;
    }
    if changed {
        let _ = write_webhooks(&conn, &webhooks);
    }
}

/// 一键写入 webhook。重复调用是幂等的（先移除旧的本插件 URL 再插入）。
pub fn configure(explicit: Option<&str>) -> Result<Value, String> {
    crate::status::ensure_server()?;
    let endpoint = crate::status::endpoint();
    let url = endpoint["url"]
        .as_str()
        .ok_or_else(|| "状态服务未启动".to_string())?
        .to_string();
    // 端口取状态服务的实际监听端口（配置端口被占时会自动回退到备用端口）。
    let port = crate::status::active_port();
    let path = resolve_path(explicit)?;
    let conn = connect(&path)?;
    let mut webhooks = read_webhooks(&conn)?;
    webhooks.retain(|item| {
        let old = item["url"].as_str().unwrap_or("");
        !is_ours(old, port)
    });
    // events 是本 webhook 独立的事件白名单：只投给它自己，不会打开任何
    // 消息渠道的全局事件列表。旧版插件写入的无 events 配置会被上面移除。
    webhooks.push(json!({
        "url": url,
        "enabled": true,
        "events": COMPANION_EVENTS.to_vec(),
    }));
    write_webhooks(&conn, &webhooks)?;

    Ok(json!({
        "ok": true,
        "database": path.to_string_lossy().to_string(),
        "url": url,
        "totalWebhooks": webhooks.len(),
        "events": COMPANION_EVENTS,
        "notice": "已写入 YoYoCode 事件 webhook；YoYoCode 会在 30 秒内自动刷新配置，无需重启。",
        "eventFilter": "本 webhook 单独订阅 9 个事件（含 thinking/tool_call 等状态事件）；全局事件列表未改动，其它消息渠道不会被推送。user_prompt_sent 不在订阅内，避免提示词原文外泄。",
    }))
}

/// 撤销一键配置，只删除本插件写入的那条 webhook。
pub fn unconfigure(explicit: Option<&str>) -> Result<Value, String> {
    let port = crate::status::active_port();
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
    fn companion_events_exclude_prompt_text_and_include_status() {
        assert!(
            !COMPANION_EVENTS.contains(&"user_prompt_sent"),
            "must not forward raw prompt text to a webhook"
        );
        for event in [
            "turn_complete",
            "error",
            "permission_request",
            "question_request",
            "thinking",
            "tool_call",
            "permission_resolved",
            "session_started",
            "turn_retrying",
        ] {
            assert!(COMPANION_EVENTS.contains(&event), "missing {event}");
        }
    }

    #[test]
    fn scan_prefers_new_yoyocode_db_name() {
        let dir = std::env::temp_dir().join(format!(
            "kurocat-dbname-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        // 故意让旧名文件"更新"：新版必须仍优先 yoyocode.db，不能按 mtime 选错。
        std::fs::write(dir.join("yoyocode.db"), b"new").unwrap();
        std::fs::write(dir.join("codeg.db"), b"old").unwrap();
        let found = scan_dbs(vec![("test".into(), dir.clone())]);
        assert_eq!(found.len(), 2);
        assert_eq!(found[0].path.file_name().unwrap(), "yoyocode.db");
        assert!(found[0].fresh && !found[0].dev);
        assert!(!found[1].fresh);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn db_name_order_puts_new_files_first() {
        assert_eq!(DB_NAMES[0].0, "yoyocode.db");
        assert_eq!(DB_NAMES[1].0, "yoyocode-dev.db");
        assert_eq!(DB_NAMES[2].0, "codeg.db");
        assert!(DB_NAMES[0].2 && DB_NAMES[1].2);
        assert!(!DB_NAMES[2].2 && !DB_NAMES[3].2);
        assert!(DB_NAMES[1].1 && DB_NAMES[3].1);
    }

    #[test]
    fn candidates_only_use_yoyocode_data_dir() {
        let names: Vec<String> = candidates()
            .iter()
            .map(|(_, p)| p.file_name().unwrap_or_default().to_string_lossy().to_string())
            .collect();
        assert!(
            names.iter().any(|n| n == "net.lingyun.yoyocode"),
            "必须探测 YoYoCode 的数据目录"
        );
        // 旧桌面版的 app.codeg 不再探测：那边的库 YoYoCode 根本不读，
        // 探测它只会让用户看到「配置成功但没反应」。
        assert!(
            !names.iter().any(|n| n == "app.codeg"),
            "不应再探测旧桌面版目录"
        );
    }

    #[test]
    fn candidates_ignore_codeg_home() {
        // CODEG_HOME 只管 pets/uploads；把 ~/.codeg 当 DB 候选会读到旧库。
        static ENV_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());
        let _guard = ENV_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let previous = std::env::var_os("CODEG_HOME");
        let marker = "D:/__kurocat_codeg_home_should_not_be_a_db_dir__";
        std::env::set_var("CODEG_HOME", marker);
        let list = candidates();
        match previous {
            Some(value) => std::env::set_var("CODEG_HOME", value),
            None => std::env::remove_var("CODEG_HOME"),
        }
        assert!(
            list.iter().all(|(_, p)| !p.starts_with(marker)),
            "CODEG_HOME 不应进入数据库候选目录"
        );
    }

    #[test]
    fn local_status_port_only_matches_our_webhook_urls() {
        assert_eq!(
            local_status_port("http://127.0.0.1:27423/status?token=abc"),
            Some(27423)
        );
        assert_eq!(
            local_status_port("http://localhost:27422/status?token=abc"),
            Some(27422)
        );
        assert_eq!(local_status_port("https://example.com/hook"), None);
        assert_eq!(local_status_port("http://127.0.0.1:27422/other"), None);
    }
}
