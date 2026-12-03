//! 本机状态服务：接收 AI 编程客户端的进度推送，供宠物窗口轮询显示气泡。
//!
//! 两个来源共用同一个端点：
//!   1. YoYoCode 的 chat-event webhook（POST 的 JSON 带 source:"codeg"）；
//!   2. 通用 hook（Claude Code / Cursor / 自定义脚本）推送的简化状态 JSON。
//! 只监听 127.0.0.1，带随机 token，请求体不落盘、不转发到外网。

use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, OnceLock};

#[derive(Clone, Debug)]
pub struct AgentStatus {
    pub id: String,
    pub agent: String,
    pub state: String,
    pub title: String,
    pub detail: String,
    pub ts: u64,
}

static STATUSES: Mutex<Vec<AgentStatus>> = Mutex::new(Vec::new());
static TOKEN: OnceLock<String> = OnceLock::new();
static SERVER: AtomicBool = AtomicBool::new(false);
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
    let settings = crate::store::settings();
    let port = settings["statusPort"].as_u64().unwrap_or(27422) as u16;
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

/// 启动（或复用）状态服务。首次调用时同步 bind，失败立刻返回错误文案。
pub fn ensure_server() -> Result<Value, String> {
    let settings = crate::store::settings();
    if !settings["statusEnabled"].as_bool().unwrap_or(true) {
        return Ok(json!({ "enabled": false, "running": false }));
    }
    if SERVER.load(Ordering::SeqCst) {
        return Ok(endpoint_json());
    }
    let port = settings["statusPort"].as_u64().unwrap_or(27422) as u16;
    let token = random_token();
    let server = tiny_http::Server::http(("127.0.0.1", port))
        .map_err(|e| format!("状态服务端口 {port} 启动失败：{e}"))?;
    let _ = TOKEN.set(token.clone());
    SERVER.store(true, Ordering::SeqCst);
    if let Ok(mut error) = ERROR.lock() {
        *error = None;
    }

    let info = endpoint_json();
    let _ = std::fs::write(
        endpoint_file(),
        serde_json::to_string_pretty(&info).unwrap_or_default(),
    );

    std::thread::Builder::new()
        .name("kurocat-status-http".into())
        .spawn(move || {
            for request in server.incoming_requests() {
                handle(request, &token);
            }
        })
        .map_err(|e| e.to_string())?;
    Ok(info)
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

    let id = if conversation.is_empty() {
        agent.clone()
    } else {
        format!("{agent}:{conversation}")
    };
    let status = AgentStatus {
        id,
        agent,
        state: state.into(),
        title: title.chars().take(60).collect(),
        detail: detail.chars().take(160).collect(),
        ts: crate::store::now_ms(),
    };
    set_status(status);
    true
}

pub fn set_status(status: AgentStatus) {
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
        state: clean_state(state).into(),
        title: text.chars().take(60).collect(),
        detail: String::new(),
        ts: crate::store::now_ms(),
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
                        "state": item.state,
                        "title": item.title,
                        "detail": item.detail,
                        "ts": item.ts,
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
            clear(agent);
        }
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
