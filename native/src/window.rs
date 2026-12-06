//! 宠物窗口的拖动与显隐。
//!
//! OTools 宿主没有注册 tauri-plugin-window，前端调 `plugin:window|start_dragging`
//! 之类的 IPC 命令会直接返回 command not found。插件的 native 库与宿主同进程，
//! 因此这里直接操作自定义窗口：Windows 用 Win32 HWND，macOS 用 AppKit NSWindow
//! （见 macos_window.rs），其它平台退化为 no-op，前端仍可正常绘制猫咪。

use serde_json::{json, Value};
use std::sync::Mutex;

#[cfg(windows)]
mod platform {
    use windows_sys::Win32::Foundation::{HWND, POINT, RECT};
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        EnumWindows, FindWindowW, GetCursorPos, GetSystemMetrics, GetWindowLongPtrW,
        GetWindowRect, GetWindowTextLengthW, GetWindowTextW, IsWindowVisible, PostMessageW,
        SetWindowLongPtrW, SetWindowPos, ShowWindow, GWL_EXSTYLE, SW_HIDE, SWP_NOACTIVATE,
        SWP_NOSIZE, SWP_NOZORDER, WM_CLOSE, WS_EX_TRANSPARENT, SM_CXSCREEN, SM_CYSCREEN,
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

    pub fn size(hwnd: usize) -> (i32, i32) {
        let mut rect = RECT {
            left: 0,
            top: 0,
            right: 0,
            bottom: 0,
        };
        unsafe { GetWindowRect(hwnd as HWND, &mut rect) };
        (rect.right - rect.left, rect.bottom - rect.top)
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

    pub fn is_visible(hwnd: usize) -> bool {
        unsafe { IsWindowVisible(hwnd as HWND) != 0 }
    }

    pub fn close(hwnd: usize) {
        // 走 WM_CLOSE 才会触发 Tauri 的 CloseRequested，宿主能顺带清掉窗口注册表。
        unsafe { PostMessageW(hwnd as HWND, WM_CLOSE, 0, 0) };
    }

    /// 切换窗口的鼠标穿透（WS_EX_TRANSPARENT）。只改这一位，保留置顶等其它样式。
    /// 用于智能穿透：光标在猫身时去掉该位（可交互），在透明区时加上（穿透到底层）。
    pub fn set_click_through(hwnd: usize, transparent: bool) {
        unsafe {
            let style = GetWindowLongPtrW(hwnd as HWND, GWL_EXSTYLE);
            if style == 0 {
                return;
            }
            let next = if transparent {
                style | WS_EX_TRANSPARENT as isize
            } else {
                style & !(WS_EX_TRANSPARENT as isize)
            };
            if next != style {
                SetWindowLongPtrW(hwnd as HWND, GWL_EXSTYLE, next);
            }
        }
    }

    pub fn screen_size() -> (i32, i32) {
        unsafe { (GetSystemMetrics(SM_CXSCREEN), GetSystemMetrics(SM_CYSCREEN)) }
    }

    /// 光标相对指定窗口左上角的归一化位置（0..1 为窗口内，可超界）。
    /// 上游 KuroCat 桌面版靠 `onWindowCursor(relX, relY, overCat)` 驱动 Live2D 眼神，
    /// 这里让 OTools 的透明宠物窗也能拿到同样的坐标；超界值照样传，引擎自己 clamp。
    pub fn cursor_relative(title: &str) -> Option<(f64, f64, bool)> {
        let hwnd = find_window(title)?;
        let (cx, cy) = cursor();
        let mut rect = RECT { left: 0, top: 0, right: 0, bottom: 0 };
        unsafe { GetWindowRect(hwnd as HWND, &mut rect) };
        let w = rect.right - rect.left;
        let h = rect.bottom - rect.top;
        if w <= 0 || h <= 0 {
            return None;
        }
        let rel_x = (cx - rect.left) as f64 / w as f64;
        let rel_y = (cy - rect.top) as f64 / h as f64;
        let inside = rel_x >= 0.0 && rel_x <= 1.0 && rel_y >= 0.0 && rel_y <= 1.0;
        Some((rel_x, rel_y, inside))
    }

    /// 枚举所有标题以 prefix 开头且可见的顶层窗口（用于多猫窗口）。
    pub fn find_by_prefix(prefix: &str) -> Vec<(usize, String)> {
        struct Ctx {
            prefix_utf16: Vec<u16>,
            out: Vec<(usize, String)>,
        }
        unsafe extern "system" fn callback(hwnd: HWND, lparam: isize) -> i32 {
            let ctx = &mut *(lparam as *mut Ctx);
            if IsWindowVisible(hwnd) == 0 {
                return 1;
            }
            let len = GetWindowTextLengthW(hwnd);
            if len <= 0 {
                return 1;
            }
            let mut buf = vec![0u16; (len as usize) + 1];
            let got = GetWindowTextW(hwnd, buf.as_mut_ptr(), buf.len() as i32) as usize;
            if got == 0 {
                return 1;
            }
            let title = String::from_utf16_lossy(&buf[..got]);
            let wide: Vec<u16> = title.encode_utf16().collect();
            if wide.len() >= ctx.prefix_utf16.len()
                && wide[..ctx.prefix_utf16.len()] == ctx.prefix_utf16[..]
            {
                ctx.out.push((hwnd as usize, title));
            }
            1
        }
        let mut ctx = Ctx {
            prefix_utf16: prefix.encode_utf16().collect(),
            out: Vec::new(),
        };
        unsafe {
            EnumWindows(Some(callback), &mut ctx as *mut Ctx as isize);
        }
        ctx.out
    }
}

// macOS：插件 native 与宿主同进程，直接走 AppKit 的 NSWindow 找窗 + setFrameOrigin:。
// 宿主没有注册 tauri-plugin-window，也没有「移动自定义插件窗口」命令，前端兜底必然失效。
#[cfg(target_os = "macos")]
use crate::macos_window as platform;

#[cfg(not(any(windows, target_os = "macos")))]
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
    pub fn size(_hwnd: usize) -> (i32, i32) {
        (300, 340)
    }
    pub fn move_to(_hwnd: usize, _x: i32, _y: i32) {}
    pub fn hide(_hwnd: usize) {}
    pub fn is_visible(_hwnd: usize) -> bool {
        true
    }
    pub fn close(_hwnd: usize) {}
    pub fn set_click_through(_hwnd: usize, _transparent: bool) {}
    pub fn screen_size() -> (i32, i32) {
        (1920, 1080)
    }
    pub fn cursor_relative(_title: &str) -> Option<(f64, f64, bool)> {
        None
    }
    pub fn find_by_prefix(_prefix: &str) -> Vec<(usize, String)> {
        Vec::new()
    }
}

/// 纯几何计算：给定屏幕尺寸与窗口 (hwnd, w, h) 列表，算出各自 (x, y)。
/// 从右下角起网格排列：列从右往左，行从下往上；超出屏幕的窗口夹到边距内。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct Placement {
    hwnd: usize,
    x: i32,
    y: i32,
    w: i32,
    h: i32,
}

fn compute_placements(
    windows: &[(usize, i32, i32)],
    screen_w: i32,
    screen_h: i32,
    margin: i32,
    gap: i32,
) -> (Vec<Placement>, i32, i32) {
    let max_w = windows.iter().map(|(_, w, _)| *w).max().unwrap_or(300);
    let max_h = windows.iter().map(|(_, _, h)| *h).max().unwrap_or(340);
    let cell_w = (max_w + gap).max(1);
    let cell_h = (max_h + gap).max(1);
    let cols = ((screen_w - margin * 2 + gap) / cell_w).max(1);

    let placed: Vec<Placement> = windows
        .iter()
        .enumerate()
        .map(|(index, (hwnd, w, h))| {
            let col = (index % cols as usize) as i32;
            let row = (index / cols as usize) as i32;
            let right = screen_w - margin - col * cell_w;
            let bottom = screen_h - margin - row * cell_h;
            Placement {
                hwnd: *hwnd,
                x: (right - *w).max(margin),
                y: (bottom - *h).max(margin),
                w: *w,
                h: *h,
            }
        })
        .collect();
    let rows = (placed.len() as i32 + cols - 1) / cols;
    (placed, cols, rows)
}

/// 把标题以「KuroCat · 桌宠」开头的所有窗口从右下角起网格排列，直到铺满屏幕。
/// 窗口尺寸不同（2D 300×340 / 3D 420×460），统一以各自实际尺寸占位，
/// 按行从下往上、列从右往左排；超出屏幕的窗口叠到最上一行右侧。
pub fn arrange(prefix: &str) -> Result<Value, String> {
    let mut windows: Vec<(usize, i32, i32)> = platform::find_by_prefix(prefix)
        .into_iter()
        .map(|(hwnd, _)| {
            let (w, h) = platform::size(hwnd);
            (hwnd, if w > 0 { w } else { 300 }, if h > 0 { h } else { 340 })
        })
        .collect();
    if windows.is_empty() {
        return Ok(json!({ "arranged": 0, "windows": [] }));
    }
    // 按 hwnd 排序保证排列稳定。
    windows.sort_by_key(|(hwnd, _, _)| *hwnd);

    let (screen_w, screen_h) = platform::screen_size();
    let margin = 8i32;
    let gap = 12i32;
    let (placed, cols, rows) = compute_placements(&windows, screen_w, screen_h, margin, gap);
    let placed_json: Vec<Value> = placed
        .iter()
        .map(|p| {
            platform::move_to(p.hwnd, p.x, p.y);
            json!({ "hwnd": p.hwnd, "x": p.x, "y": p.y, "w": p.w, "h": p.h })
        })
        .collect();
    Ok(json!({
        "arranged": placed_json.len(),
        "cols": cols,
        "rows": rows,
        "screen": { "w": screen_w, "h": screen_h },
        "windows": placed_json,
    }))
}

/// 纯几何计算：猫窗右缘贴屏、从下往上等距叠放。
/// `render_scale` 是设置里用户的渲染缩放：猫越大列间距越大，重叠始终只是一点点。
fn compute_peek_placements(
    windows: &[(usize, i32, i32)],
    screen_w: i32,
    screen_h: i32,
    edge: &str,
    render_scale: f64,
) -> (Vec<Placement>, i32) {
    let margin = 8i32;
    let max_h = windows.iter().map(|(_, _, h)| *h).max().unwrap_or(460);
    let count = windows.len() as i32;
    // Windows 没有 Retina 缩放，CSS 点≈物理点，基准 120 直接用。
    let safe_scale = if render_scale > 0.2 && render_scale < 3.0 { render_scale } else { 1.0 };
    let desired_step = (120.0_f64 * safe_scale).round() as i32;
    let fit_step = if count > 1 {
        (screen_h - margin * 2 - max_h) / (count - 1)
    } else {
        desired_step
    };
    let step = desired_step.min(fit_step).max(24);
    let right_side = edge != "left";
    let placed = windows
        .iter()
        .enumerate()
        .map(|(index, (hwnd, w, h))| Placement {
            hwnd: *hwnd,
            x: if right_side {
                (screen_w - *w + 2).max(0)
            } else {
                -2
            },
            y: (screen_h - margin - *h - (index as i32) * step).max(margin),
            w: *w,
            h: *h,
        })
        .collect();
    (placed, step)
}

/// 贴边收缩：把所有猫窗的右边缘贴到屏幕右侧，并从下往上等距叠放。
/// 上游引擎负责把猫渲染成侧趴、只露眼睛和爪子；这里只负责把透明窗口摆到位。
pub fn peek_arrange(
    prefix: &str,
    edge: &str,
    render_scale: f64,
    allowed_cats: Option<&[String]>,
) -> Result<Value, String> {
    let mut windows: Vec<(usize, String, i32, i32)> = platform::find_by_prefix(prefix)
        .into_iter()
        .filter(|(_, title)| {
            let Some(allowed) = allowed_cats else { return true };
            let cat_id = title.rsplit(" · ").next().unwrap_or("");
            allowed.iter().any(|id| id == cat_id)
        })
        .map(|(hwnd, title)| {
            let (w, h) = platform::size(hwnd);
            (hwnd, title, if w > 0 { w } else { 420 }, if h > 0 { h } else { 460 })
        })
        .collect();
    if windows.is_empty() {
        return Ok(json!({ "arranged": 0, "windows": [] }));
    }
    // 标题排序保证多猫顺序稳定；新开一只猫后重新排列不会换位置。
    windows.sort_by(|a, b| a.1.cmp(&b.1));

    let (screen_w, screen_h) = platform::screen_size();
    let sizes: Vec<(usize, i32, i32)> = windows
        .iter()
        .map(|(hwnd, _, w, h)| (*hwnd, *w, *h))
        .collect();
    let (placed, step) = compute_peek_placements(&sizes, screen_w, screen_h, edge, render_scale);
    let right_side = edge != "left";

    let placed_json: Vec<Value> = placed
        .iter()
        .zip(windows.iter())
        .map(|(p, (_, title, _, _))| {
            platform::move_to(p.hwnd, p.x, p.y);
            json!({ "hwnd": p.hwnd, "title": title, "x": p.x, "y": p.y, "w": p.w, "h": p.h })
        })
        .collect();
    Ok(json!({
        "arranged": placed_json.len(),
        "edge": if right_side { "right" } else { "left" },
        "step": step,
        "screen": { "w": screen_w, "h": screen_h },
        "windows": placed_json,
    }))
}

/// 自由模式窗口位置的纯几何裁剪：永远留 8px 安全边距，小屏也不会夹成负数。
fn clamp_roam_origin(x: i32, y: i32, dx: i32, dy: i32, w: i32, h: i32, sw: i32, sh: i32) -> (i32, i32) {
    let margin = 8i32;
    (
        (x + dx).clamp(margin, (sw - w - margin).max(margin)),
        (y + dy).clamp(margin, (sh - h - margin).max(margin)),
    )
}

/// 自由模式：把指定猫窗按增量移动一小步，并夹在主屏可见范围内。
/// 节奏与随机方向由前端控制，这里只负责找窗口、裁剪边界、真正摆位。
pub fn roam_step(title: &str, dx: i32, dy: i32) -> Result<Value, String> {
    let hwnd = platform::find_window(title)
        .ok_or_else(|| format!("找不到宠物窗口：{}", title))?;
    let (w, h) = platform::size(hwnd);
    let (sw, sh) = platform::screen_size();
    let (x, y) = platform::origin(hwnd);
    let (next_x, next_y) = clamp_roam_origin(x, y, dx, dy, w, h, sw, sh);
    platform::move_to(hwnd, next_x, next_y);
    Ok(json!({
        "moved": true,
        "title": title,
        "x": next_x,
        "y": next_y,
        "w": w,
        "h": h,
        "screen": { "w": sw, "h": sh },
    }))
}

/// 查询指定猫窗的当前位置/尺寸与主屏尺寸，供拖动结束时判断「是否拖到了屏幕边缘」。
pub fn bounds(title: &str) -> Result<Value, String> {
    let hwnd = platform::find_window(title)
        .ok_or_else(|| format!("找不到宠物窗口：{}", title))?;
    let (x, y) = platform::origin(hwnd);
    let (w, h) = platform::size(hwnd);
    let (sw, sh) = platform::screen_size();
    Ok(json!({
        "available": true,
        "title": title,
        "x": x,
        "y": y,
        "w": w,
        "h": h,
        "screen": { "w": sw, "h": sh },
    }))
}

/// 智能穿透内部用：返回 (left, top, w, h)，找不到窗口时 w/h 为 0。
pub(crate) fn bounds_of(title: &str) -> (i32, i32, i32, i32) {
    match platform::find_window(title) {
        Some(hwnd) => {
            let (x, y) = platform::origin(hwnd);
            let (w, h) = platform::size(hwnd);
            (x, y, w, h)
        }
        None => (0, 0, 0, 0),
    }
}

/// 智能穿透内部用：按窗口标题切换鼠标穿透样式。找不到窗口时静默跳过。
pub(crate) fn set_click_through(title: &str, transparent: bool) {
    if let Some(hwnd) = platform::find_window(title) {
        platform::set_click_through(hwnd, transparent);
    }
}

/// 查询光标相对宠物窗口的位置，供前端驱动上游引擎的 onWindowCursor（眼睛跟随）。
/// 找不到窗口时返回 `available: false`，前端可退回窗口内 pointermove。
pub fn cursor(title: &str) -> Value {
    match platform::cursor_relative(title) {
        Some((x, y, inside)) => json!({
            "available": true,
            "x": x,
            "y": y,
            "inside": inside,
        }),
        None => json!({ "available": false, "x": 0.5, "y": 0.5, "inside": false }),
    }
}

/// 查询宠物窗口是否真的显示着。隐藏（右键「隐藏窗口」）或已关闭时返回 false，
/// 前端据此把该猫的音效静音：音效只应该从看得见的猫身上发出来。
/// 非 Windows 平台没有窗口句柄，返回 available:false，前端按可见处理。
pub fn visible(title: &str) -> Value {
    #[cfg(windows)]
    {
        let shown = platform::find_window(title)
            .map(platform::is_visible)
            .unwrap_or(false);
        json!({ "available": true, "visible": shown })
    }
    #[cfg(not(windows))]
    {
        let _ = title;
        json!({ "available": false, "visible": true })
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
/// 多猫窗口标题统一前缀：2D/3D/带猫名都从这里起头，便于 EnumWindows 归类。
pub const PET_TITLE_PREFIX: &str = "KuroCat · 桌宠";

fn handle(title: &str) -> Result<usize, String> {
    platform::find_window(title)
        .or_else(|| platform::find_window(PET_TITLE_PREFIX))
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn arrangement_starts_bottom_right_and_fills_right_to_left() {
        // 1920×1080 屏幕，边距 8、间距 12，4 只 300×340 的猫全部放同一行。
        // cell = 312×352，cols = (1920-16+12)/312 = 6。
        let windows = vec![
            (1usize, 300, 340),
            (2, 300, 340),
            (3, 300, 340),
            (4, 300, 340),
        ];
        let (placed, cols, rows) = compute_placements(&windows, 1920, 1080, 8, 12);
        assert_eq!(cols, 6);
        assert_eq!(rows, 1);
        // 第 1 只贴右下角：x = 1920-8-300 = 1612, y = 1080-8-340 = 732。
        assert_eq!(placed[0], Placement { hwnd: 1, x: 1612, y: 732, w: 300, h: 340 });
        // 第 2 只左移一个 cell：x = 1612-312 = 1300。
        assert_eq!(placed[1].x, 1300);
        assert_eq!(placed[1].y, 732);
        assert_eq!(placed[2].x, 988);
        assert_eq!(placed[3].x, 676);
    }

    #[test]
    fn arrangement_wraps_to_row_above() {
        // 窄屏 700×500，cell=312×352，cols=(700-16+12)/312=2。
        // 3 只猫：第 3 只换到上一行。
        let windows = vec![(1usize, 300, 340), (2, 300, 340), (3, 300, 340)];
        let (placed, cols, rows) = compute_placements(&windows, 700, 500, 8, 12);
        assert_eq!(cols, 2);
        assert_eq!(rows, 2);
        assert_eq!(placed[0].x, 392); // 700-8-300
        assert_eq!(placed[1].x, 80);  // 392-312
        // 第 3 只：row=1，bottom = 500-8-352 = 140，y = 140-340 = -200 → clamp 到 margin=8。
        assert_eq!(placed[2].x, 392);
        assert_eq!(placed[2].y, 8);
    }

    #[test]
    fn arrangement_clamps_single_window_inside_screen() {
        let windows = vec![(9usize, 300, 340)];
        let (placed, cols, rows) = compute_placements(&windows, 320, 200, 8, 12);
        assert_eq!(cols, 1);
        assert_eq!(rows, 1);
        assert_eq!(placed[0].x, 12); // 320-8-300，仍在屏幕内
        assert_eq!(placed[0].y, 8);  // 200-8-340 < 8，夹到边距
    }

    #[test]
    fn peek_arrangement_stacks_right_edge_bottom_up() {
        let windows = vec![(1usize, 420, 460), (2, 420, 460), (3, 420, 460)];
        let (placed, step) = compute_peek_placements(&windows, 1920, 1080, "right", 1.0);
        // 基准 120 < fit 302，用基准：猫只重叠一点点。
        assert_eq!(step, 120);
        // 右边缘故意越界 2px，猫爪正好扒在屏幕边缘。
        assert_eq!(placed[0].x, 1502); // 1920-420+2
        assert_eq!(placed[0].y, 612);  // 1080-8-460
        assert_eq!(placed[1].y, 492);
        assert_eq!(placed[2].y, 372);
    }

    #[test]
    fn peek_arrangement_step_follows_render_scale() {
        let windows = vec![(1usize, 420, 460), (2, 420, 460)];
        // 猫放大 1.6 倍：间距同比放大到 192，重叠比例保持不变。
        let (_, big) = compute_peek_placements(&windows, 1920, 1080, "right", 1.6);
        assert_eq!(big, 192);
        // 猫缩小一半：间距收紧到 60，整列更紧凑。
        let (_, small) = compute_peek_placements(&windows, 1920, 1080, "right", 0.5);
        assert_eq!(small, 60);
    }

    #[test]
    fn peek_arrangement_compresses_step_on_short_screen() {
        let windows = vec![(1usize, 420, 460), (2, 420, 460), (3, 420, 460)];
        let (placed, step) = compute_peek_placements(&windows, 1920, 700, "right", 1.0);
        // 屏幕矮，fit=(700-16-460)/2=112 < 170，让位于屏幕高度。
        assert_eq!(step, 112);
        assert_eq!(placed[0].y, 232);
        assert_eq!(placed[2].y, 8); // 232-224=8，不再往上溢出
    }

    #[test]
    fn roam_keeps_whole_window_inside_screen() {
        // 右下角继续往外跑：夹到 1920-420-8 / 1080-460-8。
        assert_eq!(super::clamp_roam_origin(1500, 800, 400, 300, 420, 460, 1920, 1080), (1492, 612));
        // 左上角继续往外跑：留 8px 安全边距。
        assert_eq!(super::clamp_roam_origin(100, 100, -500, -500, 420, 460, 1920, 1080), (8, 8));
        // 比窗口还小的屏幕也不会产生负坐标。
        assert_eq!(super::clamp_roam_origin(0, 0, -5, -5, 420, 460, 300, 200), (8, 8));
    }
}
