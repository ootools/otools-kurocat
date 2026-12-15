"""Native DLL 端到端冒烟（ctypes 直接调 FFI，不依赖 OTools 宿主）。

覆盖：dispatch 路由、猫咪开关、MCP 工具表/调用、状态 HTTP 服务、
YoYoCode webhook 一键配置（用临时 sqlite 副本，绝不碰真实 YoYoCode 数据库）。

用法：python scripts/smoke-native.py
"""
from __future__ import annotations

import ctypes
import json
import os
import pathlib
import sqlite3
import sys
import tempfile
import urllib.request

ROOT = pathlib.Path(__file__).resolve().parent.parent
DLL = ROOT / "lib" / "Windows.dll"

if not DLL.exists():
    sys.exit("缺少 lib/Windows.dll，先执行 bash scripts/build-native.sh")

dll = ctypes.CDLL(str(DLL))
dll.otools_plugin_invoke.argtypes = [ctypes.c_char_p, ctypes.c_size_t, ctypes.POINTER(ctypes.c_size_t)]
dll.otools_plugin_invoke.restype = ctypes.c_void_p
dll.otools_plugin_free.argtypes = [ctypes.c_void_p, ctypes.c_size_t]
dll.otools_plugin_free.restype = None

passed = 0


def check(name: str, condition: bool, detail: str = "") -> None:
    global passed
    if not condition:
        raise AssertionError(f"FAIL {name}: {detail}")
    passed += 1
    print(f"ok  {name}")


def invoke(method: str, payload: dict | None = None) -> dict:
    data = json.dumps({"method": method, "payload": payload or {}}, ensure_ascii=False).encode("utf-8")
    out_len = ctypes.c_size_t(0)
    ptr = dll.otools_plugin_invoke(data, len(data), ctypes.byref(out_len))
    if not ptr:
        raise RuntimeError(f"{method}: null response")
    try:
        raw = ctypes.string_at(ptr, out_len.value)
    finally:
        dll.otools_plugin_free(ptr, out_len.value)
    return json.loads(raw.decode("utf-8"))


def data(method: str, payload: dict | None = None):
    result = invoke(method, payload)
    check(f"{method} 信封", result.get("ok") is True, str(result))
    return result["data"]


def main() -> None:
    check("ping", data("kuro_ping")["pong"] is True)

    state = data("kuro_state")
    check("内置猫咪", len(state["cats"]["cats"]) >= 7, str(state["cats"])[:200])
    check("大肥鱼", any(cat["id"] == "builtin-dafeiyu" for cat in state["cats"]["cats"]), str(state["cats"])[:200])
    original_active = state["cats"]["active"]

    schema = data("kuro_cat_schema")
    check("皮肤规范", "palette" in json.dumps(schema, ensure_ascii=False))

    switched = data("kuro_switch_cat", {"id": "builtin-orange"})
    check("切换猫咪", switched["active"] == "builtin-orange")

    settings = data("kuro_set_settings", {"patch": {"captureInput": False, "statusPort": 28001}})
    check("设置使用 camelCase", settings.get("captureInput") is False and settings.get("statusPort") == 28001, str(settings))
    paused = data("kuro_hook_status")
    check("输入钩子随设置暂停", paused.get("paused") is True, str(paused))
    # 宿主可能已经占用默认 27422，冒烟测试改用独立端口，结束后恢复。
    data("kuro_set_settings", {"patch": {"captureInput": True, "statusPort": 27432}})
    resumed = data("kuro_hook_status")
    check("输入钩子随设置恢复", resumed.get("paused") is False, str(resumed))
    installed = data("kuro_hook_install")
    check("输入钩子安装", installed.get("installed") is True, str(installed))

    capability = data("kuro_set_settings", {"patch": {
        "keyboardLayout": "108", "keyboardOrientation": "cat", "tailMode": "off",
        "eyeGaze": "screen", "collarColor": "pink", "headphone": "on",
        "nameTag": True, "nameTagText": "小黑", "nameTagMaterial": "gold",
        "privacyGuard": False, "typingSound": True, "idlePurr": True,
        "volume": 0.4, "muted": True, "fpsCap": 30, "switchAnimation": False,
    }})
    check("新设置字段回读", capability.get("keyboardLayout") == "108"
          and capability.get("collarColor") == "pink"
          and capability.get("nameTagText") == "小黑"
          and capability.get("volume") == 0.4
          and capability.get("fpsCap") == 30, str(capability))
    guard = data("kuro_hook_status")
    check("隐私开关同步到钩子", guard.get("guard") is False and "privacy" in guard, str(guard))
    normalized = data("kuro_set_settings", {"patch": {"keyboardLayout": "999", "volume": 9, "nameTagText": "一二三四五六七八九十"}})
    check("新设置归一化", normalized.get("keyboardLayout") == "65"
          and normalized.get("volume") == 1.0
          and len(normalized.get("nameTagText", "")) == 8, str(normalized))
    data("kuro_set_settings", {"patch": {
        "privacyGuard": True, "typingSound": False, "idlePurr": False,
        "muted": False, "volume": 1.0, "fpsCap": 0, "switchAnimation": True,
        "keyboardLayout": "65", "keyboardOrientation": "viewer", "tailMode": "smart",
        "eyeGaze": "window", "collarColor": "red", "headphone": "auto",
    }})

    tools = data("__otools_mcp_tools__")["tools"]
    names = {tool["name"] for tool in tools}
    check("MCP 十项工具", len(names) >= 10 and "upsert_cat" in names, str(sorted(names)))
    mcp_result = data("__otools_mcp_call__", {"name": "get_cat_schema", "arguments": {}})
    check("MCP 调用", mcp_result["isError"] is False)

    endpoint = data("kuro_endpoint")
    check("状态服务启动", endpoint.get("running") is True, str(endpoint))
    url = endpoint["url"]
    token = endpoint["token"]
    body = json.dumps({
        "source": "codeg", "event": "permission_request", "agent_name": "Claude Code",
        "conversation_id": 4242, "body": "需要授权写入文件",
    }).encode("utf-8")
    request = urllib.request.Request(url, data=body, headers={"Content-Type": "application/json"})
    with urllib.request.urlopen(request, timeout=5) as response:
        check("webhook HTTP 200", response.status == 200)
    # 端点可能是「复用」的旧进程服务（多实例/热重载时）；那样 webhook 状态存在
    # 对方进程里，本进程 kuro_state 读不到。状态映射用本进程的 inject 直接验证，
    # HTTP 那步只验证端点确实收下请求。
    if not endpoint.get("reused"):
        statuses = data("kuro_state")["statuses"]["statuses"]
        check("状态映射", any(item["state"] == "waiting" and item["agent"] == "Claude Code" for item in statuses), str(statuses))
    else:
        data("kuro_set_status", {"agent": "SmokeMapTest", "state": "waiting", "text": "需要授权"})
        statuses = data("kuro_state")["statuses"]["statuses"]
        check("状态映射(复用端点)", any(item["state"] == "waiting" and item["agent"] == "SmokeMapTest" for item in statuses), str(statuses))
    del token  # token 仅在 URL 中使用

    detected = data("kuro_yoyocode_detect")
    check("YoYoCode 安装检测字段", "found" in detected and "recommended" in detected)

    with tempfile.TemporaryDirectory() as tmp:
        db = pathlib.Path(tmp) / "codeg.db"
        conn = sqlite3.connect(db)
        conn.execute(
            "CREATE TABLE app_metadata (id INTEGER PRIMARY KEY AUTOINCREMENT, key TEXT UNIQUE NOT NULL, "
            "value TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, deleted_at TEXT)"
        )
        conn.execute(
            "INSERT INTO app_metadata (key,value,created_at,updated_at) VALUES (?,?,?,?)",
            ("chat_event_webhooks", json.dumps([{"url": "https://example.com/hook", "enabled": True}]), "", ""),
        )
        conn.commit()
        conn.close()

        configured = data("kuro_yoyocode_configure", {"path": str(db)})
        check("YoYoCode 一键配置", configured["ok"] is True, str(configured))
        conn = sqlite3.connect(db)
        stored = json.loads(conn.execute(
            "SELECT value FROM app_metadata WHERE key='chat_event_webhooks'"
        ).fetchone()[0])
        conn.close()
        check("保留既有 webhook", any(item["url"] == "https://example.com/hook" for item in stored), str(stored))
        check("写入状态端点", any("/status" in item["url"] for item in stored), str(stored))
        ours_hook = next(item for item in stored if "/status" in item["url"])
        check("写入独立事件白名单", len(ours_hook.get("events", [])) == 9, str(ours_hook))
        check("订阅思考/工具状态事件", "thinking" in ours_hook.get("events", []) and "tool_call" in ours_hook.get("events", []), str(ours_hook))
        check("不订阅提示词原文事件", "user_prompt_sent" not in ours_hook.get("events", []), str(ours_hook))
        legacy_hook = next(item for item in stored if item["url"] == "https://example.com/hook")
        check("既有 webhook 配置未被改动", "events" not in legacy_hook, str(legacy_hook))

        configured_again = data("kuro_yoyocode_configure", {"path": str(db)})
        check("重复配置幂等", configured_again["totalWebhooks"] == 2, str(configured_again))

        removed = data("kuro_yoyocode_unconfigure", {"path": str(db)})
        check("撤销配置", removed["removed"] == 1, str(removed))

    # 眼睛跟随：native 查询光标相对窗口的归一化坐标；无窗口时安全降级。
    cursor = data("kuro_cursor", {"title": "__kurocat_smoke_no_window__"})
    check("光标相对位置信封", isinstance(cursor.get("available"), bool), str(cursor))
    if cursor.get("available"):
        check("光标坐标有界", -50 <= cursor["x"] <= 50 and -50 <= cursor["y"] <= 50, str(cursor))
    else:
        check("无窗口时回退中心", cursor["x"] == 0.5 and cursor["y"] == 0.5, str(cursor))

    # 窗口可见性：隐藏的猫不应播放音效；无窗口时必须明确返回不可见。
    visibility = data("kuro_window_visible", {"title": "__kurocat_smoke_no_window__"})
    check("窗口可见性信封", isinstance(visibility.get("visible"), bool), str(visibility))
    if visibility.get("available"):
        check("无窗口时判定不可见", visibility["visible"] is False, str(visibility))

    # 多猫一键排列：CI 无窗口时返回 0；本机若有真实宠物窗口，坐标必须落在屏幕内。
    arranged = data("kuro_window_arrange")
    check("一键排列信封", arranged.get("arranged", -1) >= 0, str(arranged))
    screen = arranged.get("screen") or {}
    for placement in arranged.get("windows") or []:
        inside = (
            0 <= placement["x"] <= screen.get("w", 0)
            and 0 <= placement["y"] <= screen.get("h", 0)
        )
        check(f"排列坐标在屏幕内 hwnd={placement['hwnd']}", inside, str(placement))

    # 贴边收缩排列：无窗口时返回 0；有窗口时右缘故意越界 2px，让猫爪扒住边缘。
    peeked = data("kuro_window_peek_arrange", {"edge": "right"})
    check("贴边排列信封", peeked.get("arranged", -1) >= 0, str(peeked))
    check("贴边方向回读", peeked.get("edge", "right") == "right", str(peeked))

    data("kuro_clear_status_all")
    data("kuro_switch_cat", {"id": original_active})
    data("kuro_set_settings", {"patch": {"statusPort": 27422}})

    # 显式停机握手必须真的停掉后台线程，宿主才敢在重载时卸载旧 DLL。
    shutdown = data("__otools_shutdown__")
    check("停机握手信封", shutdown.get("stopped") is True, str(shutdown))
    check("钩子线程已停", shutdown.get("hook") is True, str(shutdown))
    check("状态服务已停", shutdown.get("status") is True, str(shutdown))
    if not endpoint.get("reused"):
        try:
            urllib.request.urlopen(url, timeout=2)
            http_stopped = False
        except Exception:
            http_stopped = True
        check("状态端点停止响应", http_stopped, url)

    print(f"\n{passed} 项冒烟通过。")


if __name__ == "__main__":
    main()
