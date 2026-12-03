# KuroCat OTools 插件规格与移植取舍

## 1. 目标与边界

上游 KuroCat 5.1.8 是 Rust + Tauri 的独立桌面应用（约 46k 行 Rust + 40k 行 TS），
包含 3D 手办渲染、全配列键盘、密码框防偷窥、Raw Input 游戏适配、OBS 透明源、
刷机级系统钩子、9 语言与多平台安装包。本插件是**功能切片**，不是逐行移植：

| 能力 | 本插件 | 说明 |
| --- | --- | --- |
| 2D 桌宠 / 打字动画 / 摸头呼噜 | ⊘ | 已移除我们自绘的 2D Canvas 桌宠窗；6 款猫统一上游 3D。大肥鱼例外走上游完整 2D 引擎（上游原本如此） |
| 3D 手办模式 | ✅ | 直接打包上游 `catEngine3d.ts` + Three.js 0.187 真实引擎；裁剪钓鱼/换班/音效外围。大肥鱼例外：上游 `wants3DNow()` 排除它，走上游完整 2D 引擎 `catEngine.ts`（DaFeiYuRenderer：原版精灵 + 鲸鱼尾巴 + 鼠标键盘 + 按键气泡），音效 stub |
| 键盘配列 / 手柄 / 触控板 | ⚠️ | 画 65%/98/108/MacBook 键帽、朝向切换、左右手分色高亮；不做 3D 全配列模型，键帽不可点击 |
| 密码框捂眼 | ⚠️ | 钩子只拿键码；按前台窗口标题/类名关键字启发式触发捂眼并丢弃按键，不做 UI Automation 精确识别 |
| OBS 透明源 | ❌ | 宿主自定义窗口本身就是透明层，OBS 可直接窗口捕获 |
| 游戏防掉帧 / Raw Input | ❌ | 钩子回调只入队，开销可控但未做游戏检测 |
| AI 定制皮肤 | ✅ 改造 | 改为宿主 `window.otools.ai`，不复用上游的客户端配置 |
| Agent 进度（原 hooks） | ✅ 改造 | 统一到本机状态服务，YoYoCode 走其原生 webhook |
| 内置 MCP Server | ✅ 改造 | 改为宿主 MCP 网关的 native backend，不单独监听 27420 |
| 多语言 / OBS 页 / 托盘菜单 | ❌ | 面板为中文；窗口右键菜单替代托盘 |

## 2. 宿主契约对接

### 2.1 Panel + 自定义窗口

- `plugin.json`：`openMode: "panel"`（管理页嵌宿主 Panel），`customWindow` 给出默认尺寸/透明/置顶参数。
- Panel 通过 `invoke('open_custom_plugin_window', { windowId:'pet', url:'pet.html', options })` 创建额外窗口；
  `windowType: "overlay"` 在 macOS 用 NSPanel 悬浮层，Windows 退化为置顶 + 跨工作区。
- 宿主未注册 `tauri-plugin-window`，拖动/隐藏/关闭走插件 native 的 Win32 `FindWindowW` + `SetWindowPos`；
  鼠标穿透与置顶仍走宿主 `windowControl`。
- 窗口内 `window.otools` 与 Panel 同源共享存储，二者都通过 native dispatch 读写同一份 cats/settings。

#### 多猫独立窗口（数量不限）

宿主 `open_custom_plugin_window` 用不同 `windowId` 可同时创建多个实例，相同 `windowId` 只唤回；
`url` 支持 query。插件据此定下命名契约（`web/js/bridge.js`，Panel 与宠物窗口共用）：

| 项 | 取值 |
| --- | --- |
| `windowId` | `pet-<catId>` / `pet3d-<catId>`（不传 catId 时保留历史 `pet` / `pet3d`） |
| `title` | `KuroCat · 桌宠 · <catId>` / `KuroCat · 桌宠 3D · <catId>` |
| `url` | `pet.html?cat=<catId>` / `pet3d.html?cat=<catId>` |

- 标题前缀与 `native/src/window.rs::PET_TITLE_PREFIX` 一致，Win32 `EnumWindows` 才能归类。
- 宠物窗口用 `currentPet()` 读 query，按 `catId` 从 `kuro_state.cats.cats` 取自己的猫，
  不再依赖全局 `activeCat`；找不到（被删）时回落到全局 activeCat。
- 大肥鱼强制 `engine='2d'`，与上游 `wants3DNow()` 排除 `dafeiyu` 一致。
- `close_custom_plugin_windows` 宿主命令**不支持按 windowId 关闭**（会关掉全部），
  单只下屏改走 native `kuro_window_close` + 精确标题。
- `kuro_window_arrange` 用纯函数 `compute_placements()` 算网格：
  列从右往左、行从下往上，从右下角铺到屏幕边缘；超出容量的窗口夹到边距内。
  单元测试覆盖右下角起点、换行与越界夹取。
- Panel 的上屏名单存 `localStorage['kurocat.onscreen.v1']`，只记 `{id, engine}`；
  刷新时按 native 猫咪列表清掉已删除的残留项。

### 2.2 MCP（native backend）

`plugin.json`：

```json
"mcp": { "enabled": true, "backend": "native", "namespace": "kurocat", "expose": [...] }
```

插件导出 `__otools_mcp_tools__` 和 `__otools_mcp_call__`，工具表以 `native/src/mcp.rs` 为真源：

| 工具 | 只读 | 说明 |
| --- | --- | --- |
| `list_cats` | ✅ | 列出皮肤与当前角色 |
| `get_cat_schema` | ✅ | 调色板 / 16 斑点坐标 / 脸型耳型规范 |
| `get_settings` | ✅ | 外观与陪伴设置 |
| `set_agent_status` | | 注入一条进度气泡 |
| `trigger_action` | | happy / jump / angry / sleep / wake / purr / pat |
| `upsert_cat` | 危险 | 创建或整体覆盖皮肤，可立即激活 |
| `patch_cat` | | 局部修改（含内置皮肤） |
| `switch_cat` | | 切换角色 |
| `delete_cat` | 危险 | 删除自定义皮肤；内置皮肤重置 |
| `update_settings` | | 修改设置白名单字段 |

宿主侧两道闸门（插件授权 + 工具白名单）不受 manifest `expose` 影响；`expose` 只做初始勾选建议。
destructive 工具不会被预勾选，需用户在宿主设置里显式授权。

### 2.3 AI

面板直接用 `window.otools.ai.models()` 与 `window.otools.ai.consume()`：
模型选择/推理强度沿用插件偏好，插件不接触网关地址、密钥与 provider。
系统提示词由 `kuro_cat_schema` 动态生成，避免提示词和工具 schema 漂移。

## 3. AI 编程伴侣 ↔ YoYoCode

YoYoCode 自带**事件 webhook**：ACP 事件经过全局过滤后，
`chat_channel::webhook` 会把结构化 JSON fire-and-forget POST 到已登记 URL。
配置存在 `app_metadata` 表，key 为 `chat_event_webhooks`，
事件订阅器每 30 秒从数据库刷新配置——因此外部插件写这一行即可生效，无需重启 YoYoCode。

每个 webhook 有独立的 `events` 白名单（`WebhookConfig.events`）：省略 = 原始基础事件流，
显式列表 = 只投给它自己。新增的 5 个状态事件是 **webhook-only**：不参与全局事件开关、
永不推送到 Telegram / Lark / 微信等 IM 渠道，只能在单个 webhook 上勾选订阅。
这样桌宠想要高频状态流，不必打开全局事件列表，也就不会给其它消息渠道造成噪音。

> 命名说明：YoYoCode 是 `spacering-net/codeg` 的分支，产品名是 YoYoCode；
> 但它沿用了 `source: "codeg"` 等内部标识。当前桌面版的数据目录是
> `%APPDATA%\net.lingyun.yoyocode`（旧 `app.codeg` 只在找不到新目录时回退）。
> **新版数据库文件名已从 `codeg.db` 改为 `yoyocode.db`**（开发版 `yoyocode-dev.db`），
> YoYoCode 启动时会把旧名连同 WAL/SHM 一次性 rename 迁移；插件同时探测新旧文件名，
> 按「目录优先级 → 新库名 → 修改时间」选择，避免写进已经不用的旧库。
> 名称不一致是上游遗留，不是接错了另一个产品。

**一键配置做了什么**

1. 确保本机状态服务已启动（`127.0.0.1:27422`，随机 token）。
2. 按优先级探测数据目录：`CODEG_DATA_DIR`、`CODEG_HOME`、`%APPDATA%\net.lingyun.yoyocode`、
   `%APPDATA%\app.codeg`（旧版）、`%APPDATA%\codeg`；文件名依次探测
   `yoyocode.db`、`yoyocode-dev.db`、`codeg.db`、`codeg-dev.db`。
   顺序很重要：写进旧目录或旧库名都不会生效。
3. 读取并解析已有 `chat_event_webhooks`（**保留用户原有条目**），移除本插件旧 URL 后追加
   `{"url":"http://127.0.0.1:27422/status?token=…","enabled":true,"events":[…9 个事件…]}`，写回同一行。
   白名单含 4 个基础事件 + 5 个状态事件，**不含 `user_prompt_sent`**（会把用户提示词原文
   推给外部 webhook，属于需显式 opt-in 的隐私事件）。
4. 不改全局 `chat_event_filter`，其它 webhook / IM 渠道的订阅完全不受影响。
5. 撤销时只删本插件 URL。重复配置幂等。

**事件 → 气泡映射**

| YoYoCode event | 气泡 |
| --- | --- |
| `turn_complete` | ✅ 完工 |
| `error` | ❌ 出错 |
| `permission_request` | ⏳ 等确认 |
| `question_request` | ⏳ 等回答 |
| `user_prompt_sent` | 🧠 思考中 |
| `thinking`（webhook-only） | 🧠 正在思考 |
| `tool_call`（webhook-only） | 💻 调用工具 |
| `permission_resolved`（webhook-only） | 💻 授权已处理 |
| `session_started`（webhook-only） | 💻 会话已开始 |
| `turn_retrying`（webhook-only） | 🧠 自动重试 |
| 其它 / 缺省 | 💻 写代码 |

基础事件仍受 YoYoCode 全局 `chat_event_filter` 约束；5 个状态事件绕过该开关，
只看本 webhook 自己的 `events`。这是「编程伴侣事件多但不吵到其它渠道」的关键。

**通用 hook**：任意 Agent 都可以 POST 到同一个端点：

```bash
curl -sS -X POST 'http://127.0.0.1:27422/status?token=<token>' \
  -H 'Content-Type: application/json' \
  -d '{"agent":"Codex","state":"thinking","text":"正在读代码"}'
```

`state` 取 `thinking / working / waiting / done / error`；同一 agent 后到的覆盖旧状态，
状态 120 秒过期，最多同时展示 4 路。

## 4. 原生后端结构

| 模块 | 职责 |
| --- | --- |
| `hook.rs` | Windows `WH_KEYBOARD_LL` / `WH_MOUSE_LL`，独立线程消息循环；只入队键码，队列上限 512 |
| `store.rs` | 猫咪/设置 JSON 持久化、动作队列、皮肤 schema |
| `status.rs` | tiny_http loopback 服务、token 校验、状态归一化与过期 |
| `mcp.rs` | 10 个网关工具与工具表 |
| `yoyocode.rs` | SQLite（rusqlite bundled）探测与 webhook 配置 |
| `lib.rs` | `dispatch(method, payload)` + `otools_plugin_invoke` / `otools_plugin_free` FFI（panic 不跨 DLL） |

## 5. 验证

- `cargo test --manifest-path native/Cargo.toml --lib`：12 项纯逻辑单测
- `python scripts/smoke-native.py`：29 项 ctypes 端到端冒烟（含真实 HTTP POST、临时 SQLite 副本）
- `node scripts/build-web.mjs && node scripts/pack-plugin.mjs && node scripts/verify-plugin.mjs dist-pack`：前端构建、打包与包校验

## 6. 已知限制

- 目前只提供 `lib/Windows.dll`；macOS / Linux 需补对应 cdylib（钩子模块已有非 Windows 降级）。
- 状态服务进程随宿主退出；修改端口需重载插件。
- 鼠标穿透开启后宠物窗口不可点击，需回 Panel 关闭穿透才能操作右键菜单。
- 面板目前为中文，未做宿主八语言 i18n。
