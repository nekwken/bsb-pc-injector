# 个人使用工作流（CDP 运行时注入）

当前方案**不修改官方 `app.asar`**：注入器通过 `--remote-debugging-port`（默认 9222，可在
安装器里改）连接到官方客户端，把 `payload/` 里的脚本注进页面。官方客户端升级后无需重打包。

## 首次安装 / 环境准备

在项目根目录（克隆下来的 `BSB` 文件夹）打开 PowerShell：

```powershell
# 注入器需要 Node.js 21+（建议 22 LTS 或更新的 LTS）：
# 它直接用 Node 内置的 WebSocket，低于 21 会「客户端开着但什么都不注入」
# winget install OpenJS.NodeJS.LTS

# 1) 安装运行时模式：同步 payload、把现有客户端快捷方式就地加上调试端口、注册登录自启
powershell -ExecutionPolicy Bypass -File .\patch.ps1
# 自动定位失败时：
# .\patch.ps1 -InstallRoot "C:\Program Files\bilibili"

# 2)（推荐）构建主程序 bin\BSB.exe：托盘图标 + 设置窗口在同一个 exe 里
#    需要 .NET 8 SDK；运行这个 exe 需要 .NET 8 Desktop 运行时
powershell -ExecutionPolicy Bypass -File .\build-apps.ps1

# 3) 无感模式：确认快捷方式 / 自启到位，并立刻启动
powershell -ExecutionPolicy Bypass -File .\enable-seamless.ps1
#    建议用管理员身份再跑一次，才能改写 C:\ProgramData 下的系统级开始菜单快捷方式
```

`patch.ps1` 做的事（都**不改客户端文件**）：

- 把 `payload/` 同步到 `%LOCALAPPDATA%\bsb-client-patcher\payload`；
- 给桌面 / 用户开始菜单 / 系统开始菜单 / 任务栏固定的客户端快捷方式**就地**加上
  `--remote-debugging-port=<端口> --remote-allow-origins=*`（端口默认 9222，跟随
  `state.json` 的 `debugPort`；图标和名字不变；卸载程序、必剪等其它 exe 会被跳过）；
- 注册 HKCU 登录自启（这一步需要先构建 `bin\BSB.exe`，没构建时会提示
  `autostart failed`；这不影响其它步骤，后面跑 `enable-seamless.ps1` 会自动退回
  「只起注入器」模式补上）。

默认**不再创建**「哔哩哔哩-BSB」专用快捷方式，也不需要它：照旧点原来的图标即可。
`-WithLaunchers` 只为旧习惯保留，普通用户不用加。

## 每次使用（无感模式）

先做一次配置：

```powershell
powershell -ExecutionPolicy Bypass -File .\enable-seamless.ps1
# 建议用管理员身份再跑一次，才能改写 C:\ProgramData 下的系统级开始菜单快捷方式
```

它做三件事（都可以撤销，且**不改客户端文件**）：

1. 给所有客户端快捷方式就地加上 `--remote-debugging-port=<端口> --remote-allow-origins=*`
   （端口默认 9222，跟随 `state.json` 的 `debugPort`；桌面、开始菜单、任务栏固定项；
   卸载程序、必剪等其它 exe 会被跳过）
2. 注册登录自启：`HKCU\Software\Microsoft\Windows\CurrentVersion\Run` →
   `"…\bin\BSB.exe" --tray`（只起托盘、不开窗口，由它再把注入器拉起来）；
   没构建 exe 时自动退回 `wscript.exe runtime\bsb-injector-hidden.vbs`（同样不闪控制台）
3. 立刻启动一次：有托盘就先起托盘，再隐藏启动注入器

之后照旧打开哔哩哔哩即可。撤销：

```powershell
# 移除登录自启、停掉托盘和注入器；快捷方式原样保留（仍带调试端口）
.\enable-seamless.ps1 -Uninstall

# 连快捷方式里的调试端口参数一起清掉（系统级快捷方式会弹一次授权）
.\enable-seamless.ps1 -Uninstall -CleanShortcuts
```

`-CleanShortcuts` 只在和 `-Uninstall` 同用时生效：它会把快捷方式里的
`--remote-debugging-port=<任意数字>` 与 `--remote-allow-origins=*` 去掉；单独跑只会提示
「只和 -Uninstall 一起用」并照常执行安装流程（相当于忽略这个参数）。卸载流程**不会**改
`state.json` 里的 `debugPort`（下次应用端口时沿用）。

## 主程序（托盘 + 设置窗口）

```powershell
# 直接运行（托盘 + 设置窗口，同一个 exe）
.\bin\BSB.exe
# 只起托盘（登录自启用的形态，由它把注入器拉起来）
.\bin\BSB.exe --tray
# 从源码重建（需要 .NET 8 SDK；运行 bin\BSB.exe 需要 .NET 8 Desktop 运行时）
powershell -ExecutionPolicy Bypass -File .\build-apps.ps1
```

- `apps\App\` 是**唯一**的主程序项目：一个框架依赖的单文件 `bin\BSB.exe`
  （net8.0-windows，约 350KB）。9/20 起原来的 `apps\Installer\`（WPF）与
  `apps\Tray\`（WinForms）两个 exe 已合并进这一个进程——托盘和设置窗口不再分家。
- 窗口：WPF + `DwmSetWindowAttribute(38, Mica)` + `DwmExtendFrameIntoClientArea(-1)` +
  `Background=Transparent` 得到真云母背景，系统不支持时回退到深色底；托盘由
  `TrayIconHost` 直接调用 `Shell_NotifyIcon`（菜单仍是 WinForms `ContextMenuStrip`），
  跟窗口共用同一个 dispatcher。
- 图标：`apps\Assets\bsb.ico` 由上游的 `IconSponsorBlocker256px.png` 生成（多尺寸），
  作为 exe 文件图标和窗口图标；`bsb-256.png` 是 256px 窗口图（WPF 的 `BitmapImage`
  只解码 ico 第 0 帧，直接用会糊）。改图标只需替换后重跑 `build-apps.ps1`。
- **打开时先显示上次状态**：每次刷新成功都会把状态快照写到
  `%LOCALAPPDATA%\bsb-client-patcher\state-cache.json`，下次打开窗口先渲染它（秒开，
  状态栏显示「已显示上次缓存 · 正在刷新…」），约 2 秒后换成实时值。删掉这个文件只是让
  下次打开重新等一次。
- **界面不实现业务逻辑**：所有状态和动作都调 `tools\InstallerActions.ps1`，
  和命令行、`status.ps1` 共用同一套代码路径，不会各自漂移。
- **界面不直连 CDP**：配置下发靠命令文件 —— 安装器写
  `%LOCALAPPDATA%\bsb-client-patcher\command.json`（`{id, cmd:"push-config", config}`），
  注入器在下一轮轮询里读到就写进各页面的 localStorage 并刷新，然后删掉文件。
  注入器另外每 10 秒把页面里生效的配置镜像到 `live-config.json`，安装器据此显示**真实生效值**。
- 提权：`Invoke-Elevated` 用 `Start-Process -Verb RunAs` 重新拉起自己，子进程把 JSON 写进
  临时文件由父进程读回；`-Paths` 的值显式加引号（`-ArgumentList` 数组按空格拼接且不加引号，
  `Start Menu` 这类路径会被拆开）。脚本类操作走 `-Action run-script` 白名单（只有
  `patch.ps1`），快捷方式改写走 `shortcut-args` 自己的提权分支；需要管理员时后端自动完成，
  界面拿到的返回结构与普通操作一致（失败时同样返回 `{ok:false, error}`）。

## 改调试端口

默认 `9222`，一般不用改。需要换（比如端口被别的程序占用）时：

1. 打开 `bin\BSB.exe` →「启动方式 → 调试端口」，填新端口；
2. 在「启动入口」里勾选要处理的快捷方式，点「应用到选中项」（系统级会弹一次授权）。
   应用成功后会写进 `%LOCALAPPDATA%\bsb-client-patcher\state.json` 的 `debugPort`；
3. 注入器和托盘都从这份 state 里取端口并自动跟随：`start-injector.ps1` 会把它传给注入器，
   已经跑着的注入器进程需要重启一次（托盘菜单「重启注入器」或 `.\start-injector.ps1`）；
4. 客户端要用**改过的快捷方式重新启动**一次才会换到新端口（调试端口是启动参数，
   进程起来时就固定了）。

手工兜底：如果快捷方式已经是新端口、只有 `state.json` 还是旧值，直接改
`%LOCALAPPDATA%\bsb-client-patcher\state.json` 的 `debugPort`，再重启注入器即可。

## 看页面状态（总览 → 已打开的页面）

打开 `bin\BSB.exe`（双击 exe，或托盘菜单「打开设置窗口」）→「总览 → 已打开的页面」。
注入器每 ~10 秒把每个已注入页面的状态写进
`%LOCALAPPDATA%\bsb-client-patcher\live-pages.json`，安装器读它渲染列表：

| 列 | 含义 |
|----|------|
| 类型 | `播放页` / `主界面` |
| 版本 | 页面里正在跑的 UI 版本（正常应与左侧「插件 vX.Y.Z」一致） |
| BV 号 | 播放页当前视频的 BV 号（主界面没有，显示 `—`） |
| 节点 | 播放页的「按钮数 · 色条段数」，确认 UI 真的挂上了 |

- 列表为空时卡片会提示原因（注入器没在跑 / 客户端没开页面 / 客户端没带调试端口），按提示排查。
- 版本一列标黄说明那个页面还没被新 payload 接管（`ui` 与 `content` 版本不一致）：
  刷新页面或重启注入器。
- 排查「按钮闪 / 面板不见」时先看这里：能直接确认页面跑的是哪一版 payload、UI 有没有挂上。

## 托盘图标（与设置窗口同一个进程）

`bin\BSB.exe --tray` 是登录自启用的形态：只起托盘不开窗口，由它再把注入器拉起来。
托盘菜单：状态、打开设置窗口、启动/重启/停止注入器、检查插件更新、打开日志/项目目录、退出。

- 双击 `bin\BSB.exe`（不带参数）= 托盘 + 设置窗口；关窗口只是隐藏，托盘菜单「退出」才结束进程。
- 再次双击不会开第二个进程，只会把已运行的窗口唤到前台（命名互斥体 + 命名事件）。
- 不想要托盘：`.\enable-seamless.ps1 -NoTray`（自启改为 `runtime\bsb-injector-hidden.vbs` 直接拉注入器）。
- 托盘图标自愈：`TrayIconHost` 在启动时**无条件先删后加**重新注册图标（不依赖
  `Shell_NotifyIconGetRect` 的启动时结果——登录自启时任务栏可能还没就绪，或该 API
  可能返回过时状态）；监听 explorer 的 `TaskbarCreated` 广播；后台线程 `Timer` 每 3 秒
  用 `Shell_NotifyIconGetRect` 反查（不依赖 WPF Dispatcher 调度），图标丢了就重新添加。
  日志在 `%LOCALAPPDATA%\bsb-client-patcher\logs\tray.log`；如果那里写不进去（例如进程
  完整性级别过低），会退到程序目录的 `tray.log`，并附上失败原因。

## 手动模式（排查用）

```powershell
# 前台注入器，带控制台输出
powershell -ExecutionPolicy Bypass -File .\start-injector.ps1
# 隐藏后台模式（无托盘时的自启路径，日志写文件）
powershell -ExecutionPolicy Bypass -File .\start-injector.ps1 -Background
```

再用**原来的客户端图标**打开客户端（快捷方式已带调试端口）。注入器日志：
`%LOCALAPPDATA%\bsb-client-patcher\logs\injector.log`（超过 1MB 自动轮转成 `.log.1`）。

## 官方客户端更新后

**什么都不用做**。运行时注入与 asar 无关；照旧点原来的图标即可。

若官方更新重建了快捷方式（丢掉调试端口），跑一次 `.\patch.ps1` 或
`.\enable-seamless.ps1` 重新改写即可。
注意 `patch.ps1` 默认**不再创建**「哔哩哔哩-BSB」专用图标（无感模式下不需要）；
需要旧图标时加 `-WithLaunchers`（一般不用）。

## 插件更新（含自动更新）

```powershell
# 检查更新（走更新源；退出码 10 = 有新版本）
powershell -ExecutionPolicy Bypass -File .\update-plugin.ps1 -Check

# 自动更新：有新版本就下载安装（托盘和安装器里都是这一个动作）
powershell -ExecutionPolicy Bypass -File .\update-plugin.ps1 -Auto

# 方式 A：用仓库内 payload 目录
powershell -ExecutionPolicy Bypass -File .\update-plugin.ps1 -PayloadDir .\payload -Force

# 方式 B：用打包好的 zip
powershell -ExecutionPolicy Bypass -File .\update-plugin.ps1 -ZipPath .\bsb-payload-x.y.z.zip -Force
```

- 更新源配置在 `%LOCALAPPDATA%\bsb-client-patcher\update.json`（`url` 指向一个含
  `manifest.json` 的目录或 zip，http(s) 或本地路径均可；也可用环境变量 `BSB_UPDATE_URL`）。
- **镜像回退**：主源是 GitHub raw 时会自动推导镜像（jsDelivr CDN → fastly → gcore → ghproxy），
  逐个尝试，任一成功即用（`update.json` 的 lastResult 会显示 via 来源）；404、超时、
  连接失败都会触发回退。还可以在 `update.json` 里加 `"mirrors": ["https://..."]`
  追加自定义镜像（排在自动推导之后）。
- 「自动检查」默认开启：托盘启动时会静默检查一次，有新版本会弹气泡，菜单里出现
  「发现新版本（点击自动更新）」。
- **日用安装版**：把 `bin\BSB.exe`、`payload\`、`runtime\`、`tools\` 与启动/更新脚本复制到
  独立目录（例如 `D:\BSB`）并在根目录放 `installed.json` 即成为独立日用版；HKCU Run 和
  「空降助手」开始菜单快捷方式都指向这份副本。`installed.json` 存在时，`update-plugin.ps1`
  除更新 `%LOCALAPPDATA%\bsb-client-patcher\payload` 外，还会把新 payload 同步到
  `<安装目录>\payload`（注入器实际读取的目录），所以点「更新插件」后能热加载。
- 安装后注入器自动热加载，正在播放的页面在下一次轮询时换成新版，**不需要重启客户端**。
  前提是 `manifest.json` 的 `version`、`payload/bsb-ui.js` 的 `VERSION` 和
  `payload/bsb-settings.js` 的 `SELF_VERSION` 一起 +1；
  版本没变则页面继续跑已注入的那份（版本门控只升级、不降级；降级后刷新页面即可）。

## 还原官方状态

**没有「还原」这一步**——本项目从不修改官方客户端文件，停掉注入器就是原版：

```powershell
Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -match 'injector\.mjs' } |
  ForEach-Object { Stop-Process -Id $_.ProcessId -Force }

# 并移除登录自启 / 托盘（快捷方式原样保留）
powershell -ExecutionPolicy Bypass -File .\enable-seamless.ps1 -Uninstall
# 想连快捷方式里的调试端口参数一起清掉：
powershell -ExecutionPolicy Bypass -File .\enable-seamless.ps1 -Uninstall -CleanShortcuts
```

## 插件包格式（payload）

```
payload/
  manifest.json           # name/version/文件清单/兼容性
  bsb-content.js          # 页面内 skip 引擎（识别 bvid、按 hash 前缀查节点、跳/静音）
  bsb-ui.js               # 播放页 UI（进度条色条、BSB 按钮、悬浮面板、空降提示）
  bsb-settings.js         # 官方设置页里的「空降助手」面板
  bsb-config.default.json # 默认配置（含节点、类别、动作偏好）
```

`manifest.json` 的 `version` 同时用于状态展示、注入器的 payload 选择与版本接管。
当前 payload 版本是 **0.5.1**：改 payload 时 `manifest.json` 的 `version`、`bsb-ui.js` 的
`VERSION`、`bsb-settings.js` 的 `SELF_VERSION` 三处要一起 +1，否则已经在跑的页面不会换代码。

## 配置

运行时配置优先级：

1. 页面同域 `localStorage.bsb_config`（设置页写入）
2. `%LOCALAPPDATA%\bsb-client-patcher\bsb-config.json`
3. payload 内 `bsb-config.default.json`

常用项见 `payload/bsb-config.default.json`：

| 键 | 说明 |
|----|------|
| `enabled` | 总开关 |
| `categories` | 类别开关。含 `jumpscare`（惊吓片段，0.5.0 新增，常见 `mute`）与 `aigc`（AI 生成内容，仅作为 `full` 标签）；`highlight` 是 `poi_highlight` 的别名 |
| `actionPreferences` | 动作偏好。**只有 `skip`（跳过）和 `mute`（静音）会自动执行**；`full`（整段标记，常见 `segment:[0,0]`）和 `poi`（高光，常见零长度区间）只作标签 / 高光展示，不自动跳转、不自动静音（旧配置里的这两个勾选保留仅作兼容，不再触发动作） |
| `apiBase` | 主数据节点，默认 `https://bsb.nkbe.top`（BiliFlashDrop 中继镜像，国内通常可直连）；安装器「插件设置 → API 地址」和设置页面板改的就是它 |
| `apiBases` | 备用节点数组，默认 `https://bsb.prts.cc`、`https://bsb.mugendaimewtype.com`。主节点失败时按顺序回退，单个节点超时 4 秒 |
| `sendViewPing` | 是否在跳过 / 静音后向服务端上报 `POST /api/viewedVideoSponsorTime`；0.5.0 起默认 `false`，不再上报 |
| `debug` | 调试日志 |

数据源是社区接续项目 Re:BilibiliSponsorBlock（`BilibiliSponsorBlock/plugin`，GPL-3.0；
BiliFlashDrop `HSSkyBoy/BiliFlashDrop` 已合入该仓库）的公共节点，实现 SponsorBlock
**v0.18 协议**；默认主节点 `https://bsb.nkbe.top`（BiliFlashDrop 作者维护的 EdgeOne 中继镜像），
默认备用 `https://bsb.prts.cc`、`https://bsb.mugendaimewtype.com`；社区节点列表 v4 在
`https://nkbe.top/bilisponsorblock/servers.v4.json`（来源 `BilibiliSponsorBlock/server_list`）。
上游 `hanydd/BilibiliSponsorBlock` 已于 2026-12-04 停止维护并下架，其官方服务端与旧接口
（`GET /api/skipSegments?videoID=…&cid=…`）均已不可用。从 0.4.x 升级时，旧配置里的
`bsbsb.top` / `bsbsb.cc` / `103.236.70.57:9876` 等已停服地址会在读取配置时自动迁移到新主节点
并被过滤，不需要手动清 `localStorage`。

## 故障排查

| 现象 | 处理 |
|------|------|
| 托盘里找不到空降助手 / 图标点了没反应 | 先看 `%LOCALAPPDATA%\bsb-client-patcher\logs\tray.log`（写不进去时看 `<安装目录>\bin\tray.log`）。`TrayIconHost` 启动时会强制重新注册，并每 3 秒自检，图标丢失后自动重加；若日志没有记录或显示 `UnauthorizedAccessException`，说明托盘进程的完整性级别过低（如被低权限沙箱拉起）——用 Win11 的任务栏/开始菜单重启或正常登录自启即可恢复。Windows 11 默认把它收在「显示隐藏的图标」里，可拖到任务栏常显 |
| 播放页出现**闪烁的蓝色 BSB 按钮** | 有**多个注入器**在同时跑：旧注入器注入的旧 UI 造按钮，新 UI 删按钮。跑一次 `.\start-injector.ps1`（它会先杀掉所有注入器），再完全退出客户端重开 |
| 面板关掉后自己又打开 / 按钮点一下没反应 | 旧版本 UI 残留的监听器在抢状态。已从 0.3.0 起改为**单实例自退役**（每个实例发现页面已被更新版本接管就停掉自己的定时器），并用事件委托绑定点击。若仍复现：重启注入器，并把 `payload/` 版本号 +1（页面里跑的是老代码时才会出现） |
| **切换过视频后不再自动跳过 / 多段只跳第一段** | 0.5.1 起已修：客户端换视频时会**替换 `<video>` 元素**，旧代码只缓存一次引用，detached 后收不到 `timeupdate`。现在每轮校验 `video.isConnected` 并重挂监听，同时在 `document` capture 阶段监听媒体事件兜底；用户手动拖回已跳过的片段也会允许再次跳过。若仍复现：看「总览 → 已打开的页面」里播放页 `ui` 版本是否为 0.5.1+，并重启注入器（`.\start-injector.ps1`） |
| 面板里的类别改完没生效 | 类别开关是**暂存**的，点面板底部 **保存更改** 才写入；保存成功时标题栏右侧显示「已保存 ✓」并自动按新类别重新查询（状态文字放在标题栏，底部按钮位置不会随文字长短变动） |
| 完全没反应 | `.\status.ps1` 看注入器是否在跑、调试端口（跟随安装器里的设置，默认 9222）是否 open、各快捷方式是否带调试端口；确认不是从**未改写的系统级开始菜单**启动的（用管理员跑一次 `enable-seamless.ps1`） |
| 进度条没有色条 | 该视频在数据节点上确实没有片段（面板里会显示「当前视频暂无片段」）；若片段数 > 0 但条不见了，说明播放器刚重建了进度条，观察器会在 1 秒内补回 |
| 一直显示「当前视频暂无片段」 | 先区分两种情况：① 视频确实没人标注（无数据时接口返回 **404**，也可能 200 + 空数组，均属正常结果），换热门视频对照；② 节点不可达：浏览器打开 `https://bsb.nkbe.top/api/ready`，应返回纯文本 `OK`。打不开就检查网络或代理，必要时在「API 地址」换成可用镜像；主节点失败会在单节点 4 秒超时后自动回退到 `apiBases` 的备用节点（默认 `https://bsb.prts.cc`、`https://bsb.mugendaimewtype.com`） |
| 所有视频都查不到 / 查片段明显变慢 | 先按上一条测 `https://bsb.nkbe.top/api/ready`；节点不可用时把可用镜像写进「API 地址」或 `apiBases`。单个节点超时 4 秒、成功后结果缓存 5 分钟，正常播放不会每次都请求 |
| 换节点后仍然没有片段 | 确认改的是**生效值**（页面 `localStorage.bsb_config` 优先于 `bsb-config.json`）：在官方设置页「空降助手」点「保存设置」（播放页面板里是「保存更改」），或重启注入器后用安装器下发；再用安装器「总览 → 已打开的页面」确认 UI 版本已是最新 |
| 设置页没有「空降助手」 | 设置页刷新一次；或重启注入器后再进设置 |
| 找不到 BSB 按钮 | 按钮在控制栏里、分辨率控件左侧，跟着控制栏显隐 —— 鼠标移到画面上，控制栏出现就能看到。按钮**只在识别到视频的页面**出现（首页/动态/设置等页面本来就没有） |
| 悬浮面板在非播放页出现 / 没点它自己冒出来 | 0.4.8 起已修：面板与按钮都以「当前页面识别到 BV 号」为前提，离开视频页或换视频时面板自动关闭。若仍复现，用安装器「总览 → 已打开的页面」确认页面的 `ui` 版本是最新的 |
| 客户端自己更新后 | 快捷方式可能被重建、丢失调试端口：再跑一次 `.\patch.ps1`（会重新改写快捷方式并确保自启存在） |
| 安装器打不开 / 界面空白 | 需要 .NET 8 Desktop 运行时；用 `.\build-apps.ps1` 重建，或先跑 `dotnet --list-runtimes` 确认有 `Microsoft.WindowsDesktop.App 8.x` |
| 云母背景没生效 | 只有 Win11 22H2+ 支持；老系统会自动退回深色底，功能不受影响 |
| 设置页里「空降助手」不见了 | 0.4.3 起已修：设置页重新渲染后由 800ms 维护 ticker 自动补挂，并会在打开设置页时自动显示一次。若仍不见，看安装器「总览 → 已打开的页面」里主界面的 `settings` 版本是否为最新 |
| 页面刷新后插件消失 | 0.4.3 起已修：注入器改为**每轮直接问页面**（不再用「这个 target 注入过」的本地表，那张表在页面刷新后不会失效，导致漏注入） |
| 改过端口后客户端还是没注入 | 三处要一致：快捷方式参数、`state.json` 的 `debugPort`、注入器实际使用的端口。用安装器「启动方式」重新应用一次端口 → 重启注入器 → 用改过的快捷方式重开客户端 |
| 总览 →「已打开的页面」是空的 | 注入器没在跑 / 客户端没开页面 / 客户端没带调试端口。先看「运行状态」里注入器和调试端口的指示灯，再按提示排查 |
| 注入器不工作 / Node 报错 | 注入器直接用 Node 内置的 `WebSocket`，需要 **Node 21+**（建议 22 LTS 或更新的 LTS）。`node -v` 确认；版本低就装新 Node 后重启注入器（`.\start-injector.ps1`） |
| 找不到客户端 | `.\patch.ps1 -InstallRoot <路径>`（目录下应有 `resources\app.asar`） |

排查注入器进程（只看不带 `.mjs` 的启动 shell，会误伤）：

```powershell
Get-CimInstance Win32_Process |
  Where-Object { $_.CommandLine -match 'injector\.mjs' } |
  Select-Object ProcessId, Name, CommandLine
```

正常应该**只有一条**记录。

## 机制说明：为什么强调「只能有一个注入器」

- 页面拿到的是**第一份到达的脚本**；两个注入器同时存在时，各自按自己内存里的 payload 版本注入，
  就会出现「旧 UI 建节点 / 新 UI 删节点」的对撞 —— 表现就是按钮一闪一闪、面板打不开。
- 因此：
  - `start-injector.ps1` 启动前会按**命令行**（不是进程名，注入器可能跑在宿主 App 自带的 node 里）
    杀掉所有其他注入器；
  - `runtime/injector.mjs` 启动时也会做同样的自查自清（`BSB_NO_KILL=1` 可关闭）；
  - `bsb-content.js` / `bsb-ui.js` / `bsb-settings.js` 都带版本号，页面里已有更旧版本时由新版本接管：
    旧实例的定时器会**自己停掉**（发现 `window.__bsbUI.version` 不是自己就退出），
    样式表、按钮、面板、提示条都按版本号重新绑定事件，避免旧监听器继续生效。

## 三个实现约束（改 UI / 跳过逻辑前先看）

1. **不要靠定时器维持 UI。** 播放页窗口被遮挡时 `document.visibilityState === "hidden"`，
   Chromium 会把定时器限流到约 1 次/秒，400ms 的 ticker 基本不再触发。
   按钮的补挂靠 `MutationObserver`（监听控制栏重绘）完成，timer 只是兜底。
2. **观察者回调里不要同步改 DOM。** `MutationObserver` 回调中改 DOM 会重新排队，形成
   live-lock 把渲染进程卡死（表现为整个窗口点不动、CDP 也连不上）。补挂动作一律走
   `setTimeout(…, 120)` 合并后再执行。
3. **不要长期缓存 `<video>` 引用。** 客户端切换视频/重建媒体管道时会替换 `<video>` 元素，
   旧引用会变成 detached，`timeupdate` 永远不再到达，表现就是「换过视频后跳过失效」。
   0.5.1 起每一轮轮询都会校验 `video.isConnected` 并重挂监听，同时在 `document` 上用
   capture 监听 `timeupdate` / `seeked` / `playing` / `loadedmetadata` / `durationchange`
   兜底。

## 边界说明

- 本工具**只服务个人本机**，不重分发官方安装包。
- 官方播放器若改为非 DOM 原生控件，`bsb-content.js` 的识别逻辑可能失效，需要改探测方式。
- BSB 数据协议来自 [hanydd/BilibiliSponsorBlock](https://github.com/hanydd/BilibiliSponsorBlock)（GPL-3.0）；
  上游已于 2026-12-04 停止维护并下架，片段数据现由社区接续项目
  [Re:BilibiliSponsorBlock](https://github.com/BilibiliSponsorBlock/plugin) 及其
  [BiliFlashDrop](https://github.com/HSSkyBoy/BiliFlashDrop) 公共节点（SponsorBlock v0.18 协议）提供。
- 跳过恰饭片段可能与平台商业化冲突；请自行评估使用风险。
