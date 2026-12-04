//! macOS 的宠物窗口操作。
//!
//! OTools 宿主没有「移动自定义插件窗口」的 IPC 命令，tauri-plugin-window 也没注册，
//! 所以前端 `plugin:window|set_position` 在 macOS 上会静默失败——这就是 Windows 能贴边、
//! macOS 不能贴边的根因。插件 native 与宿主同进程，这里直接通过 Objective-C runtime
//! 找到 AppKit 的 NSWindow，并用 setFrameOrigin: 摆位。
//!
//! 只用 libobjc 的 C API，不引入 objc2 等依赖；窗口标题、frame、screen 都通过消息获取。
//! AppKit 坐标原点在左下，前端用的是屏幕左上，转换集中在 top_left()/appkit_origin()。

#![cfg(target_os = "macos")]

use std::ffi::{c_char, c_int, c_void, CString};

#[repr(C)]
#[derive(Clone, Copy, Default, Debug)]
pub struct NSPoint {
    pub x: f64,
    pub y: f64,
}

#[repr(C)]
#[derive(Clone, Copy, Default, Debug)]
pub struct NSSize {
    pub width: f64,
    pub height: f64,
}

#[repr(C)]
#[derive(Clone, Copy, Default, Debug)]
pub struct NSRect {
    pub origin: NSPoint,
    pub size: NSSize,
}

#[link(name = "objc")]
extern "C" {
    fn objc_getClass(name: *const c_char) -> *mut c_void;
    fn sel_registerName(name: *const c_char) -> *mut c_void;

    #[link_name = "objc_msgSend"]
    fn send_ptr(receiver: *mut c_void, selector: *mut c_void, ...) -> *mut c_void;
    #[link_name = "objc_msgSend"]
    fn send_cstr(receiver: *mut c_void, selector: *mut c_void, ...) -> *const c_char;
    #[link_name = "objc_msgSend"]
    fn send_usize(receiver: *mut c_void, selector: *mut c_void, ...) -> usize;
    #[link_name = "objc_msgSend"]
    fn send_bool(receiver: *mut c_void, selector: *mut c_void, ...) -> i8;
    #[link_name = "objc_msgSend"]
    fn send_void(receiver: *mut c_void, selector: *mut c_void, ...);
    #[link_name = "objc_msgSend"]
    fn send_point(receiver: *mut c_void, selector: *mut c_void, ...) -> NSPoint;

    // NSRect 是 32 字节：x86_64 必须走 objc_msgSend_stret，arm64 走普通 objc_msgSend。
    #[cfg(target_arch = "x86_64")]
    #[link_name = "objc_msgSend_stret"]
    fn send_rect_stret(ret: *mut NSRect, receiver: *mut c_void, selector: *mut c_void, ...);
    #[cfg(not(target_arch = "x86_64"))]
    #[link_name = "objc_msgSend"]
    fn send_rect(receiver: *mut c_void, selector: *mut c_void, ...) -> NSRect;
}

fn cstr(value: &str) -> CString {
    CString::new(value).unwrap_or_else(|_| CString::new("").unwrap_or_default())
}

fn sel(name: &str) -> *mut c_void {
    let name = cstr(name);
    unsafe { sel_registerName(name.as_ptr()) }
}

fn class(name: &str) -> *mut c_void {
    let name = cstr(name);
    unsafe { objc_getClass(name.as_ptr()) }
}

fn shared_app() -> *mut c_void {
    unsafe { send_ptr(class("NSApplication"), sel("sharedApplication")) }
}

fn main_screen() -> *mut c_void {
    unsafe { send_ptr(class("NSScreen"), sel("mainScreen")) }
}

fn frame(obj: *mut c_void) -> NSRect {
    if obj.is_null() {
        return NSRect::default();
    }
    #[cfg(target_arch = "x86_64")]
    unsafe {
        let mut out = NSRect::default();
        send_rect_stret(&mut out, obj, sel("frame"));
        out
    }
    #[cfg(not(target_arch = "x86_64"))]
    unsafe {
        send_rect(obj, sel("frame"))
    }
}

fn title(obj: *mut c_void) -> String {
    if obj.is_null() {
        return String::new();
    }
    unsafe {
        let ns = send_ptr(obj, sel("title"));
        if ns.is_null() {
            return String::new();
        }
        let ptr = send_cstr(ns, sel("UTF8String"));
        if ptr.is_null() {
            String::new()
        } else {
            std::ffi::CStr::from_ptr(ptr).to_string_lossy().into_owned()
        }
    }
}

fn windows() -> Vec<*mut c_void> {
    let app = shared_app();
    if app.is_null() {
        return Vec::new();
    }
    unsafe {
        let list = send_ptr(app, sel("windows"));
        if list.is_null() {
            return Vec::new();
        }
        let count = send_usize(list, sel("count"));
        (0..count)
            .map(|i| send_ptr(list, sel("objectAtIndex:"), i))
            .filter(|win| !win.is_null())
            .collect()
    }
}

/// AppKit 左下原点 → 前端左上原点。
fn top_left(rect: NSRect, screen_h: f64) -> (i32, i32) {
    (
        rect.origin.x.round() as i32,
        (screen_h - rect.origin.y - rect.size.height).round() as i32,
    )
}

fn appkit_origin(x: i32, y: i32, h: i32, screen_h: f64) -> NSPoint {
    NSPoint {
        x: x as f64,
        y: screen_h - y as f64 - h as f64,
    }
}


// ── 主线程调度 ──────────────────────────────────────────────────────────────
//
// AppKit 的 `[NSApp windows]` / `setFrameOrigin:` 之类只能在主线程调，
// 而插件的命令跑在 tokio worker 上。之前在 worker 里直接 msg_send 会抛
// NSInternalInconsistencyException —— 这个 ObjC 异常穿过 Rust 帧会变成
// `__rust_foreign_exception` 直接 abort 整个宿主进程（crash log 里能看到
// `otools_plugin_invoke` → `__rust_foreign_exception`）。
// 所有 AppKit 访问都从这里回到主线程执行。

type DispatchQueue = *mut c_void;

extern "C" {
    fn pthread_main_np() -> i32;
}

fn is_main_thread() -> bool {
    unsafe { pthread_main_np() != 0 }
}

fn find_window_inner(target: &str) -> Option<usize> {
    windows().into_iter().find(|win| title(*win) == target).map(|win| win as usize)
}

fn find_by_prefix_inner(prefix: &str) -> Vec<(usize, String)> {
    windows()
        .into_iter()
        .map(|win| (win, title(win)))
        .filter(|(_, name)| name.starts_with(prefix))
        .map(|(win, name)| (win as usize, name))
        .collect()
}

fn cursor_inner() -> (i32, i32) {
    unsafe {
        let pt = send_point(class("NSEvent"), sel("mouseLocation"));
        (pt.x.round() as i32, pt.y.round() as i32)
    }
}

fn origin_inner(hwnd: usize) -> (i32, i32) {
    let rect = frame(hwnd as *mut c_void);
    let screen_h = frame(main_screen()).size.height;
    top_left(rect, screen_h)
}

fn size_inner(hwnd: usize) -> (i32, i32) {
    let rect = frame(hwnd as *mut c_void);
    (rect.size.width.round() as i32, rect.size.height.round() as i32)
}

fn move_to_inner(hwnd: usize, x: i32, y: i32) {
    let win = hwnd as *mut c_void;
    let rect = frame(win);
    let screen_h = frame(main_screen()).size.height;
    let point = appkit_origin(x, y, rect.size.height.round() as i32, screen_h);
    unsafe { send_void(win, sel("setFrameOrigin:"), point) };
}

fn hide_inner(hwnd: usize) {
    unsafe { send_void(hwnd as *mut c_void, sel("orderOut:"), std::ptr::null_mut::<c_void>()) };
}

fn close_inner(hwnd: usize) {
    unsafe { send_void(hwnd as *mut c_void, sel("close")) };
}

fn is_visible_inner(hwnd: usize) -> bool {
    unsafe { send_bool(hwnd as *mut c_void, sel("isVisible")) != 0 }
}

/// 智能穿透的 macOS 对应项：NSWindow.ignoresMouseEvents。
fn set_click_through_inner(hwnd: usize, transparent: bool) {
    unsafe {
        send_void(
            hwnd as *mut c_void,
            sel("setIgnoresMouseEvents:"),
            // Objective-C BOOL 在寄存器里按整型参数传递，用 c_int 满足 Rust 变参约束。
            if transparent { 1 as c_int } else { 0 as c_int },
        )
    };
}

fn screen_size_inner() -> (i32, i32) {
    let rect = frame(main_screen());
    (rect.size.width.round() as i32, rect.size.height.round() as i32)
}

/// 光标相对指定窗口左上角的归一化位置（0..1 为窗口内，可超界）。
fn cursor_relative_inner(title: &str) -> Option<(f64, f64, bool)> {
    let hwnd = find_window(title)?;
    let rect = frame(hwnd as *mut c_void);
    if rect.size.width <= 0.0 || rect.size.height <= 0.0 {
        return None;
    }
    let (mx, my) = cursor();
    let rel_x = (mx as f64 - rect.origin.x) / rect.size.width;
    let rel_y = 1.0 - (my as f64 - rect.origin.y) / rect.size.height;
    let inside = rel_x >= 0.0 && rel_x <= 1.0 && rel_y >= 0.0 && rel_y <= 1.0;
    Some((rel_x, rel_y, inside))
}

// ── 对外包装：非主线程一律不碰 AppKit ──────────────────────────────────────
//
// 插件的命令跑在宿主 tokio worker 上，而 `[NSApp windows]` / `setFrameOrigin:` /
// `+[NSEvent mouseLocation]` 这些只在主线程安全。之前直接在 worker 里 msg_send
// 会抛 NSInternalInconsistencyException —— ObjC 异常穿过 Rust 帧会变成
// `__rust_foreign_exception` 直接 abort 整个宿主（crash log 里就是
// `otools_plugin_invoke` → `__rust_foreign_exception`）。
//
// 这里统一做「非主线程直接返回默认值」：宁可这次窗口操作没生效，也不能把主程序带走。
// 新宿主（apiVersion >= 13）的窗口操作走 `otools_host_window_*`，由宿主在主线程执行，
// 根本不会走到这些函数；只有老宿主才会用到 native 这条路。

pub fn find_window(target: &str) -> Option<usize> {
    if !is_main_thread() {
        return None;
    }
    find_window_inner(target)
}

pub fn find_by_prefix(prefix: &str) -> Vec<(usize, String)> {
    if !is_main_thread() {
        return Vec::new();
    }
    find_by_prefix_inner(prefix)
}

pub fn cursor() -> (i32, i32) {
    if !is_main_thread() {
        return (0, 0);
    }
    cursor_inner()
}

pub fn origin(hwnd: usize) -> (i32, i32) {
    if !is_main_thread() {
        return (0, 0);
    }
    origin_inner(hwnd)
}

pub fn size(hwnd: usize) -> (i32, i32) {
    if !is_main_thread() {
        return (0, 0);
    }
    size_inner(hwnd)
}

pub fn move_to(hwnd: usize, x: i32, y: i32) {
    if !is_main_thread() {
        return;
    }
    move_to_inner(hwnd, x, y)
}

pub fn hide(hwnd: usize) {
    if !is_main_thread() {
        return;
    }
    hide_inner(hwnd)
}

pub fn close(hwnd: usize) {
    if !is_main_thread() {
        return;
    }
    close_inner(hwnd)
}

pub fn is_visible(hwnd: usize) -> bool {
    if !is_main_thread() {
        return true;
    }
    is_visible_inner(hwnd)
}

pub fn set_click_through(hwnd: usize, transparent: bool) {
    if !is_main_thread() {
        return;
    }
    set_click_through_inner(hwnd, transparent)
}

pub fn screen_size() -> (i32, i32) {
    if !is_main_thread() {
        return (1920, 1080);
    }
    screen_size_inner()
}

pub fn cursor_relative(title: &str) -> Option<(f64, f64, bool)> {
    if !is_main_thread() {
        return None;
    }
    cursor_relative_inner(title)
}
