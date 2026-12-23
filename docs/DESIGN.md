# 架构说明

## 目标与约束

1. **不改官方客户端**：不碰 `app.asar`（改过会因完整性校验卡在启动页），官方更新后不需要重打补丁。
2. **无感**：用户照旧点原来的图标；注入器在后台自己活着。
3. **同一时间只能有一个注入器**：两个注入器各自按自己内存里的 payload 注入，会出现
   「旧 UI 建节点 / 新 UI 删节点」的对撞（表现为按钮闪烁、面板打不开）。
4. **热更新**：改 `payload/` 后，正在播放的页面要能自己换成新代码。

## 组件

```
哔哩哔哩.exe (官方 Electron)                 runtime/injector.mjs (Node)
  ├─ index.html      ◄──┐                       │
  └─ player.html     ◄──┤── CDP (默认 9222) ────┤  轮询 /json/list
                        │                       │  注入 payload 三层
   payload/bsb-content.js   跳片段引擎           │
   payload/bsb-ui.js        播放页 UI           │  命令文件：command.json
   payload/bsb-settings.js  官方设置页面板       │  状态镜像：live-config.json
                                               │  页面状态：live-pages.json
   apps/App（单 exe：WPF 设置窗口 + 托盘）──► tools/InstallerActions.ps1（唯一后端）
```

## 注入器

- **轮询**：默认 1.5s；这一轮里有页面需要注入时降到 300ms。
- **不做「注入过就跳过」的本地表**：每轮直接问页面（比较页面里的版本号）。
  页面刷新后 target id 不变，本地表会让刷新过的页面永远被跳过。
- **版本门控**：注入的表达式比较 `__BSB_CONTENT_VERSION__` / `window.__bsbUI.version` /
  `__BSB_SETTINGS_VERSION__`，页面里是旧版本才重跑；否则返回 `already`（几乎零开销）。
- **单实例**：启动时按命令行里的 `injector.mjs` 杀掉其它注入器（**不能按进程名过滤**，
  注入器可能跑在宿主进程名下），并排除启动用的 shell。
- **热更新**：payload 文件签名（版本 + 大小 + mtime）变了就重载，下一次轮询生效。
- **命令文件**：安装器不直连 CDP，它写 `command.json`（`{id, cmd:"push-config", config}`），
  注入器执行后删除文件。这样安装器不需要实现 CDP 客户端。
- **状态镜像**：每 10s 把页面里生效的配置（`localStorage.bsb_config`）写进 `live-config.json`，
  安装器据此显示**真实生效值**而不是文件里的旧值。
- **页面状态镜像**：每 ~10s 对每个注入 target 做一次 `Runtime.evaluate`，把页面类型
  （`player` / `index`）、URL、`ui` / `content` 版本、BV 号、按钮数、色条段数写进
  `live-pages.json`。安装器「总览 → 已打开的页面」由后端读这个文件渲染，**不直接问注入器**；
  文件不存在/损坏时 `ok=false`、列表为空，界面据此提示「注入器没跑 / 客户端没开页面」。
- **端口来源**：默认 `9222`。安装器在「启动方式」页改端口并应用后写入 `state.json` 的
  `debugPort`；`start-injector.ps1` 读它设 `BSB_CDP_PORT` 再起 node，`injector.mjs` 在环境变量
  缺失时也会从 state 兜底读取（`state.debugPort` → `state.launcherArgs` 里的端口 → 9222）。
  安装器与托盘的端口指示用 `get-state` 返回的 `port`（同样由 debugPort 推导），所以改一处就
  全链路跟随。

## payload 三层

| 文件 | 职责 | 版本全局 |
|------|------|----------|
| `bsb-content.js` | 解析 URL 里的 bvid、按 hash 前缀查 BSB 公共节点、改 `video.currentTime` / `muted` | `__BSB_CONTENT_VERSION__` |
| `bsb-ui.js` | 进度条色条、控制栏按钮、悬浮面板、空降提示 | `window.__bsbUI.version` |
| `bsb-settings.js` | 官方设置页里的「空降助手」面板 | `__BSB_SETTINGS_VERSION__` |

跨版本复用的 DOM 节点（面板、按钮）会让旧实例的事件监听器残留，所以：

- 点击走**事件委托**，只交给当前版本的实例；
- 每个实例的维护定时器把 id 存在闭包常量里，发现自己不是当前版本就**只停自己**的
  （早期写成 `clearInterval(window.__bsbUIInterval)`，那个全局可能已被新实例占用，
  结果旧实例退休时把新实例的定时器杀了，页面从此没人维护）。

## 片段查询（v0.5.0 起）

**接口**：`GET {base}/api/skipSegments/{hashPrefix}`

- `hashPrefix = sha256(bvid)` 的小写十六进制**前 4 位**；`bvid` 就是 `BV…` 本体，
  不带前缀、不带 `cid`。旧版 `GET /api/skipSegments?videoID=BV…&cid=…` 已随上游官方服务停止而不可用。
- 协议是 SponsorBlock **v0.18** 的 k-匿名 hash 前缀查询。响应是 JSON **数组**，每个 bucket 形如
  `{videoID, segments:[{UUID, segment:[start,end], category, actionType, cid, votes, videoDuration, description…}]}`；
  客户端按 bucket 里的 `videoID` 匹配当前 `bvid` 取 `segments`；查询本身不带 `cid`，
  `cid` 只在双方都有值时用于多 P 过滤。
- **无数据**：接口返回 **404**，也可能返回 200 + 空数组，两者都表示该视频没有片段（不是错误）；
  其它非 2xx / 网络错误视为该节点查询失败。
- **多节点回退**：`apiBase` 是主节点（安装器「插件设置 → API 地址」/ 设置页面板里的「API 地址」），
  `apiBases` 是备用节点数组。默认主节点 `https://bsb.nkbe.top`（BiliFlashDrop 作者维护的
  EdgeOne 中继镜像，国内通常可直连），默认备用 `https://bsb.prts.cc`、
  `https://bsb.mugendaimewtype.com`。
  候选顺序为 `apiBase` → `apiBases` → 内置默认节点，按顺序请求，失败就换下一个；
  **单个节点超时 4 秒**。全部候选都失败时查询返回 null：内容脚本会标为「查询失败（数据源不可用）」
  （调试徽标开启时可见），而面板在没有片段时统一显示「当前视频暂无片段」，所以排查时先测节点 health。
- **缓存**：查询结果在内存里按「节点 + hash 前缀」缓存 **5 分钟**，同一视频不重复请求；
  404 也会被缓存（5 分钟内不会反复问同一节点）。
- **动作语义**：只有 `actionType` 为 `skip`（跳过）/ `mute`（静音）的片段会自动执行；
  `full`（整段标记，常见 `segment:[0,0]`）与 `poi`（高光，常见零长度区间）只作标签 / 高光展示，
  **不自动跳转、不自动静音**（旧版把 `full` 误当跳过，属 bug，v0.5.0 修正）。
  类别新增 `jumpscare`（惊吓片段，常见 `mute`）与 `aigc`（AI 生成内容标签，仅 `full`；
  服务端子类别 `aigc_voiceover` 等统一归到 `aigc`）；`highlight` 是 `poi_highlight` 的别名。
- **view 上报**：旧版每次跳过 / 静音后 `POST /api/viewedVideoSponsorTime`；v0.5.0 起默认关闭
  （`sendViewPing: false`），不再向服务端上报。
- **数据源**：社区接续项目 Re:BilibiliSponsorBlock（`github.com/BilibiliSponsorBlock/plugin`，
  GPL-3.0；BiliFlashDrop `HSSkyBoy/BiliFlashDrop` 已合入该仓库）的公共节点；社区节点列表 v4
  发布在 `https://nkbe.top/bilisponsorblock/servers.v4.json`（来源 `BilibiliSponsorBlock/server_list`）。
  上游 `hanydd/BilibiliSponsorBlock` 已于 2026-12-04 停止维护并下架，官方服务端
  （bsbsb.top / bsbsb.cc / 103.236.70.57:9876）已全部停止服务。

## 四条硬约束（改 UI 前必读）

1. **不要靠定时器维持 UI**：播放页窗口被遮挡时 `visibilityState === "hidden"`，
   Chromium 把定时器限流到约 1 次/秒。按钮/色条补挂必须用 `MutationObserver`。
2. **观察器回调里不要同步改 DOM**：会重新排队形成 live-lock，把渲染进程卡死
   （窗口点不动、CDP 30s 超时）。补挂动作统一 `setTimeout(…, 120)` 合并后执行，
   并且「已放置」判断要和插入用的父节点一致，否则每次回调都会重插。
3. **内容脚本的防护不要误伤自己**：早期为了对抗旧注入器，内容脚本按 class 拦截所有
   `bsb-ctrl-btn` 节点 —— 这会连自己的按钮一起拦。现在只清理「有 class 没 id」的外来节点，
   插入也改走旧版本从未包装过的 `anchor.before()` / `parent.prepend()`。
4. **不要长期缓存 `<video>` 引用**：播放器切换视频/重建媒体管道时会替换 `<video>`，
   旧引用 detached 后收不到 `timeupdate`，跳过会整体失效。0.5.1 起每轮校验
   `video.isConnected` 并重挂监听，并在 `document` capture 阶段监听媒体事件兜底；
   同时用户手动拖回已跳过片段时会清空「已跳过」标记允许再次跳过（`programmaticSeek`
   区分自身跳转）。

## 配置

优先级（后者覆盖前者）：

```
payload/bsb-config.default.json  <  %LOCALAPPDATA%\bsb-client-patcher\bsb-config.json  <  页面 localStorage
```

- 播放页面板与官方设置页写 `localStorage`；安装器保存时**两边都写**并即时下发到页面。
- 安装器读取时以**页面**为准（否则会显示旧值，保存时还会把面板里的改动覆盖掉）。
- 数据节点：`apiBase` 是主节点（默认 `https://bsb.nkbe.top`）、`apiBases` 是备用节点数组
  （默认 `https://bsb.prts.cc`、`https://bsb.mugendaimewtype.com`）；`sendViewPing` 默认 `false`
  （详见「片段查询」一节）。
- 旧配置迁移：读取配置时把 `bsbsb.top` / `bsbsb.cc` / `103.236.70.57` 等已停服的 `apiBase`
  自动替换为新主节点并过滤掉死地址，升级用户不用手动清 `localStorage`。

## 启动入口与提权

- 快捷方式（桌面 / 开始菜单 / 任务栏固定）**就地**加上
  `--remote-debugging-port=<端口> --remote-allow-origins=*`，图标和名字不变。
  端口值不写死：由 `state.json` 的 `debugPort` 决定（默认 9222）。
- `C:\ProgramData` 下的系统级快捷方式需要管理员：后端用
  `Start-Process -Verb RunAs` 重新拉起自己，子进程把 JSON 结果写进临时文件由父进程读回，
  所以界面拿到的返回结构和非提权时一样。
  提权统一由 `Invoke-Elevated` 完成：脚本类操作走 `-Action run-script` 白名单（只有
  `patch.ps1`），快捷方式改写走 `shortcut-args` 自己的提权分支；需要管理员时后端自动完成，
  不需要用户手动开管理员窗口。
  转发 `-Paths` 时必须显式加引号：`Start-Process -ArgumentList` 把数组按空格拼接且不加引号，
  `Start Menu` 这类路径会被拆成两个参数。
- 登录自启：`HKCU\Run` → `bin\BSB.exe --tray`（同一进程的托盘形态，它再把注入器拉起来）；
  没构建 exe 时退回 `wscript.exe runtime\bsb-injector-hidden.vbs`。
- 卸载：`enable-seamless.ps1 -Uninstall` 只移除自启并停掉托盘/注入器，**不动快捷方式**；
  加 `-CleanShortcuts` 才把快捷方式里的 `--remote-debugging-port=… --remote-allow-origins=*`
  去掉（系统级项走 `shortcut-args -Remove` 的提权分支）。两者都不改 `state.json` 的
  `debugPort`。

## 客户端位置：自动扫描与手动选择

`tools/Find-Client.ps1` 的查找顺序（可信度从高到低）：

1. `state.json` 里记录的位置（仍有效才用）
2. **正在运行的客户端进程路径**（`MainModule.FileName` 往上找 `resources\app.asar`）——最可靠
3. 注册表卸载信息（HKCU/HKLM/WOW6432Node）
4. 常见安装路径
5. **全部固定磁盘**的受限扫描：盘根、Program Files、Program Files (x86)、Programs 下
   名字含 `bili|哔哩` 的文件夹，深度 2

- `Find-BilibiliInstalls` 返回全部候选（去重）；`Find-BilibiliInstall` 返回第一个有效项。
- `state.json` 里的路径可能失效甚至被写坏（非法字符会让 `Test-Path` 抛异常）——
  所有探测必须容忍异常，失效时自动扫描兜底；`client-scan` 还会把扫描到的第一个
  有效位置**写回 state.json**（自愈）。
- 候选收集必须用 `List[string]` 引用 + 独立函数：闭包脚本块里 `$found +=` 改的是
  脚本块自己的局部变量，外层数组永远是空的。
- 安装器「总览」页可「重新扫描」或「更改目录…」（原生目录选择框，校验 `resources\app.asar`
  与客户端 exe 后写入 `state.json`）。

## 演进史（为什么是现在这样）

| 阶段 | 做法 | 结果 |
|------|------|------|
| 一 | 改 `app.asar`：替换入口 `index.js`、注入 preload/hooks | 客户端卡在启动页（完整性校验），**废弃** |
| 二 | CDP 运行时注入 + 专用「哔哩哔哩-BSB」图标 | 可用，但每次要记得用那个图标、还要先起注入器 |
| 三 | 快捷方式就地带调试端口 + 登录隐藏自启 + 托盘 | 现在的启动链路：照旧点原图标即可 |
| 四 | 原生安装器 / 托盘（替换 Node 服务 + 网页 UI + PowerShell 托盘，当时拆成两个 exe） | 无浏览器、无常驻服务；9/20 起合并为 `apps/App` 单个 `bin\BSB.exe` |
| 五 | 2026-12：上游 `hanydd/BilibiliSponsorBlock` 因合规通知停止维护并下架、官方服务端停服；社区接续项目 Re:BilibiliSponsorBlock / BiliFlashDrop 上线公共节点 | payload 0.5.0 切换到 BiliFlashDrop 中继节点（SponsorBlock v0.18 协议）：hash 前缀查询、多节点回退、动作语义修正 |

`payload/bootstrap-lite.js`、`bsb-hooks.js`、`bsb-preload.js` 是阶段一的遗留文件，
内容已清空，仅保留文件名供从旧版本升级的用户对照排查。
