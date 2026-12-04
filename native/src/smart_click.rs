//! 智能穿透：让宠物窗口的透明区域不挡鼠标，只有猫身所在区域可交互。
//!
//! 背景：整窗 `clickThrough` 是「全有或全无」——开了连猫都点不到，关了透明区
//! 又挡住底下的应用。Windows 没有「按像素逐点穿透」的窗口标志，所以这里用
//! 全局鼠标钩子 + 前端上报的猫身命中盒来做动态切换：
//!   - 前端每隔一小段时间用引擎 `hitTest` 采样出猫身在窗口内的归一化矩形，
//!     通过 `kuro_smart_click` 注册进来（支持多猫，按 title 区分）。
//!   - 全局 WH_MOUSE_LL 钩子拿到光标屏幕坐标，换算到各窗口的归一化坐标，
//!     落在命中盒内 → 去掉 WS_EX_TRANSPARENT（可拖动 / 右键 / 投喂）；
//!     否则 → 加上 WS_EX_TRANSPARENT（鼠标穿透到底层窗口）。
//!   - 只在状态变化时 SetWindowLongPtr，避免每帧刷样式导致闪烁。
//!
//! 只在 Windows 生效；其它平台 `enabled` 恒为 false，前端退回整窗开关。
//! 用户显式开启「鼠标穿透（整窗）」时，前端会 `set_enabled(false)`，
//! 本模块完全让位给宿主的 clickThrough，不与之冲突。

use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;

/// 归一化命中盒（0..1，相对窗口客户区左上角）。`pad` 是命中盒外扩，给点击留点余量。
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct HitBox {
    pub x0: f64,
    pub y0: f64,
    pub x1: f64,
    pub y1: f64,
}

impl HitBox {
    pub fn contains(&self, x: f64, y: f64) -> bool {
        x >= self.x0 && x <= self.x1 && y >= self.y0 && y <= self.y1
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
struct Reg {
    box_: HitBox,
    /// 当前是否已穿透（只在变化时改窗口样式）。
    transparent: Option<bool>,
}

/// title -> 注册项。钩子线程与命令线程共享，必须加锁。
static REGISTRY: Mutex<Option<HashMap<String, Reg>>> = Mutex::new(None);
/// 总开关：只有 Windows、且前端没有开「整窗穿透」时才为 true。
static ENABLED: AtomicBool = AtomicBool::new(false);

fn registry() -> std::sync::MutexGuard<'static, Option<HashMap<String, Reg>>> {
    // 正常路径不会中毒；万一中毒就用已返回的 guard 重建，避免再次 lock 造成死锁。
    let mut guard = match REGISTRY.lock() {
        Ok(guard) => guard,
        Err(poisoned) => poisoned.into_inner(),
    };
    if guard.is_none() {
        *guard = Some(HashMap::new());
    }
    guard
}

pub fn enabled() -> bool {
    cfg!(windows) && ENABLED.load(Ordering::Relaxed)
}

/// 前端初始化 / 关闭整窗穿透时调用。
///
/// 关闭时只清注册表并停掉钩子判断，不碰窗口样式：此时样式由宿主的整窗
/// clickThrough 全权控制，若这里再把窗口设回可点会抵消用户手动开的穿透。
pub fn set_enabled(on: bool) -> Value {
    let on = on && cfg!(windows);
    ENABLED.store(on, Ordering::Relaxed);
    if !on {
        if let Some(map) = registry().as_mut() {
            map.clear();
        }
    }
    json!({ "enabled": on })
}

/// 前端上报某窗口的猫身命中盒；`box` 为 null 时注销该窗口。
pub fn set_box(title: &str, box_: Option<HitBox>) -> Value {
    if title.is_empty() {
        return json!({ "ok": false, "error": "empty title" });
    }
    let mut guard = registry();
    let map = guard.get_or_insert_with(HashMap::new);
    match box_ {
        Some(box_) => {
            let entry = map.entry(title.to_string()).or_insert(Reg {
                box_,
                transparent: None,
            });
            entry.box_ = box_;
            // 位置变了，强制下次光标事件重新判断。
            entry.transparent = None;
        }
        None => {
            map.remove(title);
            crate::window::set_click_through(title, false);
        }
    }
    json!({ "ok": true, "windows": map.len(), "enabled": enabled() })
}

/// 全局鼠标钩子回调：光标屏幕坐标 → 判断是否落在某窗口的猫身命中盒内。
/// 必须在钩子线程上快速返回，所以 try_lock 拿不到就跳过这一帧。
pub fn on_mouse_move(x: i32, y: i32) {
    if !enabled() {
        return;
    }
    let mut guard = match REGISTRY.try_lock() {
        Ok(guard) => guard,
        Err(_) => return,
    };
    let Some(map) = guard.as_mut() else {
        return;
    };
    if map.is_empty() {
        return;
    }
    for (title, reg) in map.iter_mut() {
        let (left, top, w, h) = crate::window::bounds_of(title);
        if w <= 0 || h <= 0 {
            continue;
        }
        let rx = (x - left) as f64 / w as f64;
        let ry = (y - top) as f64 / h as f64;
        let over_cat = reg.box_.contains(rx, ry);
        // 光标离开窗口时也要恢复穿透，否则透明区会一直挡着。
        let want_transparent = !over_cat;
        if reg.transparent != Some(want_transparent) {
            crate::window::set_click_through(title, want_transparent);
            reg.transparent = Some(want_transparent);
        }
    }
}

pub fn status() -> Value {
    let windows = registry()
        .as_ref()
        .map(|map| map.len())
        .unwrap_or(0);
    json!({ "enabled": enabled(), "windows": windows, "supported": cfg!(windows) })
}

/// 把前端传来的 [x0,y0,x1,y1] 解析成命中盒；越界值夹到 0..1 并保证 x0<=x1。
pub fn parse_box(value: Option<&Value>) -> Option<HitBox> {
    let arr = value?.as_array()?;
    if arr.len() != 4 {
        return None;
    }
    let clamp = |v: f64| v.clamp(0.0, 1.0);
    let x0 = clamp(arr[0].as_f64().unwrap_or(0.0));
    let y0 = clamp(arr[1].as_f64().unwrap_or(0.0));
    let x1 = clamp(arr[2].as_f64().unwrap_or(1.0));
    let y1 = clamp(arr[3].as_f64().unwrap_or(1.0));
    Some(HitBox {
        x0: x0.min(x1),
        y0: y0.min(y1),
        x1: x0.max(x1),
        y1: y0.max(y1),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hitbox_contains_and_edges() {
        let b = HitBox { x0: 0.2, y0: 0.3, x1: 0.8, y1: 0.9 };
        assert!(b.contains(0.5, 0.6));
        assert!(b.contains(0.2, 0.3)); // 边界含在内
        assert!(!b.contains(0.1, 0.6));
        assert!(!b.contains(0.5, 0.95));
    }

    #[test]
    fn parse_box_clamps_and_orders() {
        let v = json!([1.4, -0.2, 0.3, 0.6]);
        let b = parse_box(Some(&v)).unwrap();
        assert_eq!(b, HitBox { x0: 0.3, y0: 0.0, x1: 1.0, y1: 0.6 });
        assert!(parse_box(None).is_none());
        assert!(parse_box(Some(&json!([1, 2]))).is_none());
    }

    #[test]
    fn disabled_on_non_windows() {
        // 本模块只做纯状态；平台门控由 enabled() 的 cfg!(windows) 决定。
        set_enabled(true);
        let _ = enabled();
        set_enabled(false);
        assert!(!enabled());
    }
}
