//! 本机状态服务：接收 AI 编程客户端的进度推送，供宠物窗口轮询显示气泡。
//!
//! 两个来源共用同一个端点：
//!   1. YoYoCode 的 chat-event webhook（POST 的 JSON 带 source:"codeg"）；
//!   2. 通用 hook（Claude Code / Cursor / 自定义脚本）推送的简化状态 JSON。
//! 只监听 127.0.0.1，带随机 token，请求体不落盘、不转发到外网。

use serde_json::{json, Value};
use std::collections::HashMap;
use std::io::{Read, Write};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

#[derive(Clone, Debug)]
pub struct AgentStatus {
    pub id: String,
    pub agent: String,
    /// 当前会话选中的模型（YoYoCode webhook 的 model_id）。简化协议可为空。
    pub model: String,
    /// 原始动作名（thinking / tool_call / turn_complete …），供气泡显示「动作」。
    pub event: String,
    pub state: String,
    pub title: String,
    pub detail: String,
    pub ts: u64,
    /// 这条状态归哪只猫显示。多猫上屏时只随机挑一只，避免每个窗口都弹同一个气泡。
    pub owner: Option<String>,
}

static STATUSES: Mutex<Vec<AgentStatus>> = Mutex::new(Vec::new());
static TOKEN: OnceLock<String> = OnceLock::new();
static SERVER: AtomicBool = AtomicBool::new(false);
static SERVER_STOP: AtomicBool = AtomicBool::new(false);
/// 保留 Server 的可唤醒句柄与线程句柄，停机时 unblock + join，
/// 否则 tiny_http 的接收线程会随 DLL 一起残留在旧代码里。
static SERVER_HANDLE: Mutex<Option<std::thread::JoinHandle<()>>> = Mutex::new(None);
static SERVER_SHARED: Mutex<Option<Arc<tiny_http::Server>>> = Mutex::new(None);
static ERROR: Mutex<Option<String>> = Mutex::new(None);
static LAST_EVENT: Mutex<u64> = Mutex::new(0);

fn random_token() -> String {
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(1) as u64;
    let pid = std::process::id() as u64;
    let mixed = nanos
        .wrapping_mul(0x9e37_79b9_7f4a_7c15)
        ^ pid.wrapping_mul(0xbf58_476d_1ce4_e5b9);
    format!("{mixed:016x}{:016x}", nanos ^ pid)
}

fn endpoint_file() -> std::path::PathBuf {
    crate::store::data_dir().join("endpoint.json")
}

fn endpoint_json() -> Value {
    let port = ACTIVE_PORT.load(Ordering::SeqCst);
    endpoint_json_on(if port == 0 { configured_port() } else { port })
}

/// 端口已被占用时，尝试识别占用者是不是「本插件先前启动、仍活着」的状态服务。
/// 判定依据必须是 endpoint.json 里持久化的 token——只有拿得出同一 token 且
/// /status 返回合法快照的才是我们自己的实例；裸 /health 200 不足以证明归属，
/// 不能把别人的服务当成自己的（否则 webhook 会写到错误的 token 上）。
fn probe_existing(configured: u16) -> Option<(u16, String)> {
    let raw = std::fs::read(endpoint_file()).ok()?;
    let saved: Value = serde_json::from_slice(&raw).ok()?;
    let token = saved["token"].as_str()?.to_string();
    if token.is_empty() {
        return None;
    }
    let saved_port = saved["baseUrl"]
        .as_str()
        .map(parse_saved_port)
        .unwrap_or(0);

    // 端点文件记录的端口、以及当前配置端口都试一遍——多实例时端点文件可能被
    // 后启动的实例覆盖，两个端口都可能是活着的自家服务。
    let mut ports = vec![configured];
    if saved_port != 0 && saved_port != configured {
        ports.push(saved_port);
    }
    for port in ports {
        let addr = std::net::SocketAddr::from(([127, 0, 0, 1], port));
        let Ok(mut stream) = std::net::TcpStream::connect_timeout(&addr, Duration::from_millis(300))
        else {
            continue;
        };
        let _ = stream.set_read_timeout(Some(Duration::from_millis(600)));
        let _ = stream.set_write_timeout(Some(Duration::from_millis(600)));
        let request = format!(
            "GET /status?token={token} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n"
        );
        if stream.write_all(request.as_bytes()).is_err() {
            continue;
        }
        let mut response = String::new();
        if stream.read_to_string(&mut response).is_ok() && probe_response_is_ours(&response) {
            return Some((port, token));
        }
    }
    None
}

/// baseUrl 形如 http://127.0.0.1:27422/status：先去掉 scheme 与路径，再取端口。
fn parse_saved_port(base_url: &str) -> u16 {
    base_url
        .split("//")
        .nth(1)
        .and_then(|rest| rest.split('/').next())
        .and_then(|authority| authority.rsplit(':').next())
        .and_then(|p| p.parse::<u16>().ok())
        .unwrap_or(0)
}

/// 只有拿到 200 + 带 statuses 字段的合法 JSON 快照，才认定为自家状态服务。
fn probe_response_is_ours(response: &str) -> bool {
    let mut sections = response.splitn(2, "\r\n\r\n");
    let head = sections.next().unwrap_or("");
    let body = sections.next().unwrap_or("");
    if !head.starts_with("HTTP/1.1 200") && !head.starts_with("HTTP/1.0 200") {
        return false;
    }
    serde_json::from_str::<Value>(body.trim())
        .map(|v| v.get("statuses").is_some())
        .unwrap_or(false)
}

fn reuse_existing(port: u16) -> Option<Value> {
    // 并发启动时，bind 成功的线程可能还没来得及写 endpoint.json / 拉起响应线程；
    // 失败方稍等再探，避免把「自己人」误判成占用。
    let mut found = None;
    for _ in 0..5 {
        if let Some(hit) = probe_existing(port) {
            found = Some(hit);
            break;
        }
        std::thread::sleep(Duration::from_millis(80));
    }
    let (reuse_port, token) = found?;
    let _ = TOKEN.set(token);
    ACTIVE_PORT.store(reuse_port, Ordering::SeqCst);
    SERVER.store(true, Ordering::SeqCst);
    if let Ok(mut error) = ERROR.lock() {
        *error = None;
    }
    let mut info = endpoint_json();
    info["reused"] = json!(true);
    Some(info)
}

/// 当前实际监听端口。可能与设置里的 statusPort 不同——端口被占时会自动改用备用端口。
static ACTIVE_PORT: std::sync::atomic::AtomicU16 = std::sync::atomic::AtomicU16::new(0);

fn configured_port() -> u16 {
    crate::store::settings()["statusPort"]
        .as_u64()
        .unwrap_or(27422) as u16
}

/// 当前实际监听端口（配置端口被占时可能是备用端口）。供 webhook 幂等清理使用。
pub fn active_port() -> u16 {
    let port = ACTIVE_PORT.load(Ordering::SeqCst);
    if port == 0 {
        configured_port()
    } else {
        port
    }
}

fn endpoint_json_on(port: u16) -> Value {
    let settings = crate::store::settings();
    let token = TOKEN.get().cloned().unwrap_or_default();
    let error = ERROR.lock().ok().and_then(|e| e.clone());
    json!({
        "enabled": settings["statusEnabled"].as_bool().unwrap_or(true),
        "url": format!("http://127.0.0.1:{port}/status?token={token}"),
        "baseUrl": format!("http://127.0.0.1:{port}/status"),
        "token": token,
        "running": SERVER.load(Ordering::SeqCst),
        "error": error,
    })
}

fn spawn_server(server: tiny_http::Server, port: u16, token: String) -> Result<Value, String> {
    let _ = TOKEN.set(token.clone());
    ACTIVE_PORT.store(port, Ordering::SeqCst);
    SERVER.store(true, Ordering::SeqCst);
    SERVER_STOP.store(false, Ordering::SeqCst);
    if let Ok(mut error) = ERROR.lock() {
        *error = None;
    }

    let info = endpoint_json_on(port);
    let _ = std::fs::write(
        endpoint_file(),
        serde_json::to_string_pretty(&info).unwrap_or_default(),
    );

    let shared = Arc::new(server);
    let worker = Arc::clone(&shared);
    let thread = std::thread::Builder::new()
        .name("kurocat-status-http".into())
        .spawn(move || loop {
            if SERVER_STOP.load(Ordering::SeqCst) {
                break;
            }
            match worker.recv_timeout(Duration::from_millis(200)) {
                Ok(Some(request)) => handle(request, &token),
                Ok(None) => continue,
                // unblock() 或监听器被关闭：退出线程，别把代码留在已卸载的 DLL 里。
                Err(_) => break,
            }
        })
        .map_err(|e| e.to_string())?;
    if let Ok(mut slot) = SERVER_SHARED.lock() {
        *slot = Some(shared);
    }
    if let Ok(mut slot) = SERVER_HANDLE.lock() {
        *slot = Some(thread);
    }
    Ok(info)
}

/// 停掉状态服务并等待线程退出。宿主显式重载插件时调用。
pub fn shutdown() -> bool {
    SERVER_STOP.store(true, Ordering::SeqCst);
    if let Ok(guard) = SERVER_SHARED.lock() {
        if let Some(server) = guard.as_ref() {
            server.unblock();
        }
    }
    let joined = match SERVER_HANDLE.lock() {
        Ok(mut slot) => match slot.take() {
            Some(thread) => thread.join().is_ok(),
            None => true,
        },
        Err(_) => false,
    };
    if let Ok(mut guard) = SERVER_SHARED.lock() {
        *guard = None;
    }
    SERVER.store(false, Ordering::SeqCst);
    ACTIVE_PORT.store(0, Ordering::SeqCst);
    joined
}

/// 启动（或复用）状态服务。
///
/// 端口被占用是常态：本插件热重载、OTools 开多个窗口、旧实例线程未退。直接报
/// os error 10048 会让「一键配置」完全不可用。策略依次为：
///   1. 已有服务在跑（SERVER=true）→ 直接返回；
///   2. 端点文件记录的旧实例仍活着（token 校验通过）→ 复用；
///   3. 配置端口 bind 失败 → 依次尝试 +1..+N 的备用端口，起全新服务并更新端点文件；
///   4. 全部失败才返回可操作错误。
pub fn ensure_server() -> Result<Value, String> {
    let settings = crate::store::settings();
    if !settings["statusEnabled"].as_bool().unwrap_or(true) {
        return Ok(json!({ "enabled": false, "running": false }));
    }
    if SERVER.load(Ordering::SeqCst) {
        return Ok(endpoint_json());
    }

    let configured = configured_port();
    // 2) 先试端点文件记录的旧实例（同 token + 合法快照才算自己人）。
    if let Some(reused) = reuse_existing(configured) {
        return Ok(reused);
    }

    // 3) 从配置端口开始，最多再试 24 个备用端口。
    let mut last_error = String::new();
    for offset in 0..=24u16 {
        let port = configured.wrapping_add(offset);
        if port == 0 {
            continue;
        }
        let token = random_token();
        match tiny_http::Server::http(("127.0.0.1", port)) {
            Ok(server) => {
                let mut info = spawn_server(server, port, token)?;
                if offset > 0 {
                    info["fallbackPort"] = json!(true);
                    info["notice"] = json!(format!(
                        "端口 {configured} 被占用，已自动改用 {port}；webhook 端点已更新。"
                    ));
                }
                // 新端口/新 token 会让已写入的 YoYoCode webhook 全部 401，必须跟着改。
                crate::yoyocode::resync_if_configured(configured);
                return Ok(info);
            }
            Err(e) => {
                last_error = e.to_string();
                // 只有「地址已占用」才继续换端口；其它错误（权限/地址非法）直接报。
                let occupied = e.to_string().contains("10048")
                    || e.to_string().contains("Address already in use")
                    || e.to_string().contains("address in use");
                if !occupied {
                    return Err(format!("状态服务端口 {port} 启动失败：{e}"));
                }
            }
        }
    }
    Err(format!(
        "状态服务端口 {configured} 及其后 24 个端口都被占用，请到插件设置里手动指定一个空闲端口后重试。原错误：{last_error}"
    ))
}

pub fn endpoint() -> Value {
    endpoint_json()
}

pub fn restart_hint() -> Value {
    json!({
        "message": "状态服务随宿主进程运行；修改端口后需重启 OTools 或重新加载插件。",
        "endpointFile": endpoint_file().to_string_lossy().to_string(),
    })
}

fn handle(mut request: tiny_http::Request, token: &str) {
    let url = request.url().to_string();
    let path = url.split('?').next().unwrap_or("");
    let query = url.split_once('?').map(|(_, q)| q).unwrap_or("");
    let url_token = query
        .split('&')
        .find_map(|part| part.strip_prefix("token="))
        .unwrap_or("");
    let header_token = request
        .headers()
        .iter()
        .find(|h| h.field.equiv("x-kurocat-token"))
        .map(|h| h.value.as_str().to_string())
        .unwrap_or_default();

    if path == "/health" {
        let response = tiny_http::Response::from_string("ok");
        let _ = request.respond(response);
        return;
    }
    if token.is_empty() || (url_token != token && header_token != token) {
        let response = tiny_http::Response::from_string("unauthorized").with_status_code(401);
        let _ = request.respond(response);
        return;
    }
    if path != "/status" && path != "/event" && path != "/status/" {
        let response = tiny_http::Response::from_string("not found").with_status_code(404);
        let _ = request.respond(response);
        return;
    }

    match request.method() {
        tiny_http::Method::Get => {
            let body = serde_json::to_string(&snapshot()).unwrap_or_default();
            let response = tiny_http::Response::from_string(body)
                .with_header(tiny_http::Header::from_bytes(&b"Content-Type"[..], &b"application/json"[..]).unwrap());
            let _ = request.respond(response);
        }
        tiny_http::Method::Post => {
            let mut raw = String::new();
            let _ = request.as_reader().read_to_string(&mut raw);
            let parsed: Value = serde_json::from_str(&raw).unwrap_or(Value::Null);
            let pushed = ingest(&parsed);
            let body = serde_json::to_string(&json!({ "ok": true, "pushed": pushed })).unwrap_or_default();
            let response = tiny_http::Response::from_string(body)
                .with_header(tiny_http::Header::from_bytes(&b"Content-Type"[..], &b"application/json"[..]).unwrap());
            let _ = request.respond(response);
        }
        _ => {
            let response = tiny_http::Response::from_string("method not allowed").with_status_code(405);
            let _ = request.respond(response);
        }
    }
}

fn clean_state(state: &str) -> &'static str {
    match state {
        "thinking" => "thinking",
        "waiting" => "waiting",
        "done" => "done",
        "error" => "error",
        _ => "working",
    }
}

fn pick<'a>(payload: &'a Value, keys: &[&str]) -> Option<&'a Value> {
    keys.iter()
        .find_map(|key| payload.get(*key).filter(|v| !v.is_null()))
}

/// 把外部 payload 归一化成一条状态。未识别的字段一律忽略。
pub fn ingest(payload: &Value) -> bool {
    if !payload.is_object() {
        return false;
    }
    let source = payload["source"].as_str().unwrap_or("");
    let raw_event = pick(payload, &["event", "hook_event_name"])
        .and_then(Value::as_str)
        .unwrap_or("");
    let conversation = pick(payload, &["conversation_id", "session_id"])
        .and_then(Value::as_str)
        .map(str::to_string)
        .or_else(|| {
            payload["conversation_id"]
                .as_i64()
                .map(|id| format!("codeg-{id}"))
        })
        .unwrap_or_default();
    let agent = pick(payload, &["agent_name", "agent", "agent_type"])
        .and_then(Value::as_str)
        .unwrap_or("AI")
        .to_string();
    // YoYoCode webhook 的 model_id（当前会话选中的模型）；简化协议可缺省。
    let model = pick(payload, &["model_id", "model", "modelId"])
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    // webhook 的 fields 是 [{label,value}]：把 kind/status/attempt 等动作细节拼进
    // detail，气泡就能显示「调用工具 · read_file · running」而不是光秃秃的标题。
    let field_detail = payload["fields"]
        .as_array()
        .map(|items| {
            items
                .iter()
                .filter_map(|item| {
                    let label = item["label"].as_str().unwrap_or("");
                    let value = item["value"].as_str()?;
                    if value.is_empty() {
                        return None;
                    }
                    Some(format!("{label}={value}"))
                })
                .collect::<Vec<_>>()
                .join(" · ")
        })
        .unwrap_or_default();
    // 委派子会话在气泡上标出来，避免和主会话的状态混在一起看不懂。
    let sub_session = payload["session_kind"].as_str() == Some("sub_session");

    // 简化协议：{"agent":"Codex","state":"thinking","text":"..."}
    let (state, title, detail) = if source == "codeg" || raw_event.starts_with("turn_") || raw_event == "permission_request" || raw_event == "question_request" || raw_event == "error" {
        match raw_event {
            "turn_complete" => ("done", "完成任务", payload["title"].as_str().unwrap_or("")),
            "error" => ("error", "出错", payload["body"].as_str().unwrap_or("")),
            "permission_request" => ("waiting", "等待授权", payload["body"].as_str().unwrap_or("")),
            "question_request" => ("waiting", "等待回答", payload["body"].as_str().unwrap_or("")),
            "user_prompt_sent" => ("thinking", "正在思考", ""),
            // YoYoCode webhook-only 状态事件（只在编程伴侣订阅时才会收到）
            "thinking" => ("thinking", "正在思考", payload["body"].as_str().unwrap_or("")),
            "tool_call" => ("working", "调用工具", payload["body"].as_str().unwrap_or("")),
            "permission_resolved" => ("working", "授权已处理", payload["body"].as_str().unwrap_or("")),
            "session_started" => ("working", "会话已开始", payload["title"].as_str().unwrap_or("")),
            "turn_retrying" => ("thinking", "自动重试", payload["body"].as_str().unwrap_or("")),
            "" => ("working", "正在工作", ""),
            _ => ("working", raw_event, payload["body"].as_str().unwrap_or("")),
        }
    } else {
        let state = clean_state(payload["state"].as_str().unwrap_or("working"));
        let title = payload["title"].as_str().unwrap_or("");
        let detail = pick(payload, &["text", "detail"])
            .and_then(Value::as_str)
            .unwrap_or("");
        (state, title, detail)
    };

    // 正文（body）才是「具体信息」（如 Read file xxx.ts / 正在搜索 xxx）；
    // conversation_title 只是会话名称。旧逻辑让会话标题覆盖 body，导致气泡
    // 永远只显示会话名、看不到 AI 当前在做什么，看起来像上游没发具体信息。
    // 现在：正文优先，会话标题作为补充，fields 细节再追加。
    let conversation_title = payload["conversation_title"].as_str().unwrap_or("");
    let mut rich_detail = String::new();
    if sub_session {
        rich_detail.push_str("[子会话] ");
    }
    if !detail.is_empty() {
        rich_detail.push_str(detail);
    }
    if !conversation_title.is_empty() {
        if !rich_detail.is_empty() && rich_detail != conversation_title {
            rich_detail.push_str(" · ");
        }
        rich_detail.push_str(conversation_title);
    }
    if !field_detail.is_empty() {
        if !rich_detail.is_empty() {
            rich_detail.push_str(" · ");
        }
        rich_detail.push_str(&field_detail);
    }

    let id = if conversation.is_empty() {
        agent.clone()
    } else {
        format!("{agent}:{conversation}")
    };
    let status = AgentStatus {
        id,
        agent,
        model,
        event: raw_event.to_string(),
        state: state.into(),
        title: title.chars().take(60).collect(),
        // detail 已是「具体动作 · 会话名 · fields」；气泡 7.5px 字号 2 行约能放
        // 60+ 字符，限长 66 避免 CSS 省略号把关键信息（开头的动作）截掉。
        detail: rich_detail.chars().take(66).collect(),
        ts: crate::store::now_ms(),
        owner: None,
    };
    set_status(status);
    true
}

/// 多猫上屏时把状态派给一只猫：同一个 agent id 沿用上一次的归属，
/// 新会话才重新随机，避免气泡在几只猫之间乱跳。
fn pick_owner(status: &AgentStatus, previous: Option<&AgentStatus>) -> Option<String> {
    if status.owner.is_some() {
        return status.owner.clone();
    }
    if let Some(owner) = previous.and_then(|item| item.owner.clone()) {
        return Some(owner);
    }
    let cats = crate::store::cat_ids();
    if cats.len() < 2 {
        return cats.first().cloned();
    }
    // 用 nanos 打散，省一个 rand 依赖
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|value| value.subsec_nanos() as usize)
        .unwrap_or(0);
    let mixed = nanos.wrapping_add(status.id.bytes().map(|b| b as usize).sum::<usize>());
    cats.get(mixed % cats.len()).cloned()
}

pub fn set_status(mut status: AgentStatus) {
    // 先读上一次的归属再动锁：pick_owner 会去 store 里取猫列表，
    // 在持有 STATUSES 锁时跨模块加锁容易死锁/毒化（曾经把整组状态测试带崩）。
    let previous = STATUSES
        .lock()
        .ok()
        .and_then(|list| list.iter().find(|item| item.id == status.id).cloned());
    status.owner = pick_owner(&status, previous.as_ref());
    if let Ok(mut list) = STATUSES.lock() {
        list.retain(|item| item.id != status.id);
        list.push(status);
        let now = crate::store::now_ms();
        list.retain(|item| now.saturating_sub(item.ts) < 120_000);
        while list.len() > 4 {
            let index = list
                .iter()
                .enumerate()
                .min_by_key(|(_, item)| item.ts)
                .map(|(i, _)| i)
                .unwrap_or(0);
            list.remove(index);
        }
    }
    if let Ok(mut last) = LAST_EVENT.lock() {
        *last = crate::store::now_ms();
    }
}

pub fn inject(agent: &str, state: &str, text: &str) -> Value {
    let status = AgentStatus {
        id: agent.to_string(),
        agent: agent.to_string(),
        model: String::new(),
        event: String::new(),
        state: clean_state(state).into(),
        title: text.chars().take(60).collect(),
        detail: String::new(),
        ts: crate::store::now_ms(),
        owner: None,
    };
    set_status(status);
    snapshot()
}

pub fn clear(id: &str) -> Value {
    if let Ok(mut list) = STATUSES.lock() {
        list.retain(|item| item.id != id);
    }
    snapshot()
}

pub fn clear_all() -> Value {
    if let Ok(mut list) = STATUSES.lock() {
        list.clear();
    }
    snapshot()
}

pub fn snapshot() -> Value {
    let now = crate::store::now_ms();
    let list: Vec<Value> = STATUSES
        .lock()
        .map(|items| {
            items
                .iter()
                .filter(|item| now.saturating_sub(item.ts) < 120_000)
                .map(|item| {
                    json!({
                        "id": item.id,
                        "agent": item.agent,
                        "model": item.model,
                        "event": item.event,
                        "state": item.state,
                        "title": item.title,
                        "detail": item.detail,
                        "ts": item.ts,
                        "owner": item.owner,
                    })
                })
                .collect()
        })
        .unwrap_or_default();
    let last = LAST_EVENT.lock().map(|v| *v).unwrap_or(0);
    json!({ "statuses": list, "lastEvent": last })
}

/// 供 UI 展示的 hook 命令片段（不执行 shell）。
pub fn hook_command() -> String {
    let endpoint = endpoint();
    let url = endpoint["url"].as_str().unwrap_or("");
    format!(
        "curl -sS -X POST '{url}' -H 'Content-Type: application/json' \\\n  -d '{{\"agent\":\"My AI\",\"state\":\"working\",\"title\":\"开始工作\"}}'"
    )
}

pub fn stats() -> HashMap<&'static str, usize> {
    let mut map = HashMap::new();
    map.insert("total", STATUSES.lock().map(|v| v.len()).unwrap_or(0));
    map
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_saved_port_handles_path_and_query() {
        assert_eq!(parse_saved_port("http://127.0.0.1:27422/status"), 27422);
        assert_eq!(parse_saved_port("http://127.0.0.1:28000/status?token=abc"), 28000);
        assert_eq!(parse_saved_port("http://127.0.0.1/status"), 0);
    }

    #[test]
    fn probe_only_accepts_our_own_200_snapshot() {
        let good = "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\r\n{\"statuses\":[],\"lastEvent\":0}";
        assert!(probe_response_is_ours(good));
        // 401 说明对面不是我们（token 不匹配）——绝不能复用。
        assert!(!probe_response_is_ours("HTTP/1.1 401 Unauthorized\r\n\r\nunauthorized"));
        // 200 但不是 JSON 快照（例如别的 HTTP 服务）也不能复用。
        assert!(!probe_response_is_ours("HTTP/1.1 200 OK\r\n\r\nhello"));
        assert!(!probe_response_is_ours("HTTP/1.1 200 OK\r\n\r\n{\"ok\":true}"));
    }

    #[test]
    fn codeg_webhook_maps_to_status() {
        let payload = json!({
            "source": "codeg",
            "event": "permission_request",
            "agent_name": "Claude Code",
            "conversation_id": 42,
            "body": "需要授权写入文件",
        });
        assert!(ingest(&payload));
        let snap = snapshot();
        let item = snap["statuses"]
            .as_array()
            .unwrap()
            .iter()
            .find(|item| item["agent"] == "Claude Code")
            .expect("codeg status should be present");
        assert_eq!(item["state"], "waiting");
        assert_eq!(item["title"], "等待授权");
        clear_all();
    }

    #[test]
    fn companion_status_events_map_to_states() {
        // STATUSES 是进程级全局；用专属 agent 名，避免与其它并行测试串扰。
        let agent = "CompanionMapTest";
        for (event, expected_state, expected_title) in [
            ("thinking", "thinking", "正在思考"),
            ("tool_call", "working", "调用工具"),
            ("permission_resolved", "working", "授权已处理"),
            ("session_started", "working", "会话已开始"),
            ("turn_retrying", "thinking", "自动重试"),
        ] {
            assert!(ingest(&json!({
                "source": "codeg",
                "event": event,
                "agent_name": agent,
                "conversation_id": 7,
                "body": "detail",
                "title": "title"
            })));
            let snap = snapshot();
            let item = snap["statuses"]
                .as_array()
                .unwrap()
                .iter()
                .find(|item| item["agent"] == agent)
                .unwrap_or_else(|| panic!("status missing for {event}"));
            assert_eq!(item["state"], expected_state, "event {event}");
            assert_eq!(item["title"], expected_title, "event {event}");
            assert_eq!(item["event"], event, "event name should be preserved");
            clear(agent);
        }
    }

    #[test]
    fn webhook_carries_model_action_details_and_session_kind() {
        let agent = "ModelDetailTest";
        assert!(ingest(&json!({
            "source": "codeg",
            "event": "tool_call",
            "agent_name": agent,
            "model_id": "claude-sonnet-4-5",
            "conversation_id": 42,
            "conversation_title": "修复登录 Bug",
            "session_kind": "sub_session",
            "body": "Read file",
            "fields": [
                {"label": "kind", "value": "read_file"},
                {"label": "status", "value": "running"}
            ]
        })));
        let snap = snapshot();
        let item = snap["statuses"]
            .as_array()
            .unwrap()
            .iter()
            .find(|item| item["agent"] == agent)
            .expect("status should be present");
        assert_eq!(item["model"], "claude-sonnet-4-5");
        assert_eq!(item["event"], "tool_call");
        let detail = item["detail"].as_str().unwrap();
        assert!(detail.starts_with("[子会话]"), "detail: {detail}");
        // body（具体动作）不能被会话标题覆盖：气泡必须显示 AI 在做什么。
        assert!(detail.contains("Read file"), "detail: {detail}");
        assert!(detail.contains("修复登录 Bug"), "detail: {detail}");
        assert!(detail.contains("kind=read_file"), "detail: {detail}");
        assert!(detail.contains("status=running"), "detail: {detail}");
        clear(agent);
    }

    #[test]
    fn body_is_kept_before_conversation_title() {
        let agent = "BodyDetailTest";
        assert!(ingest(&json!({
            "source": "codeg",
            "event": "tool_call",
            "agent_name": agent,
            "conversation_title": "修复登录 Bug",
            "body": "Read file src/auth/login.ts"
        })));
        let snap = snapshot();
        let item = snap["statuses"]
            .as_array()
            .unwrap()
            .iter()
            .find(|item| item["agent"] == agent)
            .expect("status should be present");
        let detail = item["detail"].as_str().unwrap();
        assert!(
            detail.find("Read file").unwrap() < detail.find("修复登录 Bug").unwrap(),
            "具体动作应排在会话名称之前，detail: {detail}"
        );
        clear(agent);
    }

    #[test]
    fn simplified_status_is_accepted() {
        assert!(ingest(&json!({"agent":"Codex","state":"done","text":"完成"})));
        let snap = snapshot();
        let item = snap["statuses"]
            .as_array()
            .unwrap()
            .iter()
            .find(|item| item["agent"] == "Codex")
            .expect("simplified status should be present");
        assert_eq!(item["state"], "done");
        clear_all();
    }
}
