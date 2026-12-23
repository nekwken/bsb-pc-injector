#requires -Version 5.1
# SPDX-License-Identifier: GPL-3.0-or-later
# Copyright (c) 2026 BSB PC client injector contributors
<#
.SYNOPSIS
  Backend for the local installer UI (installer/server.mjs).

.DESCRIPTION
  Every action the UI can trigger lives here, so the Node server only ever
  invokes a fixed, whitelisted set. Output is JSON on stdout.

.EXAMPLE
  powershell -File .\tools\InstallerActions.ps1 -Action get-state
  powershell -File .\tools\InstallerActions.ps1 -Action shortcut-args -Port 9222 -AllowOrigins -Paths "C:\...\哔哩哔哩.lnk"
  powershell -File .\tools\InstallerActions.ps1 -Action shortcut-args -Remove -Paths "C:\...\哔哩哔哩.lnk"
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [ValidateSet('get-state', 'shortcut-args', 'autostart', 'injector-start', 'injector-stop', 'open-path', 'diagnostics',
        'patch', 'update-plugin', 'pick-path', 'config-save', 'plugin-check', 'plugin-auto',
        'client-scan', 'client-set', 'run-script')]
    [string]$Action,

    [string]$Port = '9222',
    [switch]$AllowOrigins,
    [switch]$Remove,
    [string[]]$Paths,
    [string]$Which = 'project',
    [switch]$Enable,

    # elevated re-entry (see Invoke-Elevated)
    [switch]$Elevated,
    [string]$OutFile,
    [string]$Source = 'repo',
    [string]$Path
)

$ErrorActionPreference = 'Stop'

# the Node server reads our stdout as UTF-8; without this, PS 5.1 emits the
# console codepage and Chinese paths turn into mojibake
try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch {}

$PatcherRoot = Split-Path $PSScriptRoot -Parent
. (Join-Path $PatcherRoot "tools\Common.ps1")
. (Join-Path $PatcherRoot "tools\Find-Client.ps1")
. (Join-Path $PatcherRoot "tools\Shortcuts.ps1")

$StateRoot = Get-StateRoot
$StatePath = Join-Path $StateRoot "state.json"
$Shells = @('powershell.exe', 'pwsh.exe', 'cmd.exe', 'bash.exe', 'sh.exe', 'wsl.exe', 'explorer.exe', 'windowsterminal.exe', 'conhost.exe')

function Get-InjectorProcs {
    @(Get-CimInstance Win32_Process -ErrorAction SilentlyContinue |
        Where-Object { $_.CommandLine -match "injector\.mjs" -and $Shells -notcontains $_.Name })
}

function Get-AppExe {
    # 主程序：托盘 + 设置窗口同一个 exe
    return (Join-Path $PatcherRoot "bin\BSB.exe")
}

function Get-AppProcs {
    @(Get-CimInstance Win32_Process -ErrorAction SilentlyContinue |
        Where-Object { $_.Name -eq 'BSB.exe' })
}

function Test-IsAdmin {
    try {
        $id = [Security.Principal.WindowsIdentity]::GetCurrent()
        return (New-Object Security.Principal.WindowsPrincipal($id)).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
    } catch { return $false }
}

function Get-QuotedPathArgs {
    <#
      .SYNOPSIS
        -Paths <p1> -Paths <p2> with each value quoted.
      .DESCRIPTION
        Start-Process -ArgumentList joins an array with spaces and does not quote
        elements, so an unquoted "C:\...\Start Menu\..." would split in two.
    #>
    [CmdletBinding()]
    param([string[]]$Paths)
    $out = @()
    foreach ($p in $Paths) { $out += @('-Paths', ('"' + $p + '"')) }
    return $out
}

function Invoke-Elevated {
    <#
      .SYNOPSIS
        Re-run this script elevated (UAC prompt) and return its parsed JSON.
      .DESCRIPTION
        The child writes its JSON to a temp file; the parent reads it back, so the
        caller sees the same shape whether or not elevation was needed.
    #>
    [CmdletBinding()]
    param([string[]]$ChildArgs)

    $tmp = Join-Path $env:TEMP ("bsb-elev-{0}.json" -f ([guid]::NewGuid().ToString('N').Substring(0, 8)))
    $argList = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-File', "`"$PSCommandPath`"") +
        $ChildArgs + @('-Elevated', '-OutFile', "`"$tmp`"")
    try {
        Start-Process -FilePath 'powershell.exe' -Verb RunAs -Wait -WindowStyle Hidden -ArgumentList $argList | Out-Null
    } catch {
        return [ordered]@{ ok = $false; error = 'elevation declined or failed: ' + $_.Exception.Message }
    }
    if (Test-Path $tmp) {
        try {
            $json = Get-Content $tmp -Raw -Encoding UTF8
            Remove-Item $tmp -Force -ErrorAction SilentlyContinue
            return ($json | ConvertFrom-Json)
        } catch {
            return [ordered]@{ ok = $false; error = 'elevated run produced unreadable output' }
        }
    }
    return [ordered]@{ ok = $false; error = 'elevated run produced no result' }
}

function Invoke-Script {
    <#
      .SYNOPSIS
        Run one of the project scripts and capture its output.
    #>
    [CmdletBinding()]
    param(
        [string]$Script,
        [string[]]$ScriptArgs = @(),
        [switch]$ElevatedRun
    )
    $path = Join-Path $PatcherRoot $Script
    if (-not (Test-Path $path)) { throw "missing $path" }

    if ($ElevatedRun -and -not (Test-IsAdmin)) {
        $r = Invoke-Elevated -ChildArgs (@('-Action', 'run-script', '-Path', $Script) + $ScriptArgs)
        return $r
    }

    $out = & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $path @ScriptArgs 2>&1
    $code = $LASTEXITCODE
    $text = ($out | Out-String).Trim()
    return [ordered]@{ ok = ($code -eq 0); exitCode = $code; output = $text; elevated = (Test-IsAdmin) }
}

function Get-ConfigInfo {
    <#
      .SYNOPSIS
        生效中的插件配置 + 来源。
      .DESCRIPTION
        页面里跑的是 localStorage 里的配置，注入器每 10 秒把它镜像到
        live-config.json；有它就以它为准，否则用文件。
    #>
    $live = Join-Path $StateRoot "live-config.json"
    $file = Join-Path $StateRoot "bsb-config.json"
    foreach ($p in @($live, $file)) {
        if (Test-Path $p) {
            try {
                $cfg = Get-Content $p -Raw -Encoding UTF8 | ConvertFrom-Json
                return [ordered]@{ config = $cfg; source = $(if ($p -eq $live) { 'live' } else { 'file' }); path = $p }
            } catch {}
        }
    }
    return [ordered]@{ config = $null; source = 'none'; path = $null }
}

function Get-UpdateState {
    $p = Join-Path $StateRoot "update.json"
    $info = [ordered]@{ url = $null; autoCheck = $true; lastCheck = $null; lastResult = $null; latestVersion = $null }
    if (Test-Path $p) {
        try {
            $u = Get-Content $p -Raw -Encoding UTF8 | ConvertFrom-Json
            foreach ($k in @('url', 'autoCheck', 'lastCheck', 'lastResult', 'latestVersion')) {
                if ($null -ne $u.$k) { $info[$k] = $u.$k }
            }
        } catch {}
    }
    return $info
}

function Get-DebugPort {
    <#
      当前生效的 CDP 调试端口：state.json 的 debugPort → launcherArgs 正则 → 9222。
      state.json 损坏时当作没记录（不能因为一个坏文件让状态页整页报错）。
    #>
    $port = Get-StoredDebugPort -StatePath $StatePath
    if ($port -gt 0) { return $port }
    return 9222
}

function Set-StateDebugPort {
    <#
      把生效中的调试端口落盘（保留 state.json 的其它字段，同 client-set 的读改写方式）。
      注入器和托盘都从这里读端口，所以「启动方式」页一改就必须写。
    #>
    [CmdletBinding()]
    param([int]$DebugPort)

    if ($DebugPort -le 0 -or $DebugPort -gt 65535) { return }
    $st = [ordered]@{ mode = "cdp-runtime" }
    if (Test-Path $StatePath) {
        try {
            $old = Get-Content $StatePath -Raw -Encoding UTF8 | ConvertFrom-Json
            foreach ($prop in $old.PSObject.Properties) { $st[$prop.Name] = $prop.Value }
        } catch {}
    }
    $st.debugPort = $DebugPort
    [System.IO.File]::WriteAllText($StatePath, ($st | ConvertTo-Json -Depth 6), (New-Object System.Text.UTF8Encoding $false))
}

function Get-LivePages {
    <#
      注入器每 10 秒写一份页面快照（live-pages.json），这里只负责读给界面。
      ok=false 表示读不到快照（注入器没跑 / 还没写），pages 为空不代表 ok=false。
    #>
    $info = [ordered]@{ ok = $false; updatedAt = $null; pages = @() }
    $p = Join-Path $StateRoot "live-pages.json"
    if (-not (Test-Path $p)) { return $info }
    try {
        $raw = Get-Content $p -Raw -Encoding UTF8 | ConvertFrom-Json
    } catch {
        return $info
    }
    $pages = @()
    foreach ($page in @($raw.pages)) {
        if ($null -eq $page) { continue }
        $button = 0
        $segs = 0
        try { $button = [int]$page.button } catch {}
        try { $segs = [int]$page.segs } catch {}
        $pages += [ordered]@{
            kind    = [string]$page.kind
            url     = [string]$page.url
            ui      = $(if ($null -ne $page.ui) { [string]$page.ui } else { $null })
            content = $(if ($null -ne $page.content) { [string]$page.content } else { $null })
            bvid    = $(if ($null -ne $page.bvid) { [string]$page.bvid } else { $null })
            button  = $button
            segs    = $segs
        }
    }
    $info.ok = $true
    $info.updatedAt = $(if ($null -ne $raw.updatedAt) { [string]$raw.updatedAt } else { $null })
    $info.pages = @($pages)
    return $info
}

function Get-ClientInfo {
    <#
      state.json 里的位置无效时自动扫描（进程路径 → 注册表 → 常见路径 → 磁盘）。
      state.json 里的路径可能被写坏（非法字符等），所有探测都要能容忍异常。
    #>
    $info = [ordered]@{ installRoot = $null; exePath = $null; exeVersion = $null; asarPath = $null }
    $st = $null
    if (Test-Path $StatePath) {
        try { $st = Get-Content $StatePath -Raw -Encoding UTF8 | ConvertFrom-Json } catch {}
    }
    if ($st) {
        $info.installRoot = $st.installRoot
        $info.exePath = $st.exePath
    }

    $valid = $false
    try {
        $valid = ($info.installRoot -and (Test-Path (Join-Path $info.installRoot "resources\app.asar")))
    } catch { $valid = $false }   # 非法路径字符等 → 视为无效，走扫描

    if (-not $valid) {
        $root = Find-BilibiliInstall -StatePath $StatePath
        if ($root) {
            $info.installRoot = $root
            $exe = Get-ChildItem $root -Filter "*.exe" -File -ErrorAction SilentlyContinue |
                Where-Object { $_.Name -match "bili|哔哩" -and $_.Name -notmatch "uninstall|卸载|elevate" } |
                Select-Object -First 1
            if ($exe) { $info.exePath = $exe.FullName }
        }
    }
    try {
        if ($info.exePath -and (Test-Path $info.exePath)) {
            try { $info.exeVersion = (Get-Item $info.exePath).VersionInfo.FileVersion } catch {}
        }
        if ($info.installRoot) {
            $asar = Join-Path $info.installRoot "resources\app.asar"
            $info.asarPath = if (Test-Path $asar) { $asar } else { $null }
        }
    } catch {}
    return $info
}

function Get-PayloadInfo {
    $project = Join-Path $PatcherRoot "payload"
    $runtime = Join-Path $StateRoot "payload"
    $pv = $null; $rv = $null
    try { $pv = (Get-Content (Join-Path $project "manifest.json") -Raw -Encoding UTF8 | ConvertFrom-Json).version } catch {}
    try { $rv = (Get-Content (Join-Path $runtime "manifest.json") -Raw -Encoding UTF8 | ConvertFrom-Json).version } catch {}
    return [ordered]@{ projectVersion = $pv; runtimeVersion = $rv; projectPath = $project; runtimePath = $runtime }
}

function Get-ShortcutPlace {
    <#
      .SYNOPSIS
        快捷方式所在位置的人话标签（桌面 / 开始菜单 / 任务栏固定 …）。
      .DESCRIPTION
        同一台机器上常有多个同名 .lnk（桌面、开始菜单、任务栏固定各一份），
        列表里必须能区分出用户是从哪儿点的。
    #>
    [CmdletBinding()]
    param([string]$Path)

    $pairs = @(
        @{ dir = [Environment]::GetFolderPath('Desktop'); label = '桌面' },
        @{ dir = (Join-Path ([Environment]::GetFolderPath('CommonStartMenu')) 'Programs'); label = '开始菜单（所有用户）' },
        @{ dir = (Join-Path ([Environment]::GetFolderPath('StartMenu')) 'Programs'); label = '开始菜单' },
        @{ dir = (Join-Path $env:APPDATA 'Microsoft\Internet Explorer\Quick Launch\User Pinned\TaskBar'); label = '任务栏固定' }
    )
    foreach ($p in $pairs) {
        if ($p.dir -and $Path.StartsWith($p.dir, [System.StringComparison]::OrdinalIgnoreCase)) {
            return $p.label
        }
    }
    # 认不出来就退回上一层目录名，至少能看出个大概
    $parent = Split-Path (Split-Path $Path -Parent) -Leaf
    if ($parent) { return $parent }
    return '其他位置'
}

function Get-ShortcutInfo {
    $client = Get-ClientInfo
    $wsh = New-Object -ComObject WScript.Shell
    $out = @()
    foreach ($l in (Get-BilibiliShortcutPaths -ExePath $client.exePath)) {
        $item = [ordered]@{ path = $l; place = (Get-ShortcutPlace -Path $l); target = $null; args = $null; hasPort = $false; needsAdmin = $false; scope = '' }
        try {
            $sc = $wsh.CreateShortcut($l)
            $item.target = $sc.TargetPath
            $item.args = $sc.Arguments
            $item.hasPort = ($sc.Arguments -match 'remote-debugging-port')
        } catch {}
        if ($l -like '*ProgramData*') {
            $item.scope = 'machine'
            $id = [Security.Principal.WindowsIdentity]::GetCurrent()
            $p = New-Object Security.Principal.WindowsPrincipal($id)
            $item.needsAdmin = -not $p.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
        } else {
            $item.scope = 'user'
        }
        $out += [pscustomobject]$item
    }
    return $out
}

function Build-Diagnostics {
    $sb = New-Object System.Text.StringBuilder
    $null = $sb.AppendLine("BSB diagnostics " + (Get-Date).ToString('s'))
    $null = $sb.AppendLine("state root : $StateRoot")
    $c = Get-ClientInfo
    $null = $sb.AppendLine("client     : $($c.installRoot)  exe=$($c.exePath)  v=$($c.exeVersion)")
    $p = Get-PayloadInfo
    $null = $sb.AppendLine("payload    : project=$($p.projectVersion) runtime=$($p.runtimeVersion)")
    $procs = @(Get-InjectorProcs)
    $null = $sb.AppendLine("injectors  : $($procs.Count)")
    foreach ($pr in $procs) { $null = $sb.AppendLine("   pid $($pr.ProcessId) $($pr.Name)") }
    $null = $sb.AppendLine("autostart  : $(if (Get-InjectorAutostart) { Get-InjectorAutostart } else { '(none)' })")
    foreach ($s in (Get-ShortcutInfo)) {
        $null = $sb.AppendLine("shortcut   : $($s.path)  port=$($s.hasPort)  args=$($s.args)")
    }
    $log = Join-Path $StateRoot "logs\injector.log"
    if (Test-Path $log) {
        $null = $sb.AppendLine("--- injector.log (tail) ---")
        $null = $sb.AppendLine((Get-Content $log -Tail 40 -Encoding UTF8 | Out-String))
    }
    return $sb.ToString()
}

# ---------------------------------------------------------------- dispatch

function Invoke-Action {
    param([string]$Action)

    switch ($Action) {
        'get-state' {
            return [ordered]@{
                ok        = $true
                now       = (Get-Date).ToString('s')
                stateRoot = $StateRoot
                admin     = (Test-IsAdmin)
                port      = (Get-DebugPort)
                client    = Get-ClientInfo
                payload   = Get-PayloadInfo
                injector  = [ordered]@{
                    count = @(Get-InjectorProcs).Count
                    procs = @(Get-InjectorProcs | ForEach-Object {
                            [ordered]@{ pid = $_.ProcessId; name = $_.Name; started = (Get-Date $_.CreationDate -Format 'HH:mm:ss') }
                        })
                    logFile = (Join-Path $StateRoot "logs\injector.log")
                }
                app       = [ordered]@{ count = @(Get-AppProcs).Count; exe = (Get-AppExe) }
                configInfo = Get-ConfigInfo
                updateInfo = (Get-UpdateState)
                autostart = [ordered]@{ enabled = [bool](Get-InjectorAutostart); command = (Get-InjectorAutostart) }
                shortcuts = @(Get-ShortcutInfo)
                live      = Get-LivePages
            }
        }

        'shortcut-args' {
            # 端口要先进快捷方式的命令行、再落盘成 state.json 的 debugPort：必须是合法整数
            $portNum = 0
            if (-not [int]::TryParse($Port, [ref]$portNum) -or $portNum -lt 1 -or $portNum -gt 65535) {
                throw "invalid port: $Port"
            }
            $wsh = New-Object -ComObject WScript.Shell
            $client = Get-ClientInfo
            $all = Get-BilibiliShortcutPaths -ExePath $client.exePath
            $targets = if ($Paths -and $Paths.Count) { $Paths } else { $all }
            $newArgs = "--remote-debugging-port=$portNum --remote-allow-origins=*"

            # machine-wide shortcuts (C:\ProgramData) can only be written elevated
            $machine = @($targets | Where-Object { $_ -like '*ProgramData*' })
            $mine = @($targets | Where-Object { $_ -notlike '*ProgramData*' })

            $done = @()
            foreach ($l in $mine) {
                if ($all -notcontains $l) { $done += [pscustomobject]@{ path = $l; ok = $false; error = 'not a client shortcut' }; continue }
                try {
                    $sc = $wsh.CreateShortcut($l)
                    $a = ($sc.Arguments -replace '\s*--remote-debugging-port=\d+', '' -replace '\s*--remote-allow-origins=\*', '').Trim()
                    if (-not $Remove) { $a = ($a + ' ' + $newArgs).Trim() }
                    $sc.Arguments = $a
                    $sc.Save()
                    $done += [pscustomobject]@{ path = $l; ok = $true; args = $a }
                } catch {
                    $done += [pscustomobject]@{ path = $l; ok = $false; error = $_.Exception.Message }
                }
            }

            $elevation = 'not-needed'
            if ($machine.Count -and -not $Elevated) {
                if (Test-IsAdmin) {
                    $childArgs = @('-Action', 'shortcut-args', '-Port', "$portNum") + (Get-QuotedPathArgs -Paths $machine)
                    if (-not $Remove) { $childArgs += '-AllowOrigins' }
                    if ($Remove) { $childArgs += '-Remove' }
                    $r = Invoke-Elevated -ChildArgs $childArgs
                    $elevation = 'already-admin'
                } else {
                    $childArgs = @('-Action', 'shortcut-args', '-Port', "$portNum") + (Get-QuotedPathArgs -Paths $machine)
                    if (-not $Remove) { $childArgs += '-AllowOrigins' }
                    if ($Remove) { $childArgs += '-Remove' }
                    $r = Invoke-Elevated -ChildArgs $childArgs
                    $elevation = 'requested'
                }
                if ($r -and $r.results) { $done += @($r.results) }
                elseif ($r -and -not $r.ok) { $done += [pscustomobject]@{ path = ($machine -join ', '); ok = $false; error = $r.error } }
            } elseif ($machine.Count -and $Elevated) {
                foreach ($l in $machine) {
                    try {
                        $sc = $wsh.CreateShortcut($l)
                        $a = ($sc.Arguments -replace '\s*--remote-debugging-port=\d+', '' -replace '\s*--remote-allow-origins=\*', '').Trim()
                        if (-not $Remove) { $a = ($a + ' ' + $newArgs).Trim() }
                        $sc.Arguments = $a
                        $sc.Save()
                        $done += [pscustomobject]@{ path = $l; ok = $true; args = $a }
                    } catch {
                        $done += [pscustomobject]@{ path = $l; ok = $false; error = $_.Exception.Message }
                    }
                }
            }

            # 端口真的应用上去了才落盘（注入器/托盘都从 state.json 的 debugPort 读端口）。
            # 提权子进程不写：提权后 LOCALAPPDATA 可能不是同一个用户目录，由父进程统一写。
            $applied = @($done | Where-Object { $_.ok })
            if (-not $Remove -and -not $Elevated -and $applied.Count) {
                try { Set-StateDebugPort -DebugPort $portNum } catch {}
            }

            return [ordered]@{
                ok        = $true
                action    = $(if ($Remove) { 'remove' } else { 'add' })
                elevation = $elevation
                results   = @($done)
            }
        }

        'autostart' {
            if ($Enable) {
                $cmd = Install-InjectorAutostart -PatcherRoot $PatcherRoot
                return [ordered]@{ ok = $true; enabled = $true; command = $cmd }
            }
            $removed = Remove-InjectorAutostart
            return [ordered]@{ ok = $true; enabled = $false; removed = $removed }
        }

        'injector-start' {
            $vbs = Join-Path $PatcherRoot "runtime\bsb-injector-hidden.vbs"
            if (-not (Test-Path $vbs)) { throw "missing $vbs" }
            Start-Process -FilePath 'wscript.exe' -ArgumentList "`"$vbs`"" -WindowStyle Hidden
            Start-Sleep -Seconds 2
            return [ordered]@{ ok = $true; count = @(Get-InjectorProcs).Count }
        }

        'injector-stop' {
            $procs = @(Get-InjectorProcs)
            foreach ($p in $procs) { try { Stop-Process -Id $p.ProcessId -Force -ErrorAction Stop } catch {} }
            Start-Sleep -Milliseconds 400
            return [ordered]@{ ok = $true; stopped = $procs.Count; count = @(Get-InjectorProcs).Count }
        }

        'patch' {
            $r = Invoke-Script -Script "patch.ps1"
            if (-not $r.ok -and -not (Test-IsAdmin) -and ($r.output -match 'admin|Access is denied|拒绝访问|Cannot write')) {
                $r2 = Invoke-Elevated -ChildArgs @('-Action', 'run-script', '-Path', 'patch.ps1')
                if ($r2 -is [hashtable] -or $r2 -is [System.Management.Automation.PSCustomObject]) {
                    $r2 | Add-Member -NotePropertyName elevation -NotePropertyValue 'requested' -Force
                }
                return $r2
            }
            return $r
        }

        'update-plugin' {
            $scriptArgs = @()
            switch ($Source) {
                'repo' { $scriptArgs = @('-PayloadDir', (Join-Path $PatcherRoot 'payload'), '-Force') }
                'folder' {
                    if (-not $Path -or -not (Test-Path $Path)) { throw "folder not found: $Path" }
                    $scriptArgs = @('-PayloadDir', $Path, '-Force')
                }
                'zip' {
                    if (-not $Path -or -not (Test-Path $Path)) { throw "zip not found: $Path" }
                    $scriptArgs = @('-ZipPath', $Path, '-Force')
                }
                default { throw "unknown source: $Source" }
            }
            return Invoke-Script -Script "update-plugin.ps1" -ScriptArgs $scriptArgs
        }

        'plugin-check' {
            # 只检查是否有新版本；update-plugin.ps1 的退出码 10 = 有新版。结果写进 update.json。
            $r = Invoke-Script -Script "update-plugin.ps1" -ScriptArgs @('-Check')
            $upd = Join-Path $StateRoot "update.json"
            $info = [ordered]@{ current = $null; latest = $null; lastCheck = $null; lastResult = $null }
            if (Test-Path $upd) {
                try {
                    $u = Get-Content $upd -Raw -Encoding UTF8 | ConvertFrom-Json
                    $info.lastCheck = $u.lastCheck
                    $info.lastResult = $u.lastResult
                    $info.latest = $u.latestVersion
                } catch {}
            }
            $cur = Get-PayloadInfo
            $info.current = $cur.runtimeVersion
            $hasNew = $false
            try { $hasNew = (Compare-Version $info.latest $info.current) -gt 0 } catch {}
            return [ordered]@{ ok = $true; hasUpdate = $hasNew; info = $info; output = $r.output }
        }

        'plugin-auto' {
            # 自动更新：走 update.json 里的更新源，有新版本就装（安装器/托盘都调它）
            $r = Invoke-Script -Script "update-plugin.ps1" -ScriptArgs @('-Auto')
            $upd = Join-Path $StateRoot "update.json"
            $result = $null
            if (Test-Path $upd) {
                try { $result = (Get-Content $upd -Raw -Encoding UTF8 | ConvertFrom-Json).lastResult } catch {}
            }
            $cur = Get-PayloadInfo
            return [ordered]@{ ok = $r.ok; exitCode = $r.exitCode; result = $result; version = $cur.runtimeVersion; output = $r.output }
        }

        'client-scan' {
            # 全量扫描：返回所有候选根目录 + 当前采用的那个。
            # state.json 里记录的位置和扫描结果不一致（含被写坏/失效）时，写回第一个有效项（自愈）。
            $all = @(Find-BilibiliInstalls)
            $current = (Get-ClientInfo).installRoot
            $recorded = $null
            if (Test-Path $StatePath) {
                try { $recorded = (Get-Content $StatePath -Raw -Encoding UTF8 | ConvertFrom-Json).installRoot } catch {}
            }
            $persisted = $false
            if ($all.Count -gt 0 -and $recorded -ne $all[0]) {
                try {
                    # Invoke-Action 只声明了 -Action；$Path 通过动态作用域传给 client-set 分支
                    $Path = $all[0]
                    $r = Invoke-Action -Action 'client-set'
                    if ($r.ok) { $current = $all[0]; $persisted = $true }
                } catch {}
            }
            return [ordered]@{
                ok        = $true
                current   = $current
                persisted = $persisted
                found     = @($all)
                candidates = @($all | ForEach-Object {
                        [ordered]@{ root = $_; isCurrent = ($_ -eq $current) }
                    })
            }
        }

        'client-set' {
            # 手动指定客户端位置：校验 + 写入 state.json
            if (-not $Path -or -not (Test-Path $Path)) { throw "路径不存在: $Path" }
            $root = (Resolve-Path $Path).Path
            if (-not (Test-Path (Join-Path $root "resources\app.asar"))) {
                throw "该目录下没有 resources\app.asar，不是客户端安装根目录"
            }
            $exe = Get-ChildItem $root -Filter "*.exe" -File -ErrorAction SilentlyContinue |
                Where-Object { $_.Name -match "bili|哔哩" -and $_.Name -notmatch "uninstall|卸载|elevate" } |
                Select-Object -First 1
            if (-not $exe) { throw "根目录里找不到客户端 exe" }

            $st = [ordered]@{ mode = "cdp-runtime" }
            if (Test-Path $StatePath) {
                try {
                    $old = Get-Content $StatePath -Raw -Encoding UTF8 | ConvertFrom-Json
                    foreach ($prop in $old.PSObject.Properties) { $st[$prop.Name] = $prop.Value }
                } catch {}
            }
            $st.installRoot = $root
            $st.exePath = $exe.FullName
            $st.lastConfiguredAt = (Get-Date).ToString('o')
            [System.IO.File]::WriteAllText($StatePath, ($st | ConvertTo-Json -Depth 6), (New-Object System.Text.UTF8Encoding $false))
            return [ordered]@{ ok = $true; installRoot = $root; exePath = $exe.FullName }
        }

        'run-script' {
            # only ever reached from an elevated re-entry; keep the surface tiny
            $allowed = @('patch.ps1')
            if ($allowed -notcontains $Path) { throw "script not allowed: $Path" }
            return Invoke-Script -Script $Path
        }

        'config-save' {
            if (-not $Path -or -not (Test-Path $Path)) { throw "config file not found: $Path" }
            $cfg = Get-Content $Path -Raw -Encoding UTF8 | ConvertFrom-Json
            $target = Join-Path $StateRoot "bsb-config.json"
            [System.IO.File]::WriteAllText($target, ($cfg | ConvertTo-Json -Depth 6), (New-Object System.Text.UTF8Encoding $false))

            # the app has no CDP client; the injector owns the page connections and
            # picks this command up on its next poll
            $cmdFile = Join-Path $StateRoot "command.json"
            $payload = [ordered]@{
                id     = [guid]::NewGuid().ToString('N')
                cmd    = 'push-config'
                config = $cfg
                at     = (Get-Date).ToString('o')
            }
            [System.IO.File]::WriteAllText($cmdFile, ($payload | ConvertTo-Json -Depth 6 -Compress), (New-Object System.Text.UTF8Encoding $false))

            $running = @(Get-InjectorProcs).Count -gt 0
            return [ordered]@{ ok = $true; configPath = $target; queued = $running; injectorRunning = $running }
        }

        'pick-path' {
            Add-Type -AssemblyName System.Windows.Forms | Out-Null
            $owner = New-Object System.Windows.Forms.Form
            $owner.TopMost = $true
            $owner.ShowInTaskbar = $false
            $owner.WindowState = 'Minimized'
            $owner.Opacity = 0
            $owner.Show()
            try {
                if ($Which -eq 'zip') {
                    $dlg = New-Object System.Windows.Forms.OpenFileDialog
                    $dlg.Title = '选择插件包 (zip)'
                    $dlg.Filter = 'Payload zip (*.zip)|*.zip|所有文件|*.*'
                    $dlg.CheckFileExists = $true
                    $res = $dlg.ShowDialog($owner)
                    if ($res -ne [System.Windows.Forms.DialogResult]::OK) {
                        return [ordered]@{ ok = $true; cancelled = $true; path = $null }
                    }
                    return [ordered]@{ ok = $true; cancelled = $false; path = $dlg.FileName }
                }
                $dlg = New-Object System.Windows.Forms.FolderBrowserDialog
                $dlg.Description = '选择插件包目录（应包含 manifest.json）'
                $dlg.ShowNewFolderButton = $false
                $res = $dlg.ShowDialog($owner)
                if ($res -ne [System.Windows.Forms.DialogResult]::OK) {
                    return [ordered]@{ ok = $true; cancelled = $true; path = $null }
                }
                return [ordered]@{ ok = $true; cancelled = $false; path = $dlg.SelectedPath }
            } finally {
                $owner.Close()
                $owner.Dispose()
            }
        }

        'open-path' {
            $map = @{
                project = $PatcherRoot
                logs    = (Join-Path $StateRoot "logs")
                payload = (Join-Path $PatcherRoot "payload")
                state   = $StateRoot
            }
            $p = $map[$Which]
            if (-not $p) { throw "unknown path: $Which" }
            if (-not (Test-Path $p)) { throw "not found: $p" }
            Start-Process -FilePath 'explorer.exe' -ArgumentList "`"$p`""
            return [ordered]@{ ok = $true; path = $p }
        }

        'diagnostics' {
            return [ordered]@{ ok = $true; text = (Build-Diagnostics) }
        }

        default { throw "unhandled action: $Action" }
    }
}

try {
    $result = Invoke-Action -Action $Action
} catch {
    # 提权子进程只能通过 -OutFile 把结果交回来：失败时也要写一份 JSON，
    # 否则父进程的 Invoke-Elevated 只会报「elevated run produced no result」，真实错误全丢。
    if ($OutFile) {
        $err = [ordered]@{ ok = $false; error = $_.Exception.Message } | ConvertTo-Json -Depth 8 -Compress
        try { [System.IO.File]::WriteAllText($OutFile, $err, (New-Object System.Text.UTF8Encoding $false)) } catch {}
    }
    throw
}
$json = $result | ConvertTo-Json -Depth 8 -Compress
if ($OutFile) {
    [System.IO.File]::WriteAllText($OutFile, $json, (New-Object System.Text.UTF8Encoding $false))
} else {
    $json
}
