# 下一步：跨猫互动场景 + macOS 三档显示策略

> **状态（0.4.4）**：
> - 跨猫互动 **v1 已落地**：native 会话换成动作队列（`interaction:start|scene|host|members`），
>   成员猫窗口收起，主窗口用「幽灵猫」在足球场上替它们跑；面板「一起踢球」入口已加。
>   尚未做：跨窗口同步道具位置（现在幽灵猫是本地绕球，不是真同步）、laser/yarn 接入。
> - macOS 三档显示 **已落地**：设置里可选「任何屏幕 / 只在桌面 / 全屏时自动贴边」，
>   宿主新增 `otools_host_window_space_behavior` 与 `otools_host_fullscreen_active`。
> - 窗口定位改为**宿主通用命令**（`otools_host_window_*`），插件不再自己写 AppKit。

## 一、跨猫互动场景

### 现状

- 每个宠物窗口是**独立进程内的独立 webview + 独立 3D 场景**，猫之间天然看不到对方。
- `soccerScene.ts` 已经用 `BroadcastChannel('kurocat-soccer-v1')` 做过一版同步：
  同一场景的窗口互发球的位置，对端用 `proxies` 画出半透明的「别的猫」。
  这是目前唯一有多猫痕迹的场景，但**只同步球，不同步猫的位置**，而且没有「谁跟谁一起玩」的概念。
- 面板能同时开 N 只猫，但 `arrange` 只是把它们排成网格，彼此毫无关系。

### 目标

「开启互动」时：≥2 只猫上屏 → 主猫所在窗口跑场景，其余猫窗口**并排贴到主猫旁边**、
切到同一场景、共享同一份场景状态，看起来是在一起玩。

### 方案

**1）会话层（native，进程内单例）**

```
InteractionSession {
  id: string
  host: string        // 主猫 catId
  members: string[]   // 参与互动的 catId（含 host）
  scene: string
  startedAt: u64
}
```

- 命令：`kuro_interaction_start { scene }`、`kuro_interaction_join { catId }`、
  `kuro_interaction_end`、`kuro_interaction_state`。
- 只有 `members.len() >= 2` 才允许 start，否则返回错误让面板提示「至少两只猫」。
- 会话通过已有的动作队列广播（`push_action_for("scene:xxx", target)`），
  让参与的窗口切场景——这条链路 0.3.3 已经做过 target 定向。

**2）几何层**

开始互动时，宿主 native 把成员窗口按「主猫在右下、其余往左排」摆好
（`window::arrange` 已有网格算法，这里只要改成以 host 窗口为锚点的一行排布）。
每个窗口的 3D 场景坐标不同，但**屏幕上的相对位置**对了，视觉上就是「几只猫在同一个场地」。

**3）状态层（webview，BroadcastChannel）**

把 `soccerScene` 里的临时同步抽成通用的 `SceneChannel`：

```ts
interface SceneFrame {
  t: 'frame';
  scene: string;          // 'soccer' | 'laser' | 'yarn' ...
  from: string;           // catId
  anchor: { x: number; z: number };  // 共享道具位置（球 / 激光点 / 毛线球）
  catPos?: { x: number; z: number };
  phase?: string;
}
```

- 只有 `host` 窗口驱动 `anchor`，其余窗口按收到的帧绘制道具和「别的猫」的代理模型，
  自己的猫去追这个 anchor —— 就是现在 soccer 的做法，只是抽通用。
- 频率：`requestAnimationFrame` 里 30ms 节流，只发变化量。
- 掉线：3 秒收不到 host 的帧 → 退化为单人模式（场景照跑，代理模型消失）。

**4）面板入口**

场景菜单里对「互动类场景」（soccer / laser / yarn）加一档「一起玩」：
点击时若上屏猫 < 2 只，提示先召唤；否则 start 会话 → 各窗口切场景 → 自动排列。

### 工作量与风险

| 块 | 估计 | 风险 |
| --- | --- | --- |
| native 会话 + 命令 | 中 | 低（复用动作队列与窗口排列） |
| SceneChannel 抽通用 + 改造 soccer | 中 | 中（要改已有场景，容易回归） |
| laser / yarn 接入 | 中 | 低（照抄 soccer） |
| 面板「一起玩」入口 + 提示 | 小 | 低 |

**建议顺序**：先做 native 会话 + 面板入口 + soccer 复用（能立刻看到「两只猫一起踢」），
再推广到 laser / yarn。

## 二、macOS 三档显示策略

### 需求

- **A 任何屏幕都显示**：切到全屏程序时猫依然浮在上面。
- **B 只在桌面显示**：全屏程序里不出现。
- **C 桌面原样，全屏时自动贴边**：平时正常，检测到全屏程序就把窗口缩到屏幕边缘。

### 现状

- 宿主 `platform/panel/spaces_macos.rs` 已经在用 `NSWindowCollectionBehavior`
  与 `addGlobalMonitorForEventsMatchingMask` 做面板窗口的跨 Space 处理，但那是**面板**，
  不是插件的自定义窗口。
- kurocat 侧有 `peek`（贴边）能力（`kuro_window_peek_arrange` + `smart_click.rs`），
  但目前是手动触发，没有和「是否全屏」联动。

### 方案

**设置项**：`settings.macosDisplayMode = 'all' | 'desktop' | 'peek'`，默认 `'all'`（与现在一致）。

**native（kurocat，AppKit）**：插件与宿主同进程，可以直接改自定义窗口的
`collectionBehavior`：

| 模式 | collectionBehavior | 额外行为 |
| --- | --- | --- |
| A | `CanJoinAllSpaces \| FullScreenAuxiliary \| Stationary` | 无 |
| B | `CanJoinAllSpaces \| Stationary`（去掉 FullScreenAuxiliary） | 全屏时不跟随，自然被盖住 |
| C | 同 A | 检测到前台是全屏程序 → 调用现有 `peek_arrange` 收缩；退出全屏 → 复原 |

**全屏检测**：`CGWindowListCopyWindowInfo` 取 `kCGWindowLayer == 0` 且 bounds 等于屏幕
的窗口，或读 `NSWorkspace` 前台 App 的 `presentationOptions`。检测到变化时通知前端
（native 事件 → 前端 `driver.setPeek(true)`），避免前端轮询。

**UI**：设置面板「外观」下加一个三选一；切换即时生效（改 collectionBehavior 不需要重启）。

### 风险

- `collectionBehavior` 改动必须回到主线程执行（`dispatch_async(dispatch_get_main_queue())`），
  否则 AppKit 会警告甚至崩。
- B 模式下窗口被全屏程序盖住后，`peek` 的鼠标监听也要一并停掉，否则会出现「看不见但抢焦点」。

## 三、这次没做的原因

0.4.3 只落了「小、可验证」的部分（原生定位、睡眠泄漏、双枕头、Agent 单猫、旧库探测）。
上面两块都要改 native 会话/窗口层级并需要真机反复验证，半成品比不做更糟，
所以先留方案，下一轮按顺序推进。
