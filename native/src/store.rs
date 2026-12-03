//! 猫咪皮肤、设置与交互动作的本地存储。
//!
//! 数据落在 dirs::data_dir()/otools-kurocat/：
//!   cats.json     皮肤表 + 当前角色（对应上游 KuroCat 的 cats.json）
//!   settings.json 外观、输入捕获、状态服务设置
//!   endpoint.json 状态服务地址与 token（供外部 AI / hook 读取）
//! 文件是唯一事实来源：MCP 改动后立即落盘，宠物窗口下次轮询即可看到。

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(default)]
pub struct Palette {
    pub body: String,
    pub belly: String,
    pub ear_inner: String,
    pub eye: String,
    pub nose: String,
    pub paw: String,
    pub stripe: String,
}

impl Default for Palette {
    fn default() -> Self {
        Self {
            body: "#2f2f3a".into(),
            belly: "#54545f".into(),
            ear_inner: "#e290b2".into(),
            eye: "#ffd166".into(),
            nose: "#f19ab0".into(),
            paw: "#3b3b47".into(),
            stripe: "#17171d".into(),
        }
    }
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct Spot {
    /// 相对于头部包围盒的归一化坐标 0..1（左上为 0,0）
    pub x: f64,
    pub y: f64,
    /// 归一化半径，0..0.25
    pub r: f64,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct Pattern {
    /// none | tuxedo | tabby | spots
    pub kind: String,
    pub color: String,
    pub spots: Vec<Spot>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(default)]
pub struct Face {
    /// round | wedge
    pub shape: String,
    /// round | almond | sleepy
    pub eye: String,
    /// pointed | folded
    pub ear: String,
}

impl Default for Face {
    fn default() -> Self {
        Self {
            shape: "round".into(),
            eye: "round".into(),
            ear: "pointed".into(),
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(default)]
pub struct Cat {
    pub id: String,
    pub name: String,
    pub builtin: bool,
    pub palette: Palette,
    pub pattern: Pattern,
    pub face: Face,
    /// none | collar | headphone | fish
    pub accessory: String,
    pub scale: f64,
}

impl Default for Cat {
    fn default() -> Self {
        Self {
            id: String::new(),
            name: String::new(),
            builtin: false,
            palette: Palette::default(),
            pattern: Pattern::default(),
            face: Face::default(),
            accessory: "none".into(),
            scale: 1.0,
        }
    }
}

impl Cat {
    fn normalize(&mut self) {
        self.id = self.id.trim().to_lowercase();
        self.name = self.name.trim().to_string();
        if self.name.is_empty() {
            self.name = self.id.clone();
        }
        if !(0.5..=1.8).contains(&self.scale) {
            self.scale = 1.0;
        }
        self.pattern.spots.truncate(16);
        for spot in &mut self.pattern.spots {
            spot.x = spot.x.clamp(0.0, 1.0);
            spot.y = spot.y.clamp(0.0, 1.0);
            spot.r = spot.r.clamp(0.0, 0.25);
        }
        let known = ["none", "tuxedo", "tabby", "spots"];
        if !known.contains(&self.pattern.kind.as_str()) {
            self.pattern.kind = "none".into();
        }
        let faces = ["round", "wedge"];
        if !faces.contains(&self.face.shape.as_str()) {
            self.face.shape = "round".into();
        }
        let eyes = ["round", "almond", "sleepy"];
        if !eyes.contains(&self.face.eye.as_str()) {
            self.face.eye = "round".into();
        }
        let ears = ["pointed", "folded"];
        if !ears.contains(&self.face.ear.as_str()) {
            self.face.ear = "pointed".into();
        }
        let accessories = ["none", "collar", "headphone", "fish"];
        if !accessories.contains(&self.accessory.as_str()) {
            self.accessory = "none".into();
        }
    }

    pub fn to_json(&self) -> Value {
        serde_json::to_value(self).unwrap_or_else(|_| json!({}))
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
// 前端和 MCP 都用 camelCase；老版本落盘的文件是 snake_case，用 alias 兼容读取。
#[serde(default, rename_all = "camelCase")]
pub struct Settings {
    pub scale: f64,
    pub opacity: f64,
    #[serde(alias = "always_on_top")]
    pub always_on_top: bool,
    #[serde(alias = "click_through")]
    pub click_through: bool,
    pub sound: bool,
    #[serde(alias = "capture_input")]
    pub capture_input: bool,
    #[serde(alias = "show_key_bubble")]
    pub show_key_bubble: bool,
    #[serde(alias = "idle_sleep_secs")]
    pub idle_sleep_secs: u64,
    #[serde(alias = "status_enabled")]
    pub status_enabled: bool,
    #[serde(alias = "status_port")]
    pub status_port: u16,
    #[serde(alias = "show_status_bubble")]
    pub show_status_bubble: bool,
    pub locale: String,
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            scale: 1.0,
            opacity: 0.92,
            always_on_top: true,
            click_through: false,
            sound: true,
            capture_input: true,
            show_key_bubble: true,
            idle_sleep_secs: 90,
            status_enabled: true,
            status_port: 27422,
            show_status_bubble: true,
            locale: "zh-CN".into(),
        }
    }
}

impl Settings {
    fn normalize(&mut self) {
        self.scale = self.scale.clamp(0.5, 1.8);
        self.opacity = self.opacity.clamp(0.2, 1.0);
        if !(1024..=65535).contains(&self.status_port) {
            self.status_port = 27422;
        }
        self.idle_sleep_secs = self.idle_sleep_secs.clamp(15, 3600);
    }
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct Action {
    pub seq: u64,
    pub action: String,
    pub ts: u64,
}

#[derive(Debug, Serialize, Deserialize)]
struct CatsFile {
    #[serde(default)]
    cats: Vec<Cat>,
    #[serde(default)]
    active: String,
}

pub struct Store {
    cats: Vec<Cat>,
    active: String,
    pub settings: Settings,
    actions: Vec<Action>,
    action_seq: u64,
}

static STORE: OnceLock<Mutex<Store>> = OnceLock::new();

pub fn data_dir() -> PathBuf {
    dirs::data_dir()
        .unwrap_or_else(|| PathBuf::from("."))
        .join("otools-kurocat")
}

fn ensure_dir() -> PathBuf {
    let dir = data_dir();
    let _ = fs::create_dir_all(&dir);
    dir
}

fn read_json<T: serde::de::DeserializeOwned>(path: &Path) -> Option<T> {
    let raw = fs::read(path).ok()?;
    serde_json::from_slice(&raw).ok()
}

fn write_json<T: Serialize>(path: &Path, value: &T) -> Result<(), String> {
    let tmp = path.with_extension("json.tmp");
    let text = serde_json::to_string_pretty(value).map_err(|e| e.to_string())?;
    fs::write(&tmp, text).map_err(|e| e.to_string())?;
    fs::rename(&tmp, path).map_err(|e| e.to_string())
}

pub fn builtin_cats() -> Vec<Cat> {
    let mut cats = Vec::new();
    let presets: [(&str, &str, &str, &str, &str, &str); 3] = [
        (
            "builtin-black",
            "小黑",
            "#2f2f3a",
            "#54545f",
            "#ffd166",
            "none",
        ),
        (
            "builtin-orange",
            "橘座",
            "#e89b5c",
            "#ffd9a8",
            "#58c1a8",
            "tabby",
        ),
        (
            "builtin-tuxedo",
            "奶牛",
            "#25252c",
            "#f5f5f7",
            "#8fd3ff",
            "tuxedo",
        ),
    ];
    for (id, name, body, belly, eye, pattern) in presets {
        let mut cat = Cat {
            id: id.into(),
            name: name.into(),
            builtin: true,
            palette: Palette {
                body: body.into(),
                belly: belly.into(),
                eye: eye.into(),
                ..Palette::default()
            },
            pattern: Pattern {
                kind: pattern.into(),
                color: "#ffffff".into(),
                spots: Vec::new(),
            },
            ..Cat::default()
        };
        cat.normalize();
        cats.push(cat);
    }
    cats
}

fn load() -> Store {
    let dir = ensure_dir();
    let cats_path = dir.join("cats.json");
    let settings_path = dir.join("settings.json");
    let mut cats: Vec<Cat> = read_json(&cats_path)
        .map(|f: CatsFile| f.cats)
        .unwrap_or_else(builtin_cats);
    if cats.is_empty() {
        cats = builtin_cats();
    }
    for cat in &mut cats {
        cat.normalize();
    }
    let active = read_json::<CatsFile>(&cats_path)
        .map(|f| f.active)
        .filter(|id| cats.iter().any(|c| c.id == *id))
        .unwrap_or_else(|| cats[0].id.clone());
    let mut settings: Settings = read_json(&settings_path).unwrap_or_default();
    settings.normalize();
    Store {
        cats,
        active,
        settings,
        actions: Vec::new(),
        action_seq: 0,
    }
}

pub fn store() -> &'static Mutex<Store> {
    STORE.get_or_init(|| Mutex::new(load()))
}

fn save_cats(s: &Store) -> Result<(), String> {
    write_json(
        &ensure_dir().join("cats.json"),
        &CatsFile {
            cats: s.cats.clone(),
            active: s.active.clone(),
        },
    )
}

fn save_settings(s: &Store) -> Result<(), String> {
    write_json(&ensure_dir().join("settings.json"), &s.settings)
}

pub fn snapshot() -> Value {
    let s = store().lock().unwrap_or_else(|e| e.into_inner());
    json!({
        "cats": s.cats.iter().map(Cat::to_json).collect::<Vec<_>>(),
        "active": s.active,
        "settings": s.settings,
    })
}

pub fn active_cat() -> Value {
    let guard = store().lock().unwrap_or_else(|e| e.into_inner());
    match guard.cats.iter().find(|c| c.id == guard.active) {
        Some(cat) => cat.to_json(),
        None => json!(null),
    }
}

pub fn upsert_cat(value: Value, activate: bool) -> Result<Value, String> {
    let mut cat: Cat = serde_json::from_value(value).map_err(|e| format!("invalid cat: {e}"))?;
    cat.normalize();
    if cat.id.is_empty() {
        return Err("cat.id is required".into());
    }
    let mut guard = store().lock().map_err(|e| e.to_string())?;
    if let Some(existing) = guard.cats.iter_mut().find(|c| c.id == cat.id) {
        *existing = cat.clone();
    } else {
        guard.cats.push(cat.clone());
    }
    if activate {
        guard.active = cat.id.clone();
    }
    save_cats(&guard)?;
    Ok(cat.to_json())
}

pub fn patch_cat(id: &str, patch: Value) -> Result<Value, String> {
    let patch = patch
        .as_object()
        .ok_or_else(|| "patch must be an object".to_string())?;
    let mut guard = store().lock().map_err(|e| e.to_string())?;
    let index = guard
        .cats
        .iter()
        .position(|c| c.id == id.trim().to_lowercase())
        .ok_or_else(|| format!("cat not found: {id}"))?;
    let merged = {
        let mut value = guard.cats[index].to_json();
        let map = value.as_object_mut().unwrap();
        for (key, val) in patch {
            map.insert(key.clone(), val.clone());
        }
        value
    };
    let mut cat: Cat = serde_json::from_value(merged).map_err(|e| e.to_string())?;
    cat.id = guard.cats[index].id.clone();
    cat.normalize();
    guard.cats[index] = cat.clone();
    save_cats(&guard)?;
    Ok(cat.to_json())
}

pub fn delete_cat(id: &str) -> Result<bool, String> {
    let id = id.trim().to_lowercase();
    let mut guard = store().lock().map_err(|e| e.to_string())?;
    let index = guard
        .cats
        .iter()
        .position(|c| c.id == id)
        .ok_or_else(|| format!("cat not found: {id}"))?;
    if guard.cats[index].builtin {
        // 内置皮肤只允许重置，不允许删除。
        guard.cats[index] = builtin_cats()
            .into_iter()
            .find(|c| c.id == id)
            .ok_or_else(|| "builtin cat missing".to_string())?;
    } else {
        guard.cats.remove(index);
    }
    if guard.active == id && !guard.cats.iter().any(|c| c.id == id) {
        guard.active = guard.cats[0].id.clone();
    }
    save_cats(&guard)?;
    Ok(true)
}

pub fn switch_cat(id: &str) -> Result<Value, String> {
    let id = id.trim().to_lowercase();
    let mut guard = store().lock().map_err(|e| e.to_string())?;
    if !guard.cats.iter().any(|c| c.id == id) {
        return Err(format!("cat not found: {id}"));
    }
    guard.active = id.clone();
    save_cats(&guard)?;
    push_action_locked(&mut guard, "switch");
    Ok(json!({ "active": id }))
}

pub fn settings() -> Value {
    let guard = store().lock().unwrap_or_else(|e| e.into_inner());
    serde_json::to_value(&guard.settings).unwrap_or_else(|_| json!({}))
}

pub fn update_settings(patch: Value) -> Result<Value, String> {
    let patch = patch
        .as_object()
        .ok_or_else(|| "settings patch must be an object".to_string())?;
    let allowed = [
        "scale",
        "opacity",
        "alwaysOnTop",
        "clickThrough",
        "sound",
        "captureInput",
        "showKeyBubble",
        "idleSleepSecs",
        "statusEnabled",
        "statusPort",
        "showStatusBubble",
        "locale",
    ];
    let mut guard = store().lock().map_err(|e| e.to_string())?;
    let mut value = serde_json::to_value(&guard.settings).unwrap_or_default();
    let map = value.as_object_mut().unwrap();
    for (key, val) in patch {
        if allowed.contains(&key.as_str()) {
            map.insert(key.clone(), val.clone());
        }
    }
    guard.settings = serde_json::from_value(value).map_err(|e| e.to_string())?;
    guard.settings.normalize();
    save_settings(&guard)?;
    Ok(serde_json::to_value(&guard.settings).unwrap_or_default())
}

pub fn push_action(action: &str) {
    let mut guard = store().lock().unwrap_or_else(|e| e.into_inner());
    push_action_locked(&mut guard, action);
}

fn push_action_locked(guard: &mut Store, action: &str) {
    guard.action_seq += 1;
    guard.actions.push(Action {
        seq: guard.action_seq,
        action: action.to_string(),
        ts: now_ms(),
    });
    if guard.actions.len() > 64 {
        guard.actions.remove(0);
    }
}

pub fn poll_actions(after: u64) -> Value {
    let guard = store().lock().unwrap_or_else(|e| e.into_inner());
    let items: Vec<&Action> = guard
        .actions
        .iter()
        .filter(|a| a.seq > after)
        .collect();
    let seq = guard.action_seq;
    json!({ "seq": seq, "actions": items })
}

pub fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or_default()
}

pub fn schema() -> Value {
    json!({
      "cat": {
        "id": "string, 唯一 id（小写字母/数字/短横线），自定义猫必填",
        "name": "string, 显示名",
        "builtin": "bool, 内置皮肤只读；delete 会重置而不是删除",
        "palette": {
          "body": "身体主色 #rrggbb", "belly": "肚皮/脸部浅色", "ear_inner": "耳内色",
          "eye": "眼睛色", "nose": "鼻头色", "paw": "爪色", "stripe": "虎斑/描边色"
        },
        "pattern": {
          "kind": "none | tuxedo | tabby | spots",
          "color": "花纹颜色 #rrggbb",
          "spots": "最多 16 处斑点：{x,y,r}，x/y 为头部包围盒归一化坐标 0..1（左上 0,0），r 为归一化半径 0..0.25"
        },
        "face": { "shape": "round | wedge", "eye": "round | almond | sleepy", "ear": "pointed | folded" },
        "accessory": "none | collar | headphone | fish",
        "scale": "number 0.5..1.8"
      },
      "note": "upsert_cat 传完整 cat 并可选 activate；patch_cat 只传要改的字段。改动立即落盘并热更新宠物窗口。"
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn builtin_cats_are_valid() {
        let cats = builtin_cats();
        assert_eq!(cats.len(), 3);
        assert!(cats.iter().all(|c| !c.id.is_empty() && c.scale == 1.0));
    }

    #[test]
    fn settings_json_uses_camel_case_and_accepts_legacy_keys() {
        let settings = Settings::default();
        let value = serde_json::to_value(&settings).unwrap();
        assert!(value.get("alwaysOnTop").is_some());
        assert!(value.get("statusPort").is_some());
        assert!(value.get("showStatusBubble").is_some());

        let modern: Settings = serde_json::from_value(json!({
            "alwaysOnTop": false, "statusPort": 28000, "captureInput": false
        })).unwrap();
        assert!(!modern.always_on_top);
        assert_eq!(modern.status_port, 28000);
        assert!(!modern.capture_input);

        let legacy: Settings = serde_json::from_value(json!({
            "always_on_top": false, "status_port": 28001, "capture_input": false
        })).unwrap();
        assert!(!legacy.always_on_top);
        assert_eq!(legacy.status_port, 28001);
        assert!(!legacy.capture_input);
    }

    #[test]
    fn patch_object_normalizes_values() {
        let mut cat = builtin_cats()[0].clone();
        cat.pattern.kind = "invalid".into();
        cat.normalize();
        assert_eq!(cat.pattern.kind, "none");
    }
}
