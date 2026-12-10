//! 猫咪皮肤、设置与交互动作的本地存储。
//!
//! 数据目录优先级：
//!   1. 宿主通过 otools_plugin_bind_space_v1 绑定的数据空间目录（新宿主 1.0.3+，
//!      <space>/plugins/<id>/local/），切换数据空间时数据能跟随；
//!   2. 未绑定时回退 dirs::data_dir()/otools-kurocat/（老宿主 / 独立调试）。
//! 首次绑定时会把旧目录的 cats.json / settings.json / endpoint.json 迁移进来，
//! 只补不覆盖，保证升级后猫咪、设置和状态服务 token 都不丢。
//! 文件是唯一事实来源：MCP 改动后立即落盘，宠物窗口下次轮询即可看到。

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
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
    // 上游可感知能力：键盘配列/朝向、装扮、投喂、隐私与音效。
    #[serde(alias = "keyboard_layout")]
    pub keyboard_layout: String,
    #[serde(alias = "keyboard_orientation")]
    pub keyboard_orientation: String,
    #[serde(alias = "tail_mode")]
    pub tail_mode: String,
    #[serde(alias = "eye_gaze")]
    pub eye_gaze: String,
    /// macOS 窗口显示策略：all 任何屏幕都显示 / desktop 只在桌面显示 / peek 全屏时自动贴边。
    #[serde(alias = "macos_display_mode")]
    pub macos_display_mode: String,
    #[serde(alias = "collar_color")]
    pub collar_color: String,
    pub headphone: String,
    #[serde(alias = "name_tag")]
    pub name_tag: bool,
    #[serde(alias = "name_tag_text")]
    pub name_tag_text: String,
    #[serde(alias = "name_tag_material")]
    pub name_tag_material: String,
    #[serde(alias = "privacy_guard")]
    pub privacy_guard: bool,
    #[serde(alias = "typing_sound")]
    pub typing_sound: bool,
    /// 贴边状态。放 native 而不是 localStorage：插件页是自定义 scheme，
    /// localStorage 不保证可用且失败是静默的，panel 和宠物窗会各读各的。
    #[serde(alias = "peek_mode")]
    pub peek_mode: bool,
    /// 每只猫独立的贴边覆盖：key = catId，value = 是否贴边。
    /// 没有覆盖的猫沿用全局 peek_mode；面板改全局开关时清空覆盖，恢复「全部一起」。
    #[serde(alias = "peek_by_cat")]
    pub peek_by_cat: std::collections::HashMap<String, bool>,
    /// 多猫上屏时同一次按键最多几只猫发声（默认 1，避免 N 只猫同时响）。
    #[serde(alias = "key_sound_plays")]
    pub key_sound_plays: u32,
    #[serde(alias = "idle_purr")]
    pub idle_purr: bool,
    pub volume: f64,
    pub muted: bool,
    #[serde(alias = "fps_cap")]
    pub fps_cap: u32,
    /// 调试提示开关：打开后贴边等操作的气泡/footer 会附带屏幕尺寸、落位坐标等
    /// 排障信息；默认关闭，普通用户只看到简洁提示。
    #[serde(alias = "debug_hints")]
    pub debug_hints: bool,
    #[serde(alias = "switch_animation")]
    pub switch_animation: bool,
    /// 兼容旧配置：桌宠已全面 3D 化，字段只保留不参与渲染选择。
    #[serde(alias = "render_engine")]
    pub render_engine: String,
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
            keyboard_layout: "65".into(),
            keyboard_orientation: "viewer".into(),
            tail_mode: "smart".into(),
            eye_gaze: "window".into(),
            macos_display_mode: "all".into(),
            collar_color: "red".into(),
            headphone: "auto".into(),
            name_tag: true,
            name_tag_text: String::new(),
            name_tag_material: "silver".into(),
            privacy_guard: true,
            typing_sound: false,
            peek_mode: false,
            peek_by_cat: std::collections::HashMap::new(),
            key_sound_plays: 1,
            idle_purr: false,
            volume: 1.0,
            muted: false,
            fps_cap: 0,
            debug_hints: false,
            switch_animation: true,
            render_engine: "3d".into(),
        }
    }
}

impl Settings {
    /// 逐猫覆盖优先，没设过才跟随全局（纯函数，便于单测）。
    pub fn peek_for(&self, cat_id: &str) -> bool {
        self.peek_by_cat
            .get(cat_id)
            .copied()
            .unwrap_or(self.peek_mode)
    }

    fn normalize(&mut self) {
        self.scale = self.scale.clamp(0.5, 1.8);
        self.opacity = self.opacity.clamp(0.2, 1.0);
        if !(1024..=65535).contains(&self.status_port) {
            self.status_port = 27422;
        }
        self.idle_sleep_secs = self.idle_sleep_secs.clamp(15, 3600);
        self.volume = self.volume.clamp(0.0, 1.0);
        if self.name_tag_text.chars().count() > 8 {
            self.name_tag_text = self.name_tag_text.chars().take(8).collect();
        }
        let one_of = |value: &mut String, allowed: &[&str], fallback: &str| {
            if !allowed.contains(&value.as_str()) {
                *value = fallback.into();
            }
        };
        one_of(
            &mut self.keyboard_layout,
            &["65", "98", "108", "macbook"],
            "65",
        );
        one_of(&mut self.keyboard_orientation, &["viewer", "cat"], "viewer");
        one_of(
            &mut self.tail_mode,
            &["smart", "custom", "edge", "off"],
            "smart",
        );
        one_of(&mut self.eye_gaze, &["screen", "window"], "window");
        self.key_sound_plays = self.key_sound_plays.clamp(1, 8);
        one_of(
            &mut self.macos_display_mode,
            &["all", "desktop", "peek"],
            "all",
        );
        one_of(
            &mut self.collar_color,
            &["none", "red", "blue", "pink", "green"],
            "red",
        );
        one_of(&mut self.headphone, &["off", "auto", "on"], "auto");
        one_of(
            &mut self.name_tag_material,
            &[
                "silver", "gold", "rose", "cobalt", "obsidian", "cream", "crimson",
            ],
            "silver",
        );
        if self.fps_cap != 0 && self.fps_cap != 30 && self.fps_cap != 60 {
            self.fps_cap = 0;
        }
        // 旧配置里的 "2d" 强制归一到 "3d"，不再提供 2D 桌宠。
        self.render_engine = "3d".into();
    }
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct Action {
    pub seq: u64,
    pub action: String,
    pub ts: u64,
    /// 目标猫 id。空表示全局动作（切场景、切猫），所有宠物窗口都要处理；
    /// 非空时只有该猫的窗口处理，避免「喂一只猫条，所有猫都在吃」。
    pub target: Option<String>,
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

/// 宿主绑定的数据空间目录（<space>/plugins/<id>/local/）。
/// 由 otools_plugin_bind_space_v1 在任何 store 访问之前写入。
static BOUND_DATA_DIR: OnceLock<PathBuf> = OnceLock::new();

/// 老版本（未接入数据空间）的数据目录，仅作为迁移来源。
fn legacy_data_dir() -> PathBuf {
    dirs::data_dir()
        .unwrap_or_else(|| PathBuf::from("."))
        .join("otools-kurocat")
}

/// 把宿主传来的 files 根目录绑定为插件数据目录。
/// 只在 dylib 刚加载、store 尚未初始化时调用；重复绑定以首次为准。
/// 返回 false 表示拒绝（路径非法），宿主会据此报 spaceStorageUnavailable。
pub fn bind_space(files_root: &Path) -> bool {
    if !files_root.is_absolute() {
        return false;
    }
    // 与 ot-plugin-state 的约定一致：数据放 files 根的 local/ 子目录。
    let target = files_root.join("local");
    if BOUND_DATA_DIR.set(target.clone()).is_err() {
        // 重复绑定：路径一致视为成功，不一致才拒绝（宿主每个实例只绑一次）。
        return BOUND_DATA_DIR.get().map(|p| p == &target).unwrap_or(false);
    }
    let _ = fs::create_dir_all(&target);
    migrate_legacy_files(&target);
    true
}

/// 首次接入数据空间时，把旧目录的数据文件复制进新目录（只补不覆盖）。
/// 目标已存在的新数据永远优先；旧文件保留，方便回滚到旧版本插件。
fn migrate_legacy_files(target: &Path) {
    let legacy = legacy_data_dir();
    for name in ["cats.json", "settings.json", "endpoint.json"] {
        let src = legacy.join(name);
        let dst = target.join(name);
        if dst.exists() || !src.is_file() {
            continue;
        }
        let _ = fs::copy(&src, &dst);
    }
}

pub fn data_dir() -> PathBuf {
    BOUND_DATA_DIR
        .get()
        .cloned()
        .unwrap_or_else(legacy_data_dir)
}

fn ensure_dir() -> PathBuf {
    let dir = data_dir();
    let _ = fs::create_dir_all(&dir);
    dir
}

/// 读取并反序列化 JSON 配置文件。
///
/// 防御：文件被写坏（截断、半写入、类型不兼容）时必须**绝不能 panic**——
/// store::load() 跑在 OnceLock 初始化里，panic 会沿着 otools_plugin_invoke
/// 跨 DLL 边界，历史上曾把整个宿主带崩（SIGABRT）。这里所有解析都走 Result→Option，
/// 失败时把损坏文件备份成 .corrupt-<毫秒>.bak 再返回 None，让调用方回退默认值，
/// 同时保留现场便于追溯，不静默吞掉用户的配置。
fn read_json<T: serde::de::DeserializeOwned>(path: &Path) -> Option<T> {
    let raw = fs::read(path).ok()?;
    match serde_json::from_slice::<T>(&raw) {
        Ok(value) => Some(value),
        Err(_) => {
            backup_corrupt_file(path, &raw);
            None
        }
    }
}

/// 把无法解析的配置文件另存为 .corrupt-<timestamp>.bak，保留原始字节。
/// best-effort：备份失败也不影响回退流程；同名 timestamp 冲突时覆盖。
fn backup_corrupt_file(path: &Path, raw: &[u8]) {
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let name = path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("config.json");
    let backup = path.with_file_name(format!("{name}.corrupt-{stamp}.bak"));
    if let Err(e) = fs::write(&backup, raw) {
        eprintln!(
            "[kurocat][store] 备份损坏配置失败 {} : {}",
            backup.display(),
            e
        );
    } else {
        eprintln!(
            "[kurocat][store] 配置解析失败，已备份 {} -> {}，回退默认值",
            path.display(),
            backup.display()
        );
    }
}

fn write_json<T: Serialize>(path: &Path, value: &T) -> Result<(), String> {
    let tmp = path.with_extension("json.tmp");
    let text = serde_json::to_string_pretty(value).map_err(|e| e.to_string())?;
    fs::write(&tmp, text).map_err(|e| e.to_string())?;
    fs::rename(&tmp, path).map_err(|e| e.to_string())
}

struct Preset {
    id: &'static str,
    name: &'static str,
    body: &'static str,
    belly: &'static str,
    ear_inner: &'static str,
    eye: &'static str,
    nose: &'static str,
    paw: &'static str,
    stripe: &'static str,
    /// tuxedo / tabby / spots 使用的绘制色
    color: &'static str,
    pattern: &'static str,
    accessory: &'static str,
    /// spots 花纹的归一化坐标与半径（头部区域）
    spots: &'static [(f64, f64, f64)],
}

pub fn builtin_cats() -> Vec<Cat> {
    // 与上游 KuroCat 的 BUILTIN_WEB_CATS 对齐：6 款猫咪 + 大肥鱼。
    // 上游是 3D/2D 双引擎，我们只做 2D Canvas，所以用调色板 + 花纹近似还原。
    let presets: &[Preset] = &[
        Preset {
            id: "builtin-black",
            name: "小黑猫",
            body: "#2f2f3a",
            belly: "#54545f",
            ear_inner: "#e290b2",
            eye: "#ffd166",
            nose: "#f19ab0",
            paw: "#3b3b47",
            stripe: "#17171d",
            color: "#ffffff",
            pattern: "none",
            accessory: "none",
            spots: &[],
        },
        Preset {
            id: "builtin-ragdoll",
            name: "布偶猫",
            body: "#fbf9f3",
            belly: "#e8e2d6",
            ear_inner: "#dec4be",
            eye: "#2c5594",
            nose: "#ee8e9e",
            paw: "#fcfaf4",
            stripe: "#9e8e7f",
            color: "#9e8e7f",
            pattern: "spots",
            accessory: "none",
            spots: &[(0.18, 0.34, 0.16), (0.82, 0.34, 0.16), (0.50, 0.16, 0.10)],
        },
        Preset {
            id: "builtin-orange",
            name: "大橘猫",
            body: "#e89b5c",
            belly: "#ffd9a8",
            ear_inner: "#f3b9b5",
            eye: "#58c1a8",
            nose: "#ee8d98",
            paw: "#fdf6e8",
            stripe: "#b85d19",
            color: "#b85d19",
            pattern: "tabby",
            accessory: "none",
            spots: &[],
        },
        Preset {
            id: "builtin-calico",
            name: "三花猫",
            body: "#fcfaf5",
            belly: "#f1ece2",
            ear_inner: "#f2bfc4",
            eye: "#5a8f3d",
            nose: "#ef95a2",
            paw: "#fcfaf5",
            stripe: "#ea9446",
            color: "#3c3634",
            pattern: "spots",
            accessory: "none",
            spots: &[(0.20, 0.24, 0.15), (0.78, 0.62, 0.13), (0.45, 0.82, 0.10)],
        },
        Preset {
            id: "builtin-tuxedo",
            name: "奶牛猫",
            body: "#25252c",
            belly: "#f5f5f7",
            ear_inner: "#dfb6bc",
            eye: "#8fd3ff",
            nose: "#ee9aa6",
            paw: "#f5f5f7",
            stripe: "#f5f5f7",
            color: "#f5f5f7",
            pattern: "tuxedo",
            accessory: "none",
            spots: &[],
        },
        Preset {
            id: "builtin-siamese",
            name: "暹罗猫",
            body: "#f3eadb",
            belly: "#e2d4be",
            ear_inner: "#bfa494",
            eye: "#245ab8",
            nose: "#3c2b22",
            paw: "#3c2c22",
            stripe: "#4a382c",
            color: "#4a382c",
            pattern: "spots",
            accessory: "none",
            spots: &[(0.22, 0.40, 0.15), (0.78, 0.40, 0.15), (0.50, 0.72, 0.11)],
        },
        Preset {
            id: "builtin-dafeiyu",
            name: "大肥鱼",
            body: "#2957a4",
            belly: "#1d3269",
            ear_inner: "#5cc8ff",
            eye: "#5cc8ff",
            nose: "#ff6e94",
            paw: "#fde7df",
            stripe: "#1d3269",
            color: "#ffffff",
            pattern: "none",
            accessory: "fish",
            spots: &[],
        },
    ];
    let mut cats = Vec::new();
    for preset in presets {
        let spots = preset
            .spots
            .iter()
            .map(|(x, y, r)| Spot {
                x: *x,
                y: *y,
                r: *r,
            })
            .collect();
        let mut cat = Cat {
            id: preset.id.into(),
            name: preset.name.into(),
            builtin: true,
            palette: Palette {
                body: preset.body.into(),
                belly: preset.belly.into(),
                ear_inner: preset.ear_inner.into(),
                eye: preset.eye.into(),
                nose: preset.nose.into(),
                paw: preset.paw.into(),
                stripe: preset.stripe.into(),
            },
            pattern: Pattern {
                kind: preset.pattern.into(),
                color: preset.color.into(),
                spots,
            },
            accessory: preset.accessory.into(),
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
    // 老版本只带了 3 只内置猫。升级后补齐缺失的内置角色（含大肥鱼），
    // 只补不覆盖：用户改过的内置皮肤和自定义猫都保持原样。
    for preset in builtin_cats() {
        if !cats.iter().any(|cat| cat.id == preset.id) {
            cats.push(preset);
        }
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
    crate::hook::set_privacy_guard(settings.privacy_guard);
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

/// 多猫时同一次按键最多几只猫发声（1..=8）。
pub fn key_sound_plays() -> usize {
    store()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .settings
        .key_sound_plays
        .clamp(1, 8) as usize
}

/// 当前猫 id 列表（状态气泡按它随机挑一只显示）。
pub fn cat_ids() -> Vec<String> {
    store()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .cats
        .iter()
        .map(|cat| cat.id.clone())
        .collect()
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
    push_action_locked(&mut guard, "switch", None);
    Ok(json!({ "active": id }))
}

pub fn settings() -> Value {
    let guard = store().lock().unwrap_or_else(|e| e.into_inner());
    serde_json::to_value(&guard.settings).unwrap_or_else(|_| json!({}))
}

/// 某只猫当前是否贴边：逐猫覆盖优先，没设过就跟随全局。
pub fn peek_for(cat_id: &str) -> bool {
    let guard = store().lock().unwrap_or_else(|e| e.into_inner());
    guard.settings.peek_for(cat_id)
}

/// 只切一只猫的贴边状态，原子写回 settings.json（多窗口并发不会互相覆盖）。
pub fn set_peek_cat(cat_id: &str, on: bool) -> Result<Value, String> {
    if cat_id.is_empty() {
        return Err("catId is required".to_string());
    }
    let mut guard = store().lock().map_err(|e| e.to_string())?;
    guard.settings.peek_by_cat.insert(cat_id.to_string(), on);
    save_settings(&guard)?;
    Ok(serde_json::to_value(&guard.settings).unwrap_or_default())
}

/// 只有「单独改全局开关」才清空逐猫覆盖；patch 里显式带了 peekByCat 就尊重它。
fn should_clear_peek_overrides(patch: &serde_json::Map<String, Value>) -> bool {
    patch.contains_key("peekMode") && !patch.contains_key("peekByCat")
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
        "keyboardLayout",
        "keyboardOrientation",
        "tailMode",
        "eyeGaze",
        "macosDisplayMode",
        "collarColor",
        "headphone",
        "nameTag",
        "nameTagText",
        "nameTagMaterial",
        "privacyGuard",
        "typingSound",
        "keySoundPlays",
        "peekMode",
        "peekByCat",
        "idlePurr",
        "volume",
        "muted",
        "fpsCap",
        "debugHints",
        "switchAnimation",
        "renderEngine",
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
    // 面板的全局贴边开关语义是「全部贴边 / 全部退出」，改全局就作废逐猫覆盖，
    // 否则用户点了「全部退出」后，之前单独贴边的猫会赖着不动。
    // 但若同一 patch 显式给了 peekByCat（例如程序化恢复一份完整状态），应尊重它，
    // 否则刚写进去的覆盖会被这里清掉。
    if should_clear_peek_overrides(&patch) {
        guard.settings.peek_by_cat.clear();
    }
    guard.settings.normalize();
    save_settings(&guard)?;
    // 设置是唯一真源：改完立即同步到输入钩子，前端/MCP 不用记得再调 hook_pause。
    crate::hook::set_paused(!guard.settings.capture_input);
    crate::hook::set_privacy_guard(guard.settings.privacy_guard);
    Ok(serde_json::to_value(&guard.settings).unwrap_or_default())
}

pub fn push_action(action: &str) {
    push_action_for(action, None);
}

/// 推一条动作；`target` 给猫 id 表示只让那只猫处理（空 = 全局广播）。
pub fn push_action_for(action: &str, target: Option<&str>) {
    let mut guard = store().lock().unwrap_or_else(|e| e.into_inner());
    push_action_locked(&mut guard, action, target);
}

fn push_action_locked(guard: &mut Store, action: &str, target: Option<&str>) {
    guard.action_seq += 1;
    guard.actions.push(Action {
        seq: guard.action_seq,
        action: action.to_string(),
        ts: now_ms(),
        target: target
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(str::to_string),
    });
    if guard.actions.len() > 64 {
        guard.actions.remove(0);
    }
}

/// 当前动作序号。新开的宠物窗口用它当起点，避免把历史动作重放一遍
/// （否则「召唤全部」时每只猫都会把之前那条 feed 再演一次，全部张着嘴要猫条）。
pub fn action_seq() -> u64 {
    store().lock().unwrap_or_else(|e| e.into_inner()).action_seq
}

pub fn poll_actions(after: u64) -> Value {
    let guard = store().lock().unwrap_or_else(|e| e.into_inner());
    let items: Vec<&Action> = guard.actions.iter().filter(|a| a.seq > after).collect();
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
      "settings": {
        "keyboardLayout": "65 | 98 | 108 | macbook",
        "keyboardOrientation": "viewer | cat",
        "tailMode": "smart | custom | edge | off",
        "eyeGaze": "screen | window",
        "collarColor": "none | red | blue | pink | green",
        "headphone": "off | auto | on",
        "nameTag / nameTagText / nameTagMaterial": "小鱼猫牌开关、名字（最多 8 字）、质感",
        "privacyGuard": "输密码时自动捂眼并隐藏按键",
        "typingSound / idlePurr / volume / muted": "打字音效、待机踩奶、音量 0..1、静音",
        "fpsCap": "0 自动 | 30 | 60",
        "renderEngine": "已废弃，6 款猫用上游 3D 引擎；大肥鱼用上游完整 2D 引擎（独立窗口）"
      },
      "note": "upsert_cat 传完整 cat 并可选 activate；patch_cat 只传要改的字段。改动立即落盘并热更新宠物窗口。"
    })
}

/// 一次系统右键会被宿主热区通知给所有重叠的猫窗口；所有窗口共享同一个原生实例，
/// 用这个全局时间戳只有最先处理的那个窗口能弹菜单，避免一次右键弹出两个菜单。
static RIGHT_CLICK_CLAIM_AT: AtomicU64 = AtomicU64::new(0);

pub fn claim_right_click(ts: u64) -> bool {
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|value| value.as_millis() as u64)
        .unwrap_or_default();
    let candidate = if ts == 0 { now } else { ts };
    // 宿主逐窗口 emit 时 ts 可能差 1~2ms，按 250ms 归为同一次右键。
    const SAME_CLICK_MS: u64 = 250;
    let mut last = RIGHT_CLICK_CLAIM_AT.load(Ordering::Relaxed);
    loop {
        if candidate.saturating_sub(last) < SAME_CLICK_MS {
            return false;
        }
        match RIGHT_CLICK_CLAIM_AT.compare_exchange_weak(
            last,
            candidate,
            Ordering::SeqCst,
            Ordering::Relaxed,
        ) {
            Ok(_) => return true,
            Err(actual) => last = actual,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn builtin_cats_are_valid() {
        let cats = builtin_cats();
        assert_eq!(cats.len(), 7);
        assert!(cats.iter().all(|c| !c.id.is_empty() && c.scale == 1.0));
        assert!(cats
            .iter()
            .any(|c| c.id == "builtin-dafeiyu" && c.accessory == "fish"));
    }

    #[test]
    fn per_cat_peek_override_wins_then_follows_global() {
        let mut settings = Settings::default();
        assert!(!settings.peek_for("builtin-black"));

        settings.peek_mode = true;
        assert!(settings.peek_for("builtin-black"));
        assert!(settings.peek_for("builtin-orange"));

        settings.peek_by_cat.insert("builtin-orange".into(), false);
        assert!(settings.peek_for("builtin-black"));
        assert!(!settings.peek_for("builtin-orange"));

        // 面板改全局时 native 会清空覆盖，所有猫重新跟随全局。
        settings.peek_by_cat.clear();
        settings.peek_mode = false;
        assert!(!settings.peek_for("builtin-black"));
        assert!(!settings.peek_for("builtin-orange"));
    }

    #[test]
    fn global_peek_patch_clears_overrides_only_without_explicit_map() {
        use serde_json::json;
        let only_global = json!({ "peekMode": false })
            .as_object()
            .cloned()
            .unwrap();
        assert!(super::should_clear_peek_overrides(&only_global));

        let with_map = json!({ "peekMode": false, "peekByCat": { "builtin-black": true } })
            .as_object()
            .cloned()
            .unwrap();
        assert!(!super::should_clear_peek_overrides(&with_map));

        let only_map = json!({ "peekByCat": { "builtin-black": true } })
            .as_object()
            .cloned()
            .unwrap();
        assert!(!super::should_clear_peek_overrides(&only_map));
    }

    #[test]
    fn settings_normalize_handles_multibyte_name_tag() {
        let mut settings = Settings::default();
        settings.keyboard_layout = "999".into();
        settings.volume = 9.0;
        settings.name_tag_text = "一二三四五六七八九十".into();
        settings.normalize();
        assert_eq!(settings.keyboard_layout, "65");
        assert_eq!(settings.volume, 1.0);
        assert_eq!(settings.name_tag_text, "一二三四五六七八");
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
        }))
        .unwrap();
        assert!(!modern.always_on_top);
        assert_eq!(modern.status_port, 28000);
        assert!(!modern.capture_input);

        let legacy: Settings = serde_json::from_value(json!({
            "always_on_top": false, "status_port": 28001, "capture_input": false
        }))
        .unwrap();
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

    #[test]
    fn actions_carry_target_and_tail_seq() {
        // 新窗口用 action_seq() 当轮询起点：拿到的必须是「队尾之后」，不能重放历史。
        let tail = action_seq();
        push_action_for("feed:churu", Some("cat-a"));
        push_action("scene:keyboard");
        assert_eq!(action_seq(), tail + 2);

        let polled = poll_actions(tail);
        let actions = polled["actions"].as_array().unwrap();
        assert_eq!(actions.len(), 2);
        assert_eq!(actions[0]["target"], "cat-a");
        assert_eq!(actions[0]["action"], "feed:churu");
        // 全局动作没有 target
        assert!(actions[1]["target"].is_null());

        // 空白 target 归一化成 None，避免前端拿到空串后误判
        push_action_for("mood:happy", Some("   "));
        let last = poll_actions(action_seq() - 1);
        assert!(last["actions"][0]["target"].is_null());

        // 从队尾开始轮询应当拿不到任何历史动作
        assert_eq!(
            poll_actions(action_seq())["actions"]
                .as_array()
                .unwrap()
                .len(),
            0
        );
    }

    #[test]
    fn corrupted_config_returns_none_and_is_backed_up() {
        // 损坏的 JSON 必须走 None 回退，绝不 panic（旧版本曾因此带崩宿主）。
        let dir = std::env::temp_dir().join(format!(
            "kurocat-corrupt-test-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join("settings.json");
        fs::write(&path, b"{ this is not valid json ").unwrap();

        let parsed: Option<Settings> = read_json(&path);
        assert!(parsed.is_none(), "损坏配置应回退 None");

        let backups: Vec<_> = fs::read_dir(&dir)
            .unwrap()
            .filter_map(|e| e.ok())
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .filter(|n| n.contains("corrupt-") && n.ends_with(".bak"))
            .collect();
        assert_eq!(backups.len(), 1, "应留下一份损坏备份");
        assert_eq!(
            fs::read(dir.join(&backups[0])).unwrap(),
            b"{ this is not valid json "
        );

        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn type_mismatch_in_map_falls_back_without_panic() {
        // peekByCat 值类型不对（字符串而非 bool）时整体解析失败，
        // 但必须安全回退到 Settings::default()，不能 panic。
        let broken = br#"{"peekByCat":{"builtin-black":"yes"}}"#;
        let result: Result<Settings, _> = serde_json::from_slice(broken);
        // 无论 serde 是报错还是用 default 容忍，都不能 panic；这里只断言不 panic。
        let _ = result.unwrap_or_default();
    }
}
