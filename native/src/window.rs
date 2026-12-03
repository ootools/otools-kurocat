//! 宠物窗口的拖动与显隐。
//!
//! OTools 宿主没有注册 tauri-plugin-window，前端调 `plugin:window|start_dragging`
//! 之类的 IPC 命令会直接返回 command not found。插件的 native 库与宿主同进程，
//! 因此这里直接对自定义窗口的 HWND 发 Win32 消息；非 Windows 平台退化为 no-op，
//! 前端仍可正常绘制猫咪，只是不能拖动。

use serde_json::{json, Value};
use std::sync::Mutex;

#[cfg(windows)]
mod platform {
    use windows_sys::Win32::Foundation::{HWND, POINT, RECT};
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        FindWindowW, GetCursorPos, GetSystemMetrics, GetWindowRect, PostMessageW, SetWindowPos,
        ShowWindow, SW_HIDE, SWP_NOACTIVATE, SWP_NOSIZE, SWP_NOZORDER, WM_CLOSE, SM_CXSCREEN,
        SM_CYSCREEN,
    };

    pub fn find_window(title: &str) -> Option<usize> {
        let wide: Vec<u16> = title.encode_utf16().chain(std::iter::once(0)).collect();
        let hwnd = unsafe { FindWindowW(std::ptr::null(), wide.as_ptr()) };
        if hwnd.is_null() {
            None
        } else {
            Some(hwnd as usize)
        }
    }

    pub fn cursor() -> (i32, i32) {
        let mut point = POINT { x: 0, y: 0 };
        unsafe { GetCursorPos(&mut point) };
        (point.x, point.y)
    }

    pub fn origin(hwnd: usize) -> (i32, i32) {
        let mut rect = RECT {
            left: 0,
            top: 0,
            right: 0,
            bottom: 0,
        };
        unsafe { GetWindowRect(hwnd as HWND, &mut rect) };
        (rect.left, rect.top)
    }

    pub fn move_to(hwnd: usize, x: i32, y: i32) {
        unsafe {
            SetWindowPos(
                hwnd as HWND,
                std::ptr::null_mut(),
                x,
                y,
                0,
                0,
                SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE,
            );
        }
    }

    pub fn hide(hwnd: usize) {
        unsafe { ShowWindow(hwnd as HWND, SW_HIDE) };
    }

    pub fn close(hwnd: usize) {
        // 走 WM_CLOSE 才会触发 Tauri 的 CloseRequested，宿主能顺带清掉窗口注册表。
        unsafe { PostMessageW(hwnd as HWND, WM_CLOSE, 0, 0) };
    }

    pub fn screen_size() -> (i32, i32) {
        unsafe { (GetSystemMetrics(SM_CXSCREEN), GetSystemMetrics(SM_CYSCREEN)) }
    }
}

#[cfg(not(windows))]
mod platform {
    pub fn find_window(_title: &str) -> Option<usize> {
        None
    }
    pub fn cursor() -> (i32, i32) {
        (0, 0)
    }
    pub fn origin(_hwnd: usize) -> (i32, i32) {
        (0, 0)
    }
    pub fn move_to(_hwnd: usize, _x: i32, _y: i32) {}
    pub fn hide(_hwnd: usize) {}
    pub fn close(_hwnd: usize) {}
    pub fn screen_size() -> (i32, i32) {
        (1920, 1080)
    }
}

struct DragState {
    hwnd: usize,
    cursor_x: i32,
    cursor_y: i32,
    origin_x: i32,
    origin_y: i32,
}

static DRAG: Mutex<Option<DragState>> = Mutex::new(None);
const PET_TITLE: &str = "KuroCat · 桌宠";

fn handle(title: &str) -> Result<usize, String> {
    platform::find_window(title)
        .or_else(|| platform::find_window(PET_TITLE))
        .ok_or_else(|| format!("找不到宠物窗口：{title}"))
}

pub fn begin(title: &str) -> Result<Value, String> {
    let hwnd = handle(title)?;
    let (cursor_x, cursor_y) = platform::cursor();
    let (origin_x, origin_y) = platform::origin(hwnd);
    let mut guard = DRAG.lock().map_err(|_| "拖动状态锁失败".to_string())?;
    *guard = Some(DragState {
        hwnd,
        cursor_x,
        cursor_y,
        origin_x,
        origin_y,
    });
    Ok(json!({ "dragging": true, "hwnd": hwnd }))
}

pub fn move_current() -> Result<Value, String> {
    let (hwnd, cursor_x, cursor_y, origin_x, origin_y) = {
        let guard = DRAG.lock().map_err(|_| "拖动状态锁失败".to_string())?;
        let state = guard.as_ref().ok_or("拖动尚未开始")?;
        (
            state.hwnd,
            state.cursor_x,
            state.cursor_y,
            state.origin_x,
            state.origin_y,
        )
    };
    let (x, y) = platform::cursor();
    platform::move_to(hwnd, origin_x + x - cursor_x, origin_y + y - cursor_y);
    Ok(json!({ "moved": true }))
}

pub fn end() -> Value {
    if let Ok(mut guard) = DRAG.lock() {
        *guard = None;
    }
    json!({ "dragging": false })
}

pub fn hide(title: &str) -> Result<Value, String> {
    let hwnd = handle(title)?;
    platform::hide(hwnd);
    Ok(json!({ "hidden": true }))
}

pub fn close(title: &str) -> Result<Value, String> {
    let hwnd = handle(title)?;
    platform::close(hwnd);
    Ok(json!({ "closed": true }))
}

pub fn reset_position(title: &str) -> Result<Value, String> {
    let hwnd = handle(title)?;
    let (screen_w, screen_h) = platform::screen_size();
    let (x, y) = (screen_w - 320, screen_h - 380);
    platform::move_to(hwnd, x.max(0), y.max(0));
    Ok(json!({ "x": x, "y": y }))
}
