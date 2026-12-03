//! 宿主 MCP 网关工具面（native 后端）。
//!
//! 对齐 ot-mcp-gateway：
//!   `__otools_mcp_tools__` → { tools: [...] }
//!   `__otools_mcp_call__`  → { name, arguments } -> { content: [...], isError }
//! 工具定义以本文件为真源；plugin.json 的 mcp.expose 只用来初始化设置页勾选。
//! destructive 工具不会被 expose 预勾选，需要用户在宿主设置里显式授权。

use serde_json::{json, Value};

const TOOLS: &[&str] = &[
    "list_cats",
    "get_cat_schema",
    "get_settings",
    "set_agent_status",
    "trigger_action",
    "upsert_cat",
    "patch_cat",
    "switch_cat",
    "delete_cat",
    "update_settings",
];

fn tool(
    name: &str,
    title: &str,
    description: &str,
    properties: Value,
    required: &[&str],
    read_only: bool,
    destructive: bool,
) -> Value {
    let annotations = if read_only {
        json!({ "readOnlyHint": true })
    } else if destructive {
        json!({ "destructiveHint": true })
    } else {
        json!({})
    };
    json!({
        "name": name,
        "title": title,
        "description": description,
        "inputSchema": { "type": "object", "properties": properties, "required": required },
        "annotations": annotations,
    })
}

pub fn tools_table() -> Value {
    json!({ "tools": [
        tool("list_cats", "列出猫咪皮肤",
             "列出所有可用猫咪皮肤以及当前激活的角色，返回 JSON。",
             json!({}), &[], true, false),
        tool("get_cat_schema", "获取猫咪皮肤规范",
             "获取自定义猫咪的完整字段规范：调色板、花纹类型、最多 16 处斑点的归一化坐标、脸型/耳型/配饰与取值范围。定制猫咪前先调用它。",
             json!({}), &[], true, false),
        tool("get_settings", "读取桌宠设置",
             "读取缩放、透明度、置顶、音效、输入捕获、状态气泡与状态服务端口等设置。",
             json!({}), &[], true, false),
        tool("set_agent_status", "同步 AI 代理状态",
             "让猫咪头顶显示一条 AI 进度气泡。state 取 thinking / working / waiting / done / error；同一 agent 的旧状态会被替换，最多同时显示 4 路。",
             json!({
                 "agent": { "type": "string", "description": "代理名，如 Codex / Claude Code" },
                 "state": { "type": "string", "enum": ["thinking","working","waiting","done","error"] },
                 "text": { "type": "string", "description": "气泡上的简短说明" }
             }), &["agent","state"], false, false),
        tool("trigger_action", "触发猫咪动作",
             "让猫咪做一个动作：happy / jump / angry / sleep / wake / purr / pat。",
             json!({
                 "action": { "type": "string", "enum": ["happy","jump","angry","sleep","wake","purr","pat"] }
             }), &["action"], false, false),
        tool("upsert_cat", "创建或覆盖猫咪皮肤",
             "按 get_cat_schema 的规范创建一个自定义猫咪；id 已存在时整体覆盖。activate=true 会立刻切换到它。自定义皮肤会热更新到已打开的宠物窗口。",
             json!({
                 "cat": { "type": "object", "description": "完整的猫咪对象，至少要给 id 和 name" },
                 "activate": { "type": "boolean", "description": "是否立刻切换，默认 false" }
             }), &["cat"], false, true),
        tool("patch_cat", "微调猫咪皮肤",
             "只修改指定猫咪的部分字段（例如把耳朵调粉、左眼改琥珀色）。内置皮肤也可以改；传空对象可用 delete_cat 重置。",
             json!({
                 "id": { "type": "string", "description": "猫咪 id" },
                 "patch": { "type": "object", "description": "要覆盖的字段，支持嵌套（如 palette.earInner）会整体替换对应对象" }
             }), &["id","patch"], false, false),
        tool("switch_cat", "切换猫咪",
             "按 id 立即切换当前显示的猫咪。",
             json!({ "id": { "type": "string" } }), &["id"], false, false),
        tool("delete_cat", "删除或重置猫咪",
             "删除自定义猫咪；内置皮肤会被重置为出厂配色（不可真正删除）。当前角色被删除时会自动切到第一只。",
             json!({ "id": { "type": "string" } }), &["id"], false, true),
        tool("update_settings", "修改桌宠设置",
             "修改外观与陪伴设置。支持 scale、opacity、alwaysOnTop、clickThrough、sound、captureInput、showKeyBubble、idleSleepSecs、statusEnabled、statusPort、showStatusBubble、locale，以及 keyboardLayout(65/98/108/macbook)、keyboardOrientation(viewer/cat)、tailMode、eyeGaze、collarColor、headphone、nameTag/nameTagText/nameTagMaterial、privacyGuard、typingSound、idlePurr、volume、muted、fpsCap、switchAnimation。",
             json!({ "patch": { "type": "object" } }), &["patch"], false, false),
    ] })
}

fn text_result(text: String, is_error: bool) -> Value {
    json!({ "content": [{ "type": "text", "text": text }], "isError": is_error })
}

fn arg<'a>(args: &'a Value, key: &str) -> Result<&'a Value, String> {
    args.get(key)
        .filter(|v| !v.is_null())
        .ok_or_else(|| format!("缺少参数: {key}"))
}

/// 执行工具。未知工具返回 Err（宿主归一成协议级「工具不存在」）；
/// 已知工具的执行失败以 isError:true 返回。
pub fn call_tool(payload: &Value) -> Result<Value, String> {
    let name = payload["name"].as_str().unwrap_or_default();
    if !TOOLS.contains(&name) {
        return Err(format!("unknown tool: {name}"));
    }
    let args = payload.get("arguments").cloned().unwrap_or_else(|| json!({}));
    let result: Result<Value, String> = match name {
        "list_cats" => Ok(crate::store::snapshot()),
        "get_cat_schema" => Ok(crate::store::schema()),
        "get_settings" => Ok(crate::store::settings()),
        "set_agent_status" => {
            let agent = arg(&args, "agent")?.as_str().ok_or("agent 必须是字符串")?;
            let state = arg(&args, "state")?.as_str().ok_or("state 必须是字符串")?;
            let text = args["text"].as_str().unwrap_or("");
            Ok(crate::status::inject(agent, state, text))
        }
        "trigger_action" => {
            let action = arg(&args, "action")?.as_str().ok_or("action 必须是字符串")?;
            crate::store::push_action(action);
            Ok(json!({ "triggered": action }))
        }
        "upsert_cat" => {
            let activate = args["activate"].as_bool().unwrap_or(false);
            crate::store::upsert_cat(arg(&args, "cat")?.clone(), activate)
        }
        "patch_cat" => {
            let id = arg(&args, "id")?.as_str().ok_or("id 必须是字符串")?;
            crate::store::patch_cat(id, arg(&args, "patch")?.clone())
        }
        "switch_cat" => {
            let id = arg(&args, "id")?.as_str().ok_or("id 必须是字符串")?;
            crate::store::switch_cat(id)
        }
        "delete_cat" => {
            let id = arg(&args, "id")?.as_str().ok_or("id 必须是字符串")?;
            crate::store::delete_cat(id).map(|v| json!(v))
        }
        "update_settings" => crate::store::update_settings(arg(&args, "patch")?.clone()),
        _ => unreachable!(),
    };

    match result {
        Ok(value) => Ok(text_result(
            serde_json::to_string_pretty(&value).unwrap_or_else(|_| value.to_string()),
            false,
        )),
        Err(error) => Ok(text_result(error, true)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tool_names_match_supported_list() {
        let table = tools_table();
        let names: Vec<&str> = table["tools"]
            .as_array()
            .unwrap()
            .iter()
            .map(|t| t["name"].as_str().unwrap())
            .collect();
        assert_eq!(names.len(), TOOLS.len());
        for name in TOOLS {
            assert!(names.contains(name), "tool missing: {name}");
        }
    }

    #[test]
    fn unknown_tool_is_protocol_error() {
        assert!(call_tool(&json!({"name":"nope"})).is_err());
    }

    #[test]
    fn read_tools_are_error_free() {
        let result = call_tool(&json!({"name":"get_cat_schema"})).unwrap();
        assert_eq!(result["isError"], false);
        assert!(result["content"][0]["text"].as_str().unwrap().contains("palette"));
    }
}
