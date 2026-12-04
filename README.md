# KuroCat · OTools 桌宠插件

把 [KuroCat](https://github.com/qianyiai/KuroCat) 的桌面陪伴 + AI 编程伴侣体验移植成
**独立的 OTools 插件**（与宿主平级的仓库，不放进 `otools/plugins/`）。

> 本插件不是 KuroCat 官方原版，而是基于上游开源项目的二次开发，主要做 OTools 平台适配。
> 本项目开源地址：<https://github.com/ootools/otools-kurocat>；上游项目开源地址：<https://github.com/qianyiai/KuroCat>。

形态：`openMode: "panel"` 的 Panel 管理页 + 宿主托管的透明自定义窗口（`windowType: "overlay"`），
原生 cdylib 提供全局输入钩子、本机状态服务、MCP 工具和 YoYoCode 一键接入。

## 能做什么

- **桌宠**：透明置顶 **上游 3D 引擎**猫；大肥鱼例外——它按上游设计跑 **上游完整 2D 引擎**（原版 webp 精灵 + 程序化鲸鱼尾巴 + Live2D 眼神 + 鼠标 + 键盘 + 按键气泡），与上游截图一致。
- **多猫上屏**：猫咪数量不限；每只猫可开**独立窗口**，点「上屏 / 下屏」单独管理，
  「召唤全部」一键全上屏，「一键排列」按屏幕尺寸从右下角铺满（列从右往左、行从下往上）。
- **皮肤**：内置小黑 / 布偶 / 大橘 / 三花 / 奶牛 / 暹罗 / 大肥鱼；支持调色板、花纹（含最多 16 处归一化斑点）、脸型耳型、配饰。
- **AI 定制**：调用 **OTools 宿主统一 AI 接口** `window.otools.ai`，用自然语言生成皮肤 JSON 并直接上桌；插件不持有任何 API Key。
- **AI 编程伴侣**：接收 AI Agent 进度，以气泡显示 `思考 / 写代码 / 等确认 / 完工 / 出错`，最多 4 路。
- **YoYoCode 一键接入**：把本机状态服务写进 YoYoCode 的全局事件 webhook 配置，保留用户已有 webhook；30 秒内自动生效。
- **MCP**：按宿主 MCP 网关规范暴露 10 个工具，不自己起 MCP Server、不暴露端口给公网。

## 快速开始

```bash
node scripts/build-web.mjs       # web/ → dist/
bash scripts/build-native.sh     # 编译 lib/Windows.dll（需要 MSVC 环境）
node scripts/pack-plugin.mjs     # 生成 dist-pack/otools-kurocat-0.1.0.oplg
node scripts/verify-plugin.mjs dist-pack
python scripts/smoke-native.py   # ctypes 端到端冒烟（不需要宿主）
```

本机开发：`plugin.json` 的 `devUrl` 是 `http://127.0.0.1:6593`，可用
`node scripts/serve-dist.mjs 6593` 做纯前端预览（原生能力不可用）。

在 OTools 里打开插件后，Panel 顶部点「召唤主猫」即可创建主猫窗口；按住窗口任意位置拖动可移动，点脑袋摸摸，右键可换猫 / 打开设置 / 隐藏 / 关闭。

想让多只猫同时在桌上：在「猫咪」页点每只卡片左上角的「上屏」，或点「召唤全部」；
再点顶部「一键排列」，插件会用 Win32 `EnumWindows` 找出所有 `KuroCat · 桌宠` 前缀窗口，
按实际尺寸从屏幕右下角开始网格铺开。上屏名单存在 Panel 本地，重开面板不会丢；
「全部收起」会关掉所有猫咪窗口。大肥鱼自动用上游完整 2D 引擎的独立窗口，其余全部走 3D 引擎。

点「贴边收缩」可让所有猫一起侧趴到屏幕右边缘：只露出眼睛和两只爪子扒住边缘，鼠标移过去会多冒出一点；
多只猫从下往上依次排列。再点一次（或右键菜单「贴边收缩 / 恢复」）恢复原位。右键菜单现在会在光标处弹出，
靠近窗口边缘时自动向上/向左翻转，不会被裁掉。

内置角色共 7 款，与上游对齐：小黑猫、布偶猫、大橘猫、三花猫、奶牛猫、暹罗猫、大肥鱼（🐳）。
前 6 款在 Panel 列表里用 Canvas 画静态缩略头像，上桌时由上游 3D 引擎按皮肤渲染；
大肥鱼使用上游 `qianyiai/KuroCat` 的原版 webp 精灵帧（`web/assets/dafeiyu/`，原字节入库），
以 data URL 内联避免宿主协议差异导致加载失败。
**6 款猫走上游 3D 引擎**（`catEngine3d.ts` + Three.js 0.187），已移除我们自绘的 2D Canvas 降级窗。
**大肥鱼例外**：上游 `wants3DNow()` 明确排除 `dafeiyu`，3D 引擎对它直接 return；它跑的是**上游完整 2D 引擎**
`catEngine.ts`（`catBreed='dafeiyu'`），打包成 `web/js/dafeiyu-engine.js`——渲染代码逐字来自上游，
包含原版 webp 精灵、程序化鲸鱼尾巴（打字时拍键）、chibi 手、Live2D 眼神、鼠标、机械键盘、按键气泡。
这不是我们重画的近似版，也不是简化精灵窗（早期版本只有 4 张无尾帧，已废弃）。
宠物脚下支持 65% / 98 / 108 / MacBook 配列与朝向切换，按左手/右手/拇指分色高亮；
还可换项圈色、戴电竞耳机、挂带名字的小鱼猫牌、投喂 5 种口味猫条 + 小鱼干 + 猫粮、触发 7 种表情，
并设置密码捂眼、打字音效、待机踩奶、音量与帧率。全部设置项与上游对照见 [docs/COVERAGE.md](docs/COVERAGE.md)。

**投喂不是换个颜色**：5 种口味（鸡肉/三文鱼/龙虾/金枪鱼/鲣鱼）的包装配色取自上游
`treatTypes.ts`；互动按上游 6 阶段推进——猫条跟随鼠标，靠近嘴边按住左键挤，
猫会伸舌头舔、眯眼冒爱心；举着不挤它会拍爪不耐烦，吃完进入满足阶段。
3D 窗口直接调用上游引擎自带的 Churu 猫条系统（含 3D 道具，5 口味独立材质与 6 阶段动画）。
另外新增两类固体零食：**小鱼干**由猫叼住慢慢嚼、尾巴一摆一摆；**猫粮**是低头对着碗一粒粒啃，
碗里的粮随进度减少。两者复用同一套上游追踪→咀嚼→满足状态机，眼神、爪子和爱心仍是原版动画。

## 渲染引擎

默认使用**上游 KuroCat 真实的 3D 引擎**：`upstream3d/` 是从上游 `qianyiai/KuroCat` main 分支裁剪出的渲染链
（`catEngine3d.ts` / `keyboard3d.ts` / `furShader3d.ts` 等），配合同版本 Three.js 0.187 打包成
`web/js/pet3d-engine.js`，在 `pet3d.html` 里驱动。不是重画的近似版——3D 猫、键盘、鼠标、鱼牌都由上游引擎渲染。
裁剪掉的是钓鱼、换班动画与 9 语言包；音频沿用上游原版 `upstream3d/audio.ts`（真实 mp3 + WebAudio 图，
资源在构建期内联），呼噜/打字/猫条/落地等音效与上游一致。
Panel「外观」不再提供 2D/3D 切换——6 款猫统一上游 3D，大肥鱼走上游原版 2D 引擎（上游就是这么设计的）。

## 数据与隐私

- 皮肤/设置：`dirs::data_dir()/otools-kurocat/{cats.json,settings.json}`
- 状态服务：默认 `http://127.0.0.1:27422/status?token=<random>`，端点信息写在同目录 `endpoint.json`。端口被占用时会自动顺延到空闲端口，`endpoint.json` 与 YoYoCode webhook 同步更新，无需手动处理
- 输入钩子只记录虚拟键码与按下/抬起，**不记录字符、不落盘、不联网**；可一键暂停
- YoYoCode 配置只改写 `app_metadata` 表的 `chat_event_webhooks` 一行，不读取会话内容

## 发布

v0.1.0 已上架 OTools 插件市场。后续发版：更新版本号 → 提交推送 main → 打轻量标签 `vX.Y.Z`，
`.github/workflows/release-plugin.yml` 会构建 Windows 原生库、打包、创建 Release 并上架市场；
`release` 环境的 `XYCLOUD_PAT` 与 `OTOOLS_PUBLISH_MARKET=true` 已配置。

详细设计与取舍见 [docs/SPEC.md](docs/SPEC.md)。
