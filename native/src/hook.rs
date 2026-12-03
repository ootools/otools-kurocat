//! 全局键鼠输入钩子：给桌宠提供「正在打字 / 点了鼠标」的即时信号。
//!
//! 只记录虚拟键码与按下/抬起，不记录字符、不落盘、不联网。
//! Windows 用 WH_KEYBOARD_LL / WH_MOUSE_LL（无需管理员权限）；
//! 其它平台降级为空实现，UI 仍能正常使用。
//!
//! 低层钩子要求安装线程有自己的消息循环，因此钩子在独立线程里安装并常驻；
//! 回调只做一次入队（有上限），立刻 CallNextHookEx，不阻塞系统输入。

use serde_json::{json, Value};
use std::collections::VecDeque;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};

#[derive(Clone, Debug)]
pub struct InputEvent {
    pub seq: u64,
    pub kind: &'static str,
    pub code: i32,
    pub down: bool,
    pub ts: u64,
}

static SEQ: AtomicU64 = AtomicU64::new(0);
static QUEUE: Mutex<VecDeque<InputEvent>> = Mutex::new(VecDeque::new());
static INSTALLED: AtomicBool = AtomicBool::new(false);
static STARTED: AtomicBool = AtomicBool::new(false);
static PAUSED: AtomicBool = AtomicBool::new(false);
static FAILED: std::sync::Mutex<Option<String>> = std::sync::Mutex::new(None);
// 输密码防偷窥：前台窗口疑似密码框时，短暂进入「捂眼 + 隐藏按键」状态。
// 只判断窗口标题/类名关键字，不读取输入内容。
static PRIVACY_GUARD: AtomicBool = AtomicBool::new(true);
static PRIVACY: AtomicBool = AtomicBool::new(false);
static PRIVACY_UNTIL: AtomicU64 = AtomicU64::new(0);

use std::sync::Mutex;

pub fn set_privacy_guard(enabled: bool) {
    PRIVACY_GUARD.store(enabled, Ordering::Relaxed);
    if !enabled {
        PRIVACY.store(false, Ordering::Relaxed);
        PRIVACY_UNTIL.store(0, Ordering::Relaxed);
    }
}

pub fn privacy_active() -> bool {
    PRIVACY.load(Ordering::Relaxed) && crate::store::now_ms() < PRIVACY_UNTIL.load(Ordering::Relaxed)
}

fn refresh_privacy() {
    if !PRIVACY_GUARD.load(Ordering::Relaxed) {
        return;
    }
    let suspected = imp::privacy_hint();
    PRIVACY.store(suspected, Ordering::Relaxed);
    if suspected {
        PRIVACY_UNTIL.store(crate::store::now_ms() + 4000, Ordering::Relaxed);
    }
}

pub fn push(kind: &'static str, code: i32, down: bool) {
    if PAUSED.load(Ordering::Relaxed) {
        return;
    }
    if down && !privacy_active() && PRIVACY_GUARD.load(Ordering::Relaxed) {
        refresh_privacy();
    }
    // 疑似密码框：按键只用于判断，不进队列，宠物也不显示具体键。
    if privacy_active() {
        return;
    }
    let seq = SEQ.fetch_add(1, Ordering::Relaxed) + 1;
    let event = InputEvent {
        seq,
        kind,
        code,
        down,
        ts: crate::store::now_ms(),
    };
    if let Some(mut queue) = QUEUE.lock().ok() {
        if queue.len() >= 512 {
            queue.pop_front();
        }
        queue.push_back(event);
    }
}

pub fn poll(after: u64, limit: usize) -> Value {
    let mut events = Vec::new();
    let mut seq = SEQ.load(Ordering::Relaxed);
    if let Ok(queue) = QUEUE.lock() {
        seq = queue.back().map(|e| e.seq).unwrap_or(seq);
        for event in queue.iter().filter(|e| e.seq > after).take(limit) {
            events.push(json!({
                "seq": event.seq,
                "kind": event.kind,
                "code": event.code,
                "down": event.down,
                "ts": event.ts,
            }));
        }
    }
    json!({ "seq": seq, "events": events })
}

pub fn install() -> Result<Value, String> {
    if STARTED.swap(true, Ordering::SeqCst) {
        return Ok(status());
    }
    match imp::install() {
        Ok(()) => {
            INSTALLED.store(true, Ordering::SeqCst);
            Ok(status())
        }
        Err(error) => {
            if let Ok(mut failed) = FAILED.lock() {
                *failed = Some(error.clone());
            }
            Err(error)
        }
    }
}

pub fn set_paused(paused: bool) -> Value {
    PAUSED.store(paused, Ordering::Relaxed);
    status()
}

pub fn status() -> Value {
    let failed = FAILED.lock().ok().and_then(|v| v.clone());
    json!({
        "installed": INSTALLED.load(Ordering::SeqCst),
        "paused": PAUSED.load(Ordering::Relaxed),
        "privacy": privacy_active(),
        "guard": PRIVACY_GUARD.load(Ordering::Relaxed),
        "seq": SEQ.load(Ordering::Relaxed),
        "error": failed,
        "supported": cfg!(windows),
    })
}

#[cfg(windows)]
mod imp {
    use windows_sys::Win32::Foundation::{LPARAM, LRESULT, WPARAM};
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        CallNextHookEx, DispatchMessageW, GetClassNameW, GetForegroundWindow, GetMessageW,
        GetWindowTextW, KBDLLHOOKSTRUCT, MSLLHOOKSTRUCT, SetWindowsHookExW, TranslateMessage,
        UnhookWindowsHookEx, HC_ACTION, HHOOK, MSG, WH_KEYBOARD_LL, WH_MOUSE_LL, WM_KEYDOWN,
        WM_LBUTTONDOWN, WM_LBUTTONUP, WM_MBUTTONDOWN, WM_MBUTTONUP, WM_RBUTTONDOWN, WM_RBUTTONUP,
        WM_SYSKEYDOWN, WM_XBUTTONDOWN, WM_XBUTTONUP,
    };

    /// 只按窗口标题/类名关键字猜「密码框」，不读取控件内容、不读取字符。
    /// 覆盖系统登录框、浏览器密码页与常见「登录 / 密码」弹窗。
    pub(crate) fn privacy_hint() -> bool {
        unsafe {
            let hwnd = GetForegroundWindow();
            if hwnd == std::ptr::null_mut() {
                return false;
            }
            let mut title = [0u16; 256];
            let title_len = GetWindowTextW(hwnd, title.as_mut_ptr(), title.len() as i32) as usize;
            let title = String::from_utf16_lossy(&title[..title_len.min(title.len())]).to_lowercase();
            let mut class = [0u16; 128];
            let class_len = GetClassNameW(hwnd, class.as_mut_ptr(), class.len() as i32) as usize;
            let class = String::from_utf16_lossy(&class[..class_len.min(class.len())]).to_lowercase();
            let keywords = ["密码", "password", "登录", "sign in", "log in", "凭据", "credential"];
            keywords.iter().any(|word| title.contains(word)) || class.contains("password")
        }
    }

    const fn null_hook() -> HHOOK {
        std::ptr::null_mut()
    }

    pub fn install() -> Result<(), String> {
        std::thread::Builder::new()
            .name("kurocat-input-hook".into())
            .spawn(|| unsafe {
                let keyboard: HHOOK = SetWindowsHookExW(
                    WH_KEYBOARD_LL,
                    Some(keyboard_proc),
                    std::ptr::null_mut(),
                    0,
                );
                let mouse: HHOOK =
                    SetWindowsHookExW(WH_MOUSE_LL, Some(mouse_proc), std::ptr::null_mut(), 0);
                if keyboard == null_hook() && mouse == null_hook() {
                    return;
                }
                let mut message: MSG = std::mem::zeroed();
                while GetMessageW(&mut message, std::ptr::null_mut(), 0, 0) > 0 {
                    TranslateMessage(&message);
                    DispatchMessageW(&message);
                }
                if keyboard != null_hook() {
                    UnhookWindowsHookEx(keyboard);
                }
                if mouse != null_hook() {
                    UnhookWindowsHookEx(mouse);
                }
            })
            .map(|_| ())
            .map_err(|e| e.to_string())
    }

    unsafe extern "system" fn keyboard_proc(code: i32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
        if code >= HC_ACTION as i32 {
            let info = &*(lparam as *const KBDLLHOOKSTRUCT);
            let down = wparam == WM_KEYDOWN as WPARAM || wparam == WM_SYSKEYDOWN as WPARAM;
            super::push("key", info.vkCode as i32, down);
        }
        CallNextHookEx(null_hook(), code, wparam, lparam)
    }

    unsafe extern "system" fn mouse_proc(code: i32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
        if code >= HC_ACTION as i32 && lparam != 0 {
            let _info = &*(lparam as *const MSLLHOOKSTRUCT);
            let (kind, button, down) = match wparam as u32 {
                WM_LBUTTONDOWN => ("mouse", 1, true),
                WM_LBUTTONUP => ("mouse", 1, false),
                WM_RBUTTONDOWN => ("mouse", 2, true),
                WM_RBUTTONUP => ("mouse", 2, false),
                WM_MBUTTONDOWN => ("mouse", 3, true),
                WM_MBUTTONUP => ("mouse", 3, false),
                WM_XBUTTONDOWN => ("mouse", 4, true),
                WM_XBUTTONUP => ("mouse", 4, false),
                _ => return CallNextHookEx(null_hook(), code, wparam, lparam),
            };
            super::push(kind, button, down);
        }
        CallNextHookEx(null_hook(), code, wparam, lparam)
    }
}

#[cfg(not(windows))]
mod imp {
    pub fn install() -> Result<(), String> {
        Err("global input hook is only available on Windows".into())
    }

    pub(crate) fn privacy_hint() -> bool {
        false
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn poll_is_monotonic_and_capped() {
        for _ in 0..600 {
            push("key", 65, true);
        }
        let first = poll(0, 10);
        let events = first["events"].as_array().unwrap();
        assert_eq!(events.len(), 10);
        let seq = events[0]["seq"].as_u64().unwrap();
        let next = poll(seq, 10);
        assert_ne!(next["events"].as_array().unwrap().len(), 0);
    }
}
