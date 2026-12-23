# 空降助手 · 哔哩哔哩 PC 客户端注入

在**官方哔哩哔哩 Windows 客户端**里用上空降助手（BSB）的能力：自动跳过 / 静音赞助片段、
片头片尾、三连提醒等。片段数据来自社区接续项目
**[Re:BilibiliSponsorBlock](https://github.com/BilibiliSponsorBlock/plugin)** 的公共节点
（BiliFlashDrop 提供）；上游 [BilibiliSponsorBlock](https://github.com/hanydd/BilibiliSponsorBlock)
已于 2026-12-04 停止维护并下架。

**不修改客户端任何文件**——通过 Chrome DevTools 协议（CDP）在运行时把脚本注入页面，
所以官方客户端更新后不需要重新打补丁，asar 校验也不会被破坏。

![安装器](docs/images/installer.png)

> 截图为早期版本（v0.4.6），界面细节可能与当前版本略有差异。

## 特性

- **自动空降**：按 `bvid` 从 BSB 公共节点取片段，自动动作支持**跳过**和**静音**；
  `full`（整段标记）/ `poi`（高光标记）只作标签展示，**不会自动跳转、不会自动静音**
- **数据源**：BiliFlashDrop 中继节点（已合入 Re:BilibiliSponsorBlock，SponsorBlock v0.18 协议）
- **类别开关**：广告、无偿推广、品牌合作、三连提醒、开场动画、片尾鸣谢、预告回顾、离题闲聊、
  非音乐部分、精彩时刻、惊吓片段、AI 生成内容、填充片段，逐个可控
- **播放页 UI**：进度条 4px 彩色片段条、控制栏 `BSB` 按钮、悬浮面板（片段列表 / 类别开关 / 保存更改）、
  空降时的临时提示（可撤销）
- **官方设置页集成**：主界面「设置 → 空降助手」，风格与官方设置一致
- **无感启动**：快捷方式就地带上调试端口，注入器登录时隐藏启动，照旧点原来的图标即可
- **图形安装器**：原生 Win11 云母风格窗口，改端口 / 启动入口 / 插件设置 / 维护都在里面
- **托盘图标**：状态、启停注入器、打开设置窗口与日志
- 不装浏览器扩展、不常驻浏览器、不改官方包、不碰你的账号数据

## 工作原理

```
哔哩哔哩.exe (Electron)                     注入器 (Node)
   │  --remote-debugging-port=9222              │
   │  ◄───────── CDP WebSocket ────────────────┤  1.5s 轮询 /json/list
   │                                            │
   ├─ index.html  ← bsb-content / bsb-ui / bsb-settings
   └─ player.html ← 同上（解析 URL 里的 bvid，
                     按 hash 前缀查 BSB 公共节点，改 video.currentTime / muted）
```

- 客户端页面由官方自己加载，注入器只往里塞三个脚本；脚本带版本号，
  页面里是旧版本时自动接管（旧实例的定时器自行退出）。
- 配置：页面 `localStorage` 是生效值，`%LOCALAPPDATA%\bsb-client-patcher\bsb-config.json` 是默认值。
- 安装器不直连 CDP：它写一个命令文件，由注入器在下一轮轮询时下发到页面。

### 数据源与 API

- **旧服务已停止**：上游 `hanydd/BilibiliSponsorBlock` 于 2026-12-04 因合规通知停止维护并下架，
  官方服务端（`bsbsb.top`、`bsbsb.cc`、`103.236.70.57:9876`）已全部停止服务，
  旧接口 `GET /api/skipSegments?videoID=BV…&cid=…` 不再可用。
- **新数据源**：社区接续项目 [Re:BilibiliSponsorBlock](https://github.com/BilibiliSponsorBlock/plugin)
  （GPL-3.0）继续维护，[BiliFlashDrop](https://github.com/HSSkyBoy/BiliFlashDrop) 已合入该仓库；
  社区节点列表 v4 发布在 `https://nkbe.top/bilisponsorblock/servers.v4.json`
  （来源 `BilibiliSponsorBlock/server_list`）。
  本项目默认数据源是 `https://bsb.nkbe.top`（BiliFlashDrop 作者维护的 EdgeOne 中继镜像，
  国内通常可直连），默认备用节点 `https://bsb.prts.cc`、`https://bsb.mugendaimewtype.com`。
- **查询方式**：SponsorBlock **v0.18** 的 k-匿名 hash 前缀查询
  `GET {base}/api/skipSegments/{hashPrefix}`，其中
  `hashPrefix = sha256(bvid)` 的小写十六进制前 4 位（bvid 就是 `BV…`，不带前缀、不带 `cid`）。
  返回 JSON 数组，bucket 形如
  `{videoID, segments:[{UUID, segment:[start,end], category, actionType, cid, votes, videoDuration, description…}]}`；
  客户端按 `videoID` 匹配 bvid；**无数据时返回 404（也可能 200 + 空数组）**，都表示该视频没有片段。
- **多节点与容错**：安装器 / 设置页里的「API 地址」是主节点；配置数组 `apiBases` 可追加备用节点，
  请求失败会按顺序回退。单个节点超时 4 秒，查询结果在内存里缓存 5 分钟。
- **可配置**：节点在安装器「插件设置 → API 地址」或主界面「设置 → 空降助手」面板里改；
  备用节点追加到配置的 `apiBases`。
- **不上报**：v0.5.0 起默认关闭跳过 / 静音后的观看记录上报（`sendViewPing: false`），
  不再向服务端 POST `/api/viewedVideoSponsorTime`。
- **升级兼容**：旧版本留在页面 `localStorage` 或 `bsb-config.json` 里的 `bsbsb.top` 等已停服地址
  会自动迁移到新主节点，不需要手动清配置。

## 安装

### 前置

| 需要 | 说明 |
|------|------|
| Windows 10/11 + 官方哔哩哔哩 PC 客户端 | 客户端从官网装，本项目不分发 |
| Node.js 21+（建议 22 LTS 或更新的 LTS） | 注入器用；它直接用 Node 内置的 `WebSocket`，低于 21 的版本会「客户端开着但什么都不注入」。`winget install OpenJS.NodeJS.LTS` |
| .NET 8 Desktop 运行时 | 运行主程序 `bin\BSB.exe` 需要（它是框架依赖的单文件，Win10/11 不一定自带）。安装器 / 托盘打不开时先装它 |
| .NET 8 SDK（可选） | 只有想自己构建 `bin\BSB.exe` 时才需要 |
| 能访问数据节点 | 需要能访问默认节点 `https://bsb.nkbe.top`（BiliFlashDrop 中继镜像，通常国内可直连）。浏览器打开 `https://bsb.nkbe.top/api/ready` 应返回 `OK`；打不开就检查网络，或在设置里把「API 地址」改成可用的镜像/代理，也可在 `apiBases` 里追加备用节点（默认备用：`https://bsb.prts.cc`、`https://bsb.mugendaimewtype.com`） |

### 步骤

```powershell
git clone https://github.com/nekwken/bsb-pc-injector.git BSB
cd BSB

# 1) 构建主程序（可选，但推荐：有托盘图标和设置窗口）
powershell -ExecutionPolicy Bypass -File .\build-apps.ps1

# 2) 安装运行时模式：改写快捷方式带上调试端口 + 注册隐藏自启
powershell -ExecutionPolicy Bypass -File .\enable-seamless.ps1
#    系统级开始菜单快捷方式需要管理员，想一起改就再用管理员身份跑一次

# 3) 照旧打开哔哩哔哩，播放视频即可
```

没有构建 exe 也能用：`enable-seamless.ps1` 会自动退回「只起注入器」模式（只是没有托盘图标和图形安装器）。

### 验证

```powershell
powershell -ExecutionPolicy Bypass -File .\status.ps1
```

应看到：注入器 1 个进程、调试端口 open（默认 `9222`，在安装器里改过就是新端口）、
各启动入口都带调试端口。

## 使用

- **播放页**：鼠标移到画面上 → 分辨率控件左侧的 **BSB** → 悬浮面板
- **完整设置**：主界面 **设置 → 空降助手**
- **数据节点**：默认指向 BiliFlashDrop 中继节点 `https://bsb.nkbe.top`（国内通常可直连）；
  安装器「插件设置 → API 地址」或「设置 → 空降助手」面板里的「API 地址」可改，
  主节点失败时会回退到配置 `apiBases` 里的备用节点（默认 `https://bsb.prts.cc`、
  `https://bsb.mugendaimewtype.com`）
- **主程序**：双击 `bin\BSB.exe`（托盘常驻 + 设置窗口，同一个 exe）；已有实例在跑时再双击
  只是把窗口唤回前台
- **托盘**：右键图标可启停注入器 / 打开设置窗口 / 看日志；有插件新版本时会提示
- **调试端口**：默认 `9222`。在安装器「启动方式」页改并应用到启动入口后，端口会写进
  `state.json` 的 `debugPort`，注入器与托盘自动跟随；已打开的客户端要重新用快捷方式启动一次
  才会换到新端口
- **已打开的页面**：安装器「总览 → 已打开的页面」会列出每个已注入页面的类型（播放页 / 主界面）、
  UI 版本、BV 号、按钮数与色条段数，可用来确认页面跑的是不是最新插件
- 注入器日志：`%LOCALAPPDATA%\bsb-client-patcher\logs\injector.log`

## 卸载

```powershell
# 移除登录自启、停掉托盘和注入器；快捷方式保持原样（客户端本身从未被修改）
powershell -ExecutionPolicy Bypass -File .\enable-seamless.ps1 -Uninstall

# 想连快捷方式里的调试端口参数一起清掉：加 -CleanShortcuts
# （桌面/用户开始菜单/任务栏固定的快捷方式直接改；系统级开始菜单需要管理员，会弹一次授权）
powershell -ExecutionPolicy Bypass -File .\enable-seamless.ps1 -Uninstall -CleanShortcuts
```

只跑 `-Uninstall` 时快捷方式不会被改动，仍然带着调试端口；`-CleanShortcuts` 必须与
`-Uninstall` 同用才生效。`state.json` 里的 `debugPort` 不会被卸载流程清掉，下次应用端口时沿用。
官方客户端从未被修改，卸载后它就是原版。

## 常见问题

| 现象 | 处理 |
|------|------|
| 播放页没有 BSB 按钮 / 色条 | `status.ps1` 看注入器是否在跑、调试端口是否 open；确认客户端是从**带调试端口**的快捷方式启动的 |
| 客户端开着但什么都不注入 | 先 `node -v`：注入器需要 **Node 21+**（建议 22 LTS 或更新的 LTS）。版本低就重装 Node 后重启注入器 |
| 按钮一闪一闪 | 同时跑了多个注入器。跑一次 `start-injector.ps1`（会先杀掉旧的），再重启客户端 |
| 进度条没有色条 | 该视频在数据节点上确实没有片段（面板会显示「当前视频暂无片段」）；若片段数 > 0 但条不见了，说明播放器刚重建了进度条，观察器会在 1 秒内补回 |
| 一直显示「当前视频暂无片段」 | 先区分两种情况：① 视频确实没人标注（无数据时接口返回 404，也可能返回 200 + 空数组），换热门视频对照即可；② 节点不可达：浏览器打开 `https://bsb.nkbe.top/api/ready` 应返回 `OK`，打不开就检查网络，必要时在「API 地址」换成可用镜像；主节点失败会在单节点 4 秒超时后回退到 `apiBases` 里的默认备用节点（`https://bsb.prts.cc`、`https://bsb.mugendaimewtype.com`） |
| 从开始菜单启动没有效果 | 那个快捷方式在 `C:\ProgramData`，需要管理员才能改写：用管理员跑一次 `enable-seamless.ps1` |
| 安装器打不开 | 需要 .NET 8 Desktop 运行时；或先 `build-apps.ps1` 重新构建 |

更多排查见 `docs/workflow.md`。

## 开发

```
payload/     注入到页面的脚本（GPL-3.0，改自上游扩展）
runtime/     injector.mjs（CDP 注入器）+ 隐藏启动用的 vbs
tools/       PowerShell 后端（状态采集、快捷方式、提权、动作分发）
apps/        App（WPF/Mica 设置窗口 + WinForms 托盘，合并成一个 bin\BSB.exe）、Assets（图标）
docs/        设计与使用文档
research/    前期调研笔记（不含官方客户端产物）
```

`bin\BSB.exe` 是框架依赖的单文件（`--self-contained false`）：构建要 .NET 8 SDK，
运行要 .NET 8 Desktop 运行时。`apps\App\` 是唯一的主程序项目——9/20 起原来的
`apps\Installer\` 与 `apps\Tray\` 两个应用已经合并，托盘和设置窗口现在是同一个 exe。

当前 payload 版本 **0.5.1**。改了 `payload/` 记得同时把版本号 +1（`payload/manifest.json`、
`bsb-ui.js` 的 `VERSION`、`bsb-settings.js` 的 `SELF_VERSION`），否则已经在跑的页面不会换代码。

## 免责声明

- 本项目与哔哩哔哩官方**没有任何关系**，不是官方产品。
- 跳过的片段由社区标注（经 BiliFlashDrop 等社区公共节点提供），
  可能与平台的商业化内容冲突；使用前请自行评估，包括是否违反你与平台之间的服务条款。风险自负。
- 本项目不修改官方客户端文件，也不分发官方客户端安装包。
- 请勿用于商业用途或大规模分发。

## 许可与致谢

本项目以 **GPL-3.0** 发布（见 `LICENSE`）：它是
[BilibiliSponsorBlock](https://github.com/hanydd/BilibiliSponsorBlock)（GPL-3.0）的衍生作品，
跳片段协议、类别定义、界面思路与图标都来自上游。上游已于 2026-12-04 停止维护并下架，
其公告要求不要二次分发原包，本项目不提供也不建议二次分发。修改说明见 `NOTICE.md`。

片段数据来自社区接续项目 [Re:BilibiliSponsorBlock](https://github.com/BilibiliSponsorBlock/plugin)
（GPL-3.0）及其 [BiliFlashDrop](https://github.com/HSSkyBoy/BiliFlashDrop) 中继节点，
在此一并致谢。感谢上游作者、Re:BilibiliSponsorBlock / BiliFlashDrop 的贡献者与所有片段标注者。
