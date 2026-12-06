//! 多猫上屏时的键盘音效仲裁。
//!
//! 每只猫是一个独立 webview，各自跑一份 3D/2D 引擎，键鼠输入又是全局的 ——
//! 结果就是按一个键 N 只猫同时发声，听起来像破音。这里在 native 侧按「同一次按键」
//! 去重：同一个键码在 400ms 内算同一次事件，只放行前 `limit` 只猫发声
//! （设置项 `keySoundPlays`，默认 1）。
//!
//! 前端每批输入先调一次 `kuro_sound_claim`，拿到「这批里哪些按键该发声」，
//! 再逐条驱动动画 —— 一次 IPC，不阻塞逐帧动画。

use std::sync::Mutex;

/// 同一个键码在这个窗口内的多次上报视为同一次按键。
const CLAIM_WINDOW_MS: u64 = 400;

static CLAIMS: Mutex<Vec<(i32, u64, Vec<String>)>> = Mutex::new(Vec::new());

/// 返回与 `keys` 等长的布尔数组：true 表示这次按键归当前这只猫发声。
pub fn claim(keys: &[i32], from: &str, limit: usize) -> Vec<bool> {
    let limit = limit.max(1);
    let now = crate::store::now_ms();
    let Ok(mut guard) = CLAIMS.lock() else {
        return keys.iter().map(|_| true).collect();
    };
    guard.retain(|(_, ts, _)| now.saturating_sub(*ts) < CLAIM_WINDOW_MS);
    keys.iter()
        .map(|vk| {
            if let Some(entry) = guard.iter_mut().find(|(key, _, _)| key == vk) {
                if entry.2.iter().any(|id| id == from) {
                    return false;
                }
                if entry.2.len() >= limit {
                    return false;
                }
                entry.2.push(from.to_string());
                true
            } else {
                guard.push((*vk, now, vec![from.to_string()]));
                true
            }
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn reset() {
        CLAIMS.lock().unwrap().clear();
    }

    #[test]
    fn only_first_cat_plays_by_default() {
        reset();
        assert_eq!(claim(&[65], "cat-a", 1), vec![true]);
        // 第二只猫同一按键：不发声
        assert_eq!(claim(&[65], "cat-b", 1), vec![false]);
        // 同一只猫重复上报也不发声
        assert_eq!(claim(&[65], "cat-a", 1), vec![false]);
    }

    #[test]
    fn limit_allows_multiple_cats() {
        reset();
        assert_eq!(claim(&[65], "cat-a", 2), vec![true]);
        assert_eq!(claim(&[65], "cat-b", 2), vec![true]);
        assert_eq!(claim(&[65], "cat-c", 2), vec![false]);
    }

    #[test]
    fn different_keys_are_independent() {
        reset();
        assert_eq!(claim(&[65], "cat-a", 1), vec![true]);
        assert_eq!(claim(&[66], "cat-b", 1), vec![true]);
    }

    #[test]
    fn batch_claim_returns_one_flag_per_key() {
        reset();
        assert_eq!(claim(&[65, 66], "cat-a", 1), vec![true, true]);
        assert_eq!(claim(&[65, 66], "cat-b", 1), vec![false, false]);
    }
}
