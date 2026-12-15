//! KuroCat 桌宠插件的原生后端。
//!
//! 职责：全局输入钩子、猫咪/设置存储、本机 AI 状态服务、宿主 MCP 网关工具、
//! YoYoCode 事件 webhook 一键配置。前端是原生 HTML + ES Modules，
//! 通过 window.otools.invoke() 或 native_plugin_invoke 调到这里的 dispatch。

pub mod hook;
#[cfg(target_os = "macos")]
mod macos_window;
pub mod mcp;
pub mod smart_click;
pub mod sound;
pub mod status;
pub mod store;
pub mod window;
pub mod yoyocode;

use serde_json::{json, Value};

fn payload_field<'a>(payload: &'a Value, key: &str) -> Option<&'a Value> {
    payload
        .get(key)
        .or_else(|| payload.get("payload")?.get(key))
}

fn string_arg(payload: &Value, key: &str) -> String {
    payload_field(payload, key)
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string()
}

fn object_arg(payload: &Value, key: &str) -> Value {
    payload_field(payload, key)
        .cloned()
        .unwrap_or_else(|| json!({}))
}

fn ok(value: Value) -> Value {
    json!({ "ok": true, "data": value })
}

fn err(message: impl std::fmt::Display) -> Value {
    json!({ "ok": false, "error": message.to_string() })
}

pub fn dispatch(method: &str, payload: Value) -> Value {
    match method {
        "kuro_ping" => ok(json!({ "pong": true, "version": env!("CARGO_PKG_VERSION") })),
        "kuro_state" => ok(json!({
            "cats": store::snapshot(),
            "activeCat": store::active_cat(),
            "statuses": status::snapshot(),
            "hook": hook::status(),
            "endpoint": status::endpoint(),
            "platform": std::env::consts::OS,
            // 新窗口拿它当轮询起点，避免重放历史动作（否则召唤全部时所有猫一起要猫条）。
            "actionSeq": store::action_seq(),
        })),
        "kuro_active_cat" => ok(store::active_cat()),
        "kuro_cat_schema" => ok(store::schema()),
        "kuro_poll_input" => {
            let after = payload_field(&payload, "after")
                .and_then(Value::as_u64)
                .unwrap_or(0);
            let limit = payload_field(&payload, "limit")
                .and_then(Value::as_u64)
                .unwrap_or(120)
                .min(400) as usize;
            ok(hook::poll(after, limit))
        }
        "kuro_poll_actions" => {
            let after = payload_field(&payload, "after")
                .and_then(Value::as_u64)
                .unwrap_or(0);
            ok(store::poll_actions(after))
        }
        "kuro_set_settings" => match store::update_settings(object_arg(&payload, "patch")) {
            Ok(value) => ok(value),
            Err(e) => err(e),
        },
        "kuro_set_peek_cat" => {
            let cat_id = string_arg(&payload, "catId");
            let on = payload_field(&payload, "on")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            match store::set_peek_cat(&cat_id, on) {
                Ok(value) => ok(value),
                Err(e) => err(e),
            }
        }
        "kuro_peek_cat" => ok(json!({
            "catId": string_arg(&payload, "catId"),
            "on": store::peek_for(&string_arg(&payload, "catId")),
        })),
        "kuro_upsert_cat" => {
            let activate = payload_field(&payload, "activate")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            match store::upsert_cat(object_arg(&payload, "cat"), activate) {
                Ok(value) => ok(value),
                Err(e) => err(e),
            }
        }
        "kuro_patch_cat" => {
            match store::patch_cat(&string_arg(&payload, "id"), object_arg(&payload, "patch")) {
                Ok(value) => ok(value),
                Err(e) => err(e),
            }
        }
        "kuro_delete_cat" => match store::delete_cat(&string_arg(&payload, "id")) {
            Ok(value) => ok(json!(value)),
            Err(e) => err(e),
        },
        "kuro_switch_cat" => match store::switch_cat(&string_arg(&payload, "id")) {
            Ok(value) => ok(value),
            Err(e) => err(e),
        },
        "kuro_trigger_action" => {
            let action = string_arg(&payload, "action");
            if action.is_empty() {
                err("action is required")
            } else {
                let target = string_arg(&payload, "target");
                let target = if target.is_empty() {
                    None
                } else {
                    Some(target.as_str())
                };
                store::push_action_for(&action, target);
                ok(json!({ "triggered": action }))
            }
        }
        "kuro_claim_right_click" => {
            let ts = payload_field(&payload, "ts")
                .and_then(Value::as_u64)
                .unwrap_or(0);
            ok(json!({ "claimed": store::claim_right_click(ts) }))
        }
        "kuro_set_status" => ok(status::inject(
            &string_arg(&payload, "agent"),
            &string_arg(&payload, "state"),
            &string_arg(&payload, "text"),
        )),
        "kuro_clear_status" => ok(status::clear(&string_arg(&payload, "id"))),
        "kuro_clear_status_all" => ok(status::clear_all()),
        "kuro_hook_install" => match hook::install() {
            Ok(value) => ok(value),
            Err(e) => err(e),
        },
        "kuro_hook_status" => ok(hook::status()),
        "kuro_hook_pause" => {
            let paused = payload_field(&payload, "paused")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            ok(hook::set_paused(paused))
        }
        "kuro_endpoint" => match status::ensure_server() {
            Ok(value) => ok(value),
            Err(e) => {
                let mut result = status::endpoint();
                result["error"] = json!(e.to_string());
                ok(result)
            }
        },
        "kuro_hook_command" => ok(json!({ "command": status::hook_command() })),
        "kuro_yoyocode_detect" => ok(yoyocode::detect()),
        "kuro_yoyocode_configure" => {
            let path = string_arg(&payload, "path");
            let explicit = if path.is_empty() {
                None
            } else {
                Some(path.as_str())
            };
            match yoyocode::configure(explicit) {
                Ok(value) => ok(value),
                Err(e) => err(e),
            }
        }
        "kuro_yoyocode_unconfigure" => {
            let path = string_arg(&payload, "path");
            let explicit = if path.is_empty() {
                None
            } else {
                Some(path.as_str())
            };
            match yoyocode::unconfigure(explicit) {
                Ok(value) => ok(value),
                Err(e) => err(e),
            }
        }
        "kuro_window_drag_begin" => {
            let title = string_arg(&payload, "title");
            match window::begin(if title.is_empty() {
                "KuroCat · 桌宠"
            } else {
                &title
            }) {
                Ok(value) => ok(value),
                Err(e) => err(e),
            }
        }
        "kuro_window_drag_move" => match window::move_current() {
            Ok(value) => ok(value),
            Err(e) => err(e),
        },
        "kuro_window_drag_end" => ok(window::end()),
        "kuro_window_visible" => ok(window::visible(&string_arg(&payload, "title"))),
        "kuro_window_hide" => {
            let title = string_arg(&payload, "title");
            match window::hide(if title.is_empty() {
                "KuroCat · 桌宠"
            } else {
                &title
            }) {
                Ok(value) => ok(value),
                Err(e) => err(e),
            }
        }
        "kuro_window_reset_position" => {
            match window::reset_position(&string_arg(&payload, "title")) {
                Ok(value) => ok(value),
                Err(error) => err(error),
            }
        }
        "kuro_window_close" => {
            let title = string_arg(&payload, "title");
            match window::close(if title.is_empty() {
                "KuroCat · 桌宠"
            } else {
                &title
            }) {
                Ok(value) => ok(value),
                Err(e) => err(e),
            }
        }
        "kuro_window_arrange" => match window::arrange(window::PET_TITLE_PREFIX) {
            Ok(value) => ok(value),
            Err(e) => err(e),
        },
        "kuro_window_peek_arrange" => {
            let edge = string_arg(&payload, "edge");
            // 贴边列的垂直间距跟随设置里的渲染缩放，猫放大时也不会叠太多。
            let render_scale = store::settings()
                .get("scale")
                .and_then(Value::as_f64)
                .unwrap_or(1.0);
            let allowed: Vec<String> = payload_field(&payload, "allowedCats")
                .and_then(Value::as_array)
                .map(|items| {
                    items
                        .iter()
                        .filter_map(Value::as_str)
                        .map(str::to_string)
                        .collect()
                })
                .unwrap_or_default();
            let allowed_ref = if allowed.is_empty() { None } else { Some(allowed.as_slice()) };
            match window::peek_arrange(window::PET_TITLE_PREFIX, &edge, render_scale, allowed_ref) {
                Ok(value) => ok(value),
                Err(e) => err(e),
            }
        }
        "kuro_window_roam_step" => match window::roam_step(
            &string_arg(&payload, "title"),
            payload_field(&payload, "dx").and_then(Value::as_i64).unwrap_or(0) as i32,
            payload_field(&payload, "dy").and_then(Value::as_i64).unwrap_or(0) as i32,
        ) {
            Ok(value) => ok(value),
            Err(e) => err(e),
        },
        "kuro_window_bounds" => match window::bounds(&string_arg(&payload, "title")) {
            Ok(value) => ok(value),
            Err(e) => err(e),
        },
        "kuro_cursor" => ok(window::cursor(&string_arg(&payload, "title"))),
        "kuro_sound_claim" => {
            // 多猫上屏时同一按键只让前 N 只猫发声（N = 设置 keySoundPlays，默认 1）
            let keys: Vec<i32> = payload
                .get("keys")
                .and_then(|value| value.as_array())
                .map(|items| items.iter().filter_map(|item| item.as_i64()).map(|v| v as i32).collect())
                .unwrap_or_default();
            let from = string_arg(&payload, "from");
            let limit = store::key_sound_plays();
            ok(json!(sound::claim(&keys, &from, limit)))
        }
        "kuro_smart_click_enable" => ok(smart_click::set_enabled(
            payload_field(&payload, "enabled").and_then(Value::as_bool).unwrap_or(false),
        )),
        "kuro_smart_click" => {
            let box_ = payload_field(&payload, "box").and_then(|value| smart_click::parse_box(Some(value)));
            ok(smart_click::set_box(&string_arg(&payload, "title"), box_))
        }
        "kuro_smart_click_status" => ok(smart_click::status()),
        "__otools_mcp_tools__" => ok(mcp::tools_table()),
        "__otools_mcp_call__" => match mcp::call_tool(&payload) {
            Ok(value) => ok(value),
            Err(e) => err(e),
        },
        "__otools_shutdown__" => {
            // 真的停掉后台线程，宿主才会信任这次握手并安全卸载旧 DLL。
            let hook = hook::shutdown();
            let status = status::shutdown();
            ok(json!({
                "stopped": hook && status,
                "hook": hook,
                "status": status,
            }))
        }
        other => err(format!("Unknown method: {other}")),
    }
}

fn build_response(response: Value, output_len: *mut usize) -> *mut u8 {
    let mut output = serde_json::to_vec(&response)
        .unwrap_or_else(|_| br#"{"ok":false,"error":"serialize failed"}"#.to_vec());
    let len = output.len();
    unsafe {
        *output_len = len;
    }
    let ptr = output.as_mut_ptr();
    std::mem::forget(output);
    ptr
}

fn invoke_impl(input_ptr: *const u8, input_len: usize, output_len: *mut usize) -> *mut u8 {
    if input_ptr.is_null() || output_len.is_null() {
        let output = br#"{"ok":false,"error":"null buffer"}"#.to_vec();
        unsafe { *output_len = output.len() };
        let mut output = output;
        let ptr = output.as_mut_ptr();
        std::mem::forget(output);
        return ptr;
    }
    let input = unsafe { std::slice::from_raw_parts(input_ptr, input_len) };
    let parsed: Value = serde_json::from_slice(input).unwrap_or_else(|_| json!({}));
    let (method, payload) = match &parsed {
        Value::Object(map) => (
            map.get("method")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string(),
            map.get("payload").cloned().unwrap_or(parsed.clone()),
        ),
        _ => (String::new(), Value::Null),
    };
    let response = dispatch(&method, payload);
    build_response(response, output_len)
}

#[no_mangle]
pub extern "C" fn otools_plugin_invoke(
    input_ptr: *const u8,
    input_len: usize,
    output_len: *mut usize,
) -> *mut u8 {
    // panic 绝不能跨 DLL 边界 unwind，否则宿主整个进程会被杀掉。
    match std::panic::catch_unwind(|| invoke_impl(input_ptr, input_len, output_len)) {
        Ok(ptr) => ptr,
        Err(_) => build_response(err("plugin panic"), output_len),
    }
}

#[no_mangle]
pub extern "C" fn otools_plugin_free(ptr: *mut u8, len: usize) {
    if ptr.is_null() || len == 0 {
        return;
    }
    let _ = std::panic::catch_unwind(|| unsafe {
        drop(Vec::from_raw_parts(ptr, len, len));
    });
}

/// 宿主 1.0.3+ 的数据空间绑定入口。宿主加载 dylib 时把插件 files 根目录
/// （绝对路径 UTF-8）传进来；插件据此把数据写到当前数据空间，而不是固定的
/// dirs::data_dir()。签名必须与宿主的 `BindSpace` 类型严格一致：
///   unsafe extern "C" fn(*const u8, usize) -> bool
/// panic 不跨 DLL 边界，统一 catch 后返回 false。
#[no_mangle]
pub unsafe extern "C" fn otools_plugin_bind_space_v1(bytes: *const u8, len: usize) -> bool {
    let result = std::panic::catch_unwind(|| {
        if bytes.is_null() || !(1..=32768).contains(&len) {
            return false;
        }
        let raw = unsafe { std::slice::from_raw_parts(bytes, len) };
        let Ok(text) = std::str::from_utf8(raw) else {
            return false;
        };
        crate::store::bind_space(std::path::Path::new(text))
    });
    result.unwrap_or(false)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dispatch_registers_every_frontend_command() {
        const METHODS: &[&str] = &[
            "kuro_ping",
            "kuro_state",
            "kuro_active_cat",
            "kuro_cat_schema",
            "kuro_poll_input",
            "kuro_poll_actions",
            "kuro_set_settings",
            "kuro_set_peek_cat",
            "kuro_peek_cat",
            "kuro_upsert_cat",
            "kuro_patch_cat",
            "kuro_delete_cat",
            "kuro_switch_cat",
            "kuro_trigger_action",
            "kuro_claim_right_click",
            "kuro_set_status",
            "kuro_clear_status",
            "kuro_clear_status_all",
            "kuro_hook_install",
            "kuro_hook_status",
            "kuro_hook_pause",
            "kuro_endpoint",
            "kuro_hook_command",
            "kuro_yoyocode_detect",
            "kuro_yoyocode_configure",
            "kuro_yoyocode_unconfigure",
            "kuro_window_drag_begin",
            "kuro_window_drag_move",
            "kuro_window_drag_end",
            "kuro_window_hide",
            "kuro_window_visible",
            "kuro_window_close",
            "kuro_window_reset_position",
            "kuro_window_arrange",
            "kuro_window_peek_arrange",
            "kuro_window_roam_step",
            "kuro_window_bounds",
            "kuro_cursor",
            "kuro_sound_claim",
            "kuro_smart_click_enable",
            "kuro_smart_click",
            "kuro_smart_click_status",
            "__otools_mcp_tools__",
            "__otools_mcp_call__",
            "__otools_shutdown__",
        ];
        for method in METHODS {
            let response = dispatch(method, json!({}));
            let error = response["error"].as_str().unwrap_or_default();
            assert!(!error.starts_with("Unknown method"), "missing: {method}");
        }
    }

    #[test]
    fn mcp_envelope_is_unwrapped_by_host() {
        let response = dispatch("__otools_mcp_tools__", json!({}));
        assert_eq!(response["ok"], true);
        assert!(response["data"]["tools"].as_array().unwrap().len() >= 10);
    }

    #[test]
    fn unknown_method_reports_error() {
        assert_eq!(dispatch("no_such", json!({}))["ok"], false);
    }

    #[test]
    fn shutdown_reports_real_stop() {
        let response = dispatch("__otools_shutdown__", json!({}));
        assert_eq!(response["ok"], true);
        assert_eq!(response["data"]["stopped"], true);
        assert_eq!(response["data"]["hook"], true);
        assert_eq!(response["data"]["status"], true);
    }
}
