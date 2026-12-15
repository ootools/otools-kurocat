//! 全局键鼠输入钩子：给桌宠提供「正在打字 / 点了鼠标」的即时信号。
//!
//! 只记录虚拟键码与按下/抬起，不记录字符、不落盘、不联网。
//! Windows 用 WH_KEYBOARD_LL / WH_MOUSE_LL（无需管理员权限）；
//! macOS 用 CGEventTap（listen-only，需要「输入监控」权限）；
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
/// 钩子常驻线程。退出时必须 join，否则旧 DLL 里的线程会在卸载后继续执行。
static HOOK_THREAD: Mutex<Option<std::thread::JoinHandle<()>>> = Mutex::new(None);
#[cfg(windows)]
static HOOK_THREAD_ID: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);
#[cfg(target_os = "macos")]
static HOOK_RUN_LOOP: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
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
    PRIVACY.load(Ordering::Relaxed)
        && crate::store::now_ms() < PRIVACY_UNTIL.load(Ordering::Relaxed)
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

/// 停掉钩子线程并等待它退出。宿主在 `__otools_shutdown__` 里调用，
/// 这样显式重载卸载 DLL 时不会有线程残留在旧代码里。
///
/// 幂等：重复调用只会 join 一次；即使从未 install 过也返回 true。
pub fn shutdown() -> bool {
    STARTED.store(false, Ordering::SeqCst);
    INSTALLED.store(false, Ordering::SeqCst);
    PAUSED.store(false, Ordering::Relaxed);
    imp::shutdown();
    if let Ok(mut slot) = HOOK_THREAD.lock() {
        if let Some(handle) = slot.take() {
            let _ = handle.join();
        }
    }
    true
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
        "supported": cfg!(any(windows, target_os = "macos")),
    })
}

#[cfg(windows)]
mod imp {
    use super::Ordering;
    use windows_sys::Win32::Foundation::{LPARAM, LRESULT, WPARAM};
    use windows_sys::Win32::System::Threading::GetCurrentThreadId;
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        CallNextHookEx, DispatchMessageW, GetClassNameW, GetForegroundWindow, GetMessageW,
        GetWindowTextW, PostThreadMessageW, SetWindowsHookExW, TranslateMessage,
        UnhookWindowsHookEx, HC_ACTION, HHOOK, KBDLLHOOKSTRUCT, MSG, MSLLHOOKSTRUCT,
        WH_KEYBOARD_LL, WH_MOUSE_LL, WM_KEYDOWN, WM_LBUTTONDOWN, WM_LBUTTONUP, WM_MBUTTONDOWN,
        WM_MBUTTONUP, WM_MOUSEMOVE, WM_QUIT, WM_RBUTTONDOWN, WM_RBUTTONUP, WM_SYSKEYDOWN,
        WM_XBUTTONDOWN, WM_XBUTTONUP,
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
            let title =
                String::from_utf16_lossy(&title[..title_len.min(title.len())]).to_lowercase();
            let mut class = [0u16; 128];
            let class_len = GetClassNameW(hwnd, class.as_mut_ptr(), class.len() as i32) as usize;
            let class =
                String::from_utf16_lossy(&class[..class_len.min(class.len())]).to_lowercase();
            let keywords = [
                "密码",
                "password",
                "登录",
                "sign in",
                "log in",
                "凭据",
                "credential",
            ];
            keywords.iter().any(|word| title.contains(word)) || class.contains("password")
        }
    }

    const fn null_hook() -> HHOOK {
        std::ptr::null_mut()
    }

    pub fn install() -> Result<(), String> {
        let handle = std::thread::Builder::new()
            .name("kurocat-input-hook".into())
            .spawn(|| unsafe {
                super::HOOK_THREAD_ID.store(GetCurrentThreadId(), Ordering::SeqCst);
                let keyboard: HHOOK =
                    SetWindowsHookExW(WH_KEYBOARD_LL, Some(keyboard_proc), std::ptr::null_mut(), 0);
                let mouse: HHOOK =
                    SetWindowsHookExW(WH_MOUSE_LL, Some(mouse_proc), std::ptr::null_mut(), 0);
                if keyboard == null_hook() && mouse == null_hook() {
                    super::HOOK_THREAD_ID.store(0, Ordering::SeqCst);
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
                super::HOOK_THREAD_ID.store(0, Ordering::SeqCst);
            })
            .map_err(|e| e.to_string())?;
        if let Ok(mut slot) = super::HOOK_THREAD.lock() {
            *slot = Some(handle);
        }
        Ok(())
    }

    pub(crate) fn shutdown() {
        let thread_id = super::HOOK_THREAD_ID.swap(0, Ordering::SeqCst);
        if thread_id != 0 {
            unsafe {
                PostThreadMessageW(thread_id, WM_QUIT, 0, 0);
            }
        }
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
            let info = &*(lparam as *const MSLLHOOKSTRUCT);
            let event = wparam as u32;
            if event == WM_MOUSEMOVE {
                // 智能穿透：光标在猫身命中盒内则窗口可点，否则穿透。
                // 该调用内部 try_lock + 只在状态变化时改样式，不会阻塞系统输入。
                crate::smart_click::on_mouse_move(info.pt.x, info.pt.y);
                return CallNextHookEx(null_hook(), code, wparam, lparam);
            }
            let (kind, button, down) = match event {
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

#[cfg(target_os = "macos")]
mod imp {
    //! macOS：CGEventTap（listen-only）。需要「输入监控」权限（TCC），
    //! 权限归属是宿主进程（OTools.app），因为插件 dylib 与宿主同进程。
    //!
    //! 不引入 core-graphics / objc2 依赖，直接声明需要的几个 C 函数，
    //! 免得给三平台 CI 增加编译负担。

    use super::Ordering;
    use std::ffi::c_void;
    use std::ptr;

    type CFTypeRef = *const c_void;
    type CGEventRef = *mut c_void;
    type CFMachPortRef = *mut c_void;
    type CFRunLoopRef = *mut c_void;
    type CFRunLoopSourceRef = *mut c_void;

    type CGEventTapCallBack = extern "C" fn(
        proxy: *mut c_void,
        event_type: u32,
        event: CGEventRef,
        user_info: *mut c_void,
    ) -> CGEventRef;

    #[link(name = "CoreGraphics", kind = "framework")]
    extern "C" {
        fn CGEventTapCreate(
            tap: u32,
            place: u32,
            options: u32,
            events_of_interest: u64,
            callback: CGEventTapCallBack,
            user_info: *mut c_void,
        ) -> CFMachPortRef;
        fn CGEventTapEnable(tap: CFMachPortRef, enable: bool);
        fn CGEventGetIntegerValueField(event: CGEventRef, field: u32) -> i64;
        fn CGEventGetFlags(event: CGEventRef) -> u64;
        fn CGPreflightListenEventAccess() -> bool;
    }

    #[link(name = "CoreFoundation", kind = "framework")]
    extern "C" {
        fn CFMachPortCreateRunLoopSource(
            allocator: CFTypeRef,
            port: CFMachPortRef,
            order: isize,
        ) -> CFRunLoopSourceRef;
        fn CFRunLoopGetCurrent() -> CFRunLoopRef;
        fn CFRunLoopAddSource(run_loop: CFRunLoopRef, source: CFRunLoopSourceRef, mode: CFTypeRef);
        fn CFRunLoopRun();
        fn CFRunLoopStop(run_loop: CFRunLoopRef);
        static kCFRunLoopCommonModes: CFTypeRef;
    }

    // 事件类型（CGEventType）
    const KEY_DOWN: u32 = 10;
    const KEY_UP: u32 = 11;
    const FLAGS_CHANGED: u32 = 12;
    const LEFT_MOUSE_DOWN: u32 = 1;
    const LEFT_MOUSE_UP: u32 = 2;
    const RIGHT_MOUSE_DOWN: u32 = 3;
    const RIGHT_MOUSE_UP: u32 = 4;
    const OTHER_MOUSE_DOWN: u32 = 25;
    const OTHER_MOUSE_UP: u32 = 26;
    const TAP_DISABLED_BY_TIMEOUT: u32 = 0xFFFF_FFFE;
    const TAP_DISABLED_BY_USER_INPUT: u32 = 0xFFFF_FFFF;

    // CGEventField
    const KEYBOARD_EVENT_KEYCODE: u32 = 9;

    // CGEventFlags
    const FLAG_SHIFT: u64 = 1 << 17;
    const FLAG_CONTROL: u64 = 1 << 18;
    const FLAG_ALTERNATE: u64 = 1 << 19;
    const FLAG_COMMAND: u64 = 1 << 20;
    const FLAG_CAPS_LOCK: u64 = 1 << 16;

    const TAP: *mut c_void = ptr::null_mut();

    fn mask(types: &[u32]) -> u64 {
        types.iter().fold(0u64, |acc, kind| acc | (1u64 << kind))
    }

    /// macOS 虚拟键码 → Windows VK 码。
    /// 引擎（keyboard3d.ts）是按 Windows VK 写的，键位映射必须在这里翻译。
    fn vk_from_mac_keycode(code: i64) -> Option<i32> {
        let vk = match code {
            // 字母
            0 => 65,  // A
            1 => 83,  // S
            2 => 68,  // D
            3 => 70,  // F
            4 => 72,  // H
            5 => 71,  // G
            6 => 90,  // Z
            7 => 88,  // X
            8 => 67,  // C
            9 => 86,  // V
            11 => 66, // B
            12 => 81, // Q
            13 => 87, // W
            14 => 69, // E
            15 => 82, // R
            16 => 89, // Y
            17 => 84, // T
            31 => 79, // O
            32 => 85, // U
            34 => 73, // I
            35 => 80, // P
            37 => 76, // L
            38 => 74, // J
            40 => 75, // K
            45 => 78, // N
            46 => 77, // M
            // 数字
            18 => 49,
            19 => 50,
            20 => 51,
            21 => 52,
            22 => 54,
            23 => 53,
            25 => 57,
            26 => 55,
            28 => 56,
            29 => 48,
            // 符号
            24 => 187, // =
            27 => 189, // -
            30 => 221, // ]
            33 => 219, // [
            39 => 222, // '
            41 => 186, // ;
            42 => 220, // \
            43 => 188, // ,
            44 => 191, // /
            47 => 190, // .
            50 => 192, // `
            // 编辑与导航
            36 | 76 => 13, // Return / KeypadEnter
            48 => 9,       // Tab
            49 => 32,      // Space
            51 => 8,       // Delete(Backspace)
            53 => 27,      // Escape
            117 => 46,     // ForwardDelete
            115 => 36,     // Home
            119 => 35,     // End
            116 => 33,     // PageUp
            121 => 34,     // PageDown
            123 => 37,     // Left
            124 => 39,     // Right
            125 => 40,     // Down
            126 => 38,     // Up
            // 修饰键（FlagsChanged 也会用这些）
            55 | 54 => 91, // Command → Win
            56 | 60 => 16, // Shift
            58 | 61 => 18, // Option → Alt
            59 | 62 => 17, // Control
            57 => 20,      // CapsLock
            // 功能键
            122 => 112,
            120 => 113,
            99 => 114,
            118 => 115,
            96 => 116,
            97 => 117,
            98 => 118,
            100 => 119,
            101 => 120,
            109 => 121,
            103 => 122,
            111 => 123,
            // 小键盘
            65 => 110,
            67 => 106,
            69 => 107,
            71 => 12,
            75 => 111,
            78 => 109,
            81 => 187,
            82 => 96,
            83 => 97,
            84 => 98,
            85 => 99,
            86 => 100,
            87 => 101,
            88 => 102,
            89 => 103,
            91 => 104,
            92 => 105,
            _ => return None,
        };
        Some(vk)
    }

    /// FlagsChanged 事件没有按下/抬起信息，只能从修饰键位反推。
    fn modifier_is_down(keycode: i64, flags: u64) -> bool {
        let mask = match keycode {
            56 | 60 => FLAG_SHIFT,
            59 | 62 => FLAG_CONTROL,
            58 | 61 => FLAG_ALTERNATE,
            55 | 54 => FLAG_COMMAND,
            57 => FLAG_CAPS_LOCK,
            _ => return false,
        };
        flags & mask != 0
    }

    extern "C" fn on_event(
        _proxy: *mut c_void,
        event_type: u32,
        event: CGEventRef,
        _user_info: *mut c_void,
    ) -> CGEventRef {
        // 系统会因超时临时禁用 tap，重新启用后继续收事件。
        if event_type == TAP_DISABLED_BY_TIMEOUT || event_type == TAP_DISABLED_BY_USER_INPUT {
            unsafe { CGEventTapEnable(TAP, true) };
            return event;
        }
        if event.is_null() {
            return event;
        }
        match event_type {
            KEY_DOWN | KEY_UP => {
                let code = unsafe { CGEventGetIntegerValueField(event, KEYBOARD_EVENT_KEYCODE) };
                if let Some(vk) = vk_from_mac_keycode(code) {
                    super::push("key", vk, event_type == KEY_DOWN);
                }
            }
            FLAGS_CHANGED => {
                let code = unsafe { CGEventGetIntegerValueField(event, KEYBOARD_EVENT_KEYCODE) };
                let flags = unsafe { CGEventGetFlags(event) };
                if let Some(vk) = vk_from_mac_keycode(code) {
                    super::push("key", vk, modifier_is_down(code, flags));
                }
            }
            LEFT_MOUSE_DOWN => super::push("mouse", 1, true),
            LEFT_MOUSE_UP => super::push("mouse", 1, false),
            RIGHT_MOUSE_DOWN => super::push("mouse", 2, true),
            RIGHT_MOUSE_UP => super::push("mouse", 2, false),
            OTHER_MOUSE_DOWN => super::push("mouse", 3, true),
            OTHER_MOUSE_UP => super::push("mouse", 3, false),
            _ => {}
        }
        event
    }

    /// 不读取窗口内容，也不做密码框猜测（macOS 需要 AX 权限才能读前台窗口）。
    pub(crate) fn privacy_hint() -> bool {
        false
    }

    pub fn install() -> Result<(), String> {
        unsafe {
            if !CGPreflightListenEventAccess() {
                return Err(
                    "macOS 需要「输入监控」权限：系统设置 → 隐私与安全性 → 输入监控，勾选 OTools 后重开应用"
                        .into(),
                );
            }
        }
        let handle = std::thread::Builder::new()
            .name("kurocat-input-hook".into())
            .spawn(|| unsafe {
                let events = mask(&[
                    KEY_DOWN,
                    KEY_UP,
                    FLAGS_CHANGED,
                    LEFT_MOUSE_DOWN,
                    LEFT_MOUSE_UP,
                    RIGHT_MOUSE_DOWN,
                    RIGHT_MOUSE_UP,
                    OTHER_MOUSE_DOWN,
                    OTHER_MOUSE_UP,
                ]);
                // 1 = kCGSessionEventTap，0 = kCGHeadInsertEventTap，1 = kCGEventTapOptionListenOnly
                let tap = CGEventTapCreate(1, 0, 1, events, on_event, ptr::null_mut());
                if tap.is_null() {
                    return;
                }
                let source = CFMachPortCreateRunLoopSource(ptr::null(), tap, 0);
                if source.is_null() {
                    return;
                }
                let run_loop = CFRunLoopGetCurrent();
                super::HOOK_RUN_LOOP.store(run_loop as usize, Ordering::SeqCst);
                CFRunLoopAddSource(run_loop, source, kCFRunLoopCommonModes);
                CGEventTapEnable(tap, true);
                CFRunLoopRun();
                CGEventTapEnable(tap, false);
                super::HOOK_RUN_LOOP.store(0, Ordering::SeqCst);
            })
            .map_err(|error| error.to_string())?;
        if let Ok(mut slot) = super::HOOK_THREAD.lock() {
            *slot = Some(handle);
        }
        Ok(())
    }

    pub(crate) fn shutdown() {
        let run_loop = super::HOOK_RUN_LOOP.swap(0, Ordering::SeqCst);
        if run_loop != 0 {
            unsafe {
                CFRunLoopStop(run_loop as CFRunLoopRef);
            }
        }
    }
}

#[cfg(not(any(windows, target_os = "macos")))]
mod imp {
    pub fn install() -> Result<(), String> {
        Err("global input hook is only available on Windows / macOS".into())
    }

    pub(crate) fn shutdown() {}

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
