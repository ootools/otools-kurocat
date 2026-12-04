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

pub fn find_window(target: &str) -> Option<usize> {
    windows().into_iter().find(|win| title(*win) == target).map(|win| win as usize)
}

pub fn find_by_prefix(prefix: &str) -> Vec<(usize, String)> {
    windows()
        .into_iter()
        .map(|win| (win, title(win)))
        .filter(|(_, name)| name.starts_with(prefix))
        .map(|(win, name)| (win as usize, name))
        .collect()
}

pub fn cursor() -> (i32, i32) {
    unsafe {
        let pt = send_point(class("NSEvent"), sel("mouseLocation"));
        (pt.x.round() as i32, pt.y.round() as i32)
    }
}

pub fn origin(hwnd: usize) -> (i32, i32) {
    let rect = frame(hwnd as *mut c_void);
    let screen_h = frame(main_screen()).size.height;
    top_left(rect, screen_h)
}

pub fn size(hwnd: usize) -> (i32, i32) {
    let rect = frame(hwnd as *mut c_void);
    (rect.size.width.round() as i32, rect.size.height.round() as i32)
}

pub fn move_to(hwnd: usize, x: i32, y: i32) {
    let win = hwnd as *mut c_void;
    let rect = frame(win);
    let screen_h = frame(main_screen()).size.height;
    let point = appkit_origin(x, y, rect.size.height.round() as i32, screen_h);
    unsafe { send_void(win, sel("setFrameOrigin:"), point) };
}

pub fn hide(hwnd: usize) {
    unsafe { send_void(hwnd as *mut c_void, sel("orderOut:"), std::ptr::null_mut::<c_void>()) };
}

pub fn close(hwnd: usize) {
    unsafe { send_void(hwnd as *mut c_void, sel("close")) };
}

pub fn is_visible(hwnd: usize) -> bool {
    unsafe { send_bool(hwnd as *mut c_void, sel("isVisible")) != 0 }
}

/// 智能穿透的 macOS 对应项：NSWindow.ignoresMouseEvents。
pub fn set_click_through(hwnd: usize, transparent: bool) {
    unsafe {
        send_void(
            hwnd as *mut c_void,
            sel("setIgnoresMouseEvents:"),
            // Objective-C BOOL 在寄存器里按整型参数传递，用 c_int 满足 Rust 变参约束。
            if transparent { 1 as c_int } else { 0 as c_int },
        )
    };
}

pub fn screen_size() -> (i32, i32) {
    let rect = frame(main_screen());
    (rect.size.width.round() as i32, rect.size.height.round() as i32)
}

/// 光标相对指定窗口左上角的归一化位置（0..1 为窗口内，可超界）。
pub fn cursor_relative(title: &str) -> Option<(f64, f64, bool)> {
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
