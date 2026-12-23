# SPDX-License-Identifier: GPL-3.0-or-later
# Copyright (c) 2026 BSB PC client injector contributors
#
# Common.ps1 — 各脚本共用的基础工具（与 asar 无关，asar 相关功能已全部移除）

function Get-PatcherRoot {
    if ($PSScriptRoot) {
        return (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
    }
    return (Get-Location).Path
}

function Get-StateRoot {
    $local = $env:LOCALAPPDATA
    if (-not $local) { $local = Join-Path $HOME "AppData\Local" }
    return (Join-Path $local "bsb-client-patcher")
}

function Get-StoredDebugPort {
    <#
      .SYNOPSIS
        state.json 里记录的 CDP 调试端口；没有记录 / state.json 损坏时返回 0。
      .DESCRIPTION
        安装器把「启动方式」页里生效的端口写进 state.json 的 debugPort；
        更早的 state.json 只有 launcherArgs 里的 --remote-debugging-port=。
        注入器与各启动脚本都以这个值为准，调用方自己给 9222 兜底。
    #>
    [CmdletBinding()]
    param([string]$StatePath)

    if (-not $StatePath) { $StatePath = Join-Path (Get-StateRoot) "state.json" }
    if (-not (Test-Path $StatePath)) { return 0 }
    try {
        $st = Get-Content $StatePath -Raw -Encoding UTF8 | ConvertFrom-Json
    } catch {
        return 0
    }
    $port = 0
    try { $port = [int]$st.debugPort } catch { $port = 0 }
    if ($port -le 0 -and $st.launcherArgs) {
        $m = [regex]::Match([string]$st.launcherArgs, '--remote-debugging-port=(\d+)')
        if ($m.Success) { $port = [int]$m.Groups[1].Value }
    }
    if ($port -le 0 -or $port -gt 65535) { return 0 }
    return $port
}

function Find-Node {
    if ($env:MIMO_NODE -and (Test-Path $env:MIMO_NODE)) { return $env:MIMO_NODE }
    $cmd = Get-Command node -ErrorAction SilentlyContinue
    if ($cmd) { return $cmd.Source }
    return $null
}

function Compare-Version {
    <#
      .SYNOPSIS
        比较两个版本号字符串；返回 -1 / 0 / 1（"0.10.0" > "0.9.0"）。
    #>
    [CmdletBinding()]
    param([string]$Left, [string]$Right)
    $l = @(($Left -replace '[^0-9.]', '') -split '\.' | Where-Object { $_ -ne '' } | ForEach-Object { [int]$_ })
    $r = @(($Right -replace '[^0-9.]', '') -split '\.' | Where-Object { $_ -ne '' } | ForEach-Object { [int]$_ })
    for ($i = 0; $i -lt [Math]::Max($l.Count, $r.Count); $i++) {
        $a = if ($i -lt $l.Count) { $l[$i] } else { 0 }
        $b = if ($i -lt $r.Count) { $r[$i] } else { 0 }
        if ($a -ne $b) { return $(if ($a -gt $b) { 1 } else { -1 }) }
    }
    return 0
}
