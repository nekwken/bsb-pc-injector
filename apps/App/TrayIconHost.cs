// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (c) 2026 BSB PC client injector contributors
//
// TrayIconHost.cs — 自己管理 Shell_NotifyIcon 的托盘图标宿主，替换 WinForms NotifyIcon。
//
// 为什么不直接用 NotifyIcon：它只在 Visible=true 时尝试注册一次；如果那一刻任务栏
// 还没就绪（登录自启抢跑 / explorer 刚好重启），或者之后 explorer 重启，图标就永久
// 消失而进程仍然活着（用户看到的“托盘图标失效”）。这里做了四件事：
//   1. 启动时强制重新注册（先删后加），不轻信 Shell_NotifyIconGetRect 的陈旧结果；
//   2. 监听 TaskbarCreated 广播，explorer 重建后立即重新注册图标；
//   3. 后台线程 Timer 每 3 秒（不依赖 WPF Dispatcher 是否空转）用
//      Shell_NotifyIconGetRect 反查图标是否真在通知区，不在就重新添加；
//   4. 所有注册尝试与结果写 tray.log（主路径失败时退到程序目录），便于排查自启动。
// 窗口类是隐藏的顶层窗口（TaskbarCreated 广播只发给顶层窗口）。

using System.IO;
using System.Runtime.InteropServices;
using System.Windows.Threading;
using CreateParams = System.Windows.Forms.CreateParams;

namespace BsbApp;

internal sealed class TrayIconHost : System.Windows.Forms.NativeWindow, IDisposable
{
    private const int WM_USER = 0x0400;
    private const int WM_TRAY_CALLBACK = WM_USER + 1024;
    private const int WM_LBUTTONUP = 0x0202;
    private const int WM_LBUTTONDBLCLK = 0x0203;
    private const int WM_RBUTTONUP = 0x0205;
    private const int WM_CONTEXTMENU = 0x007B;

    private const uint NIM_ADD = 0;
    private const uint NIM_MODIFY = 1;
    private const uint NIM_DELETE = 2;
    private const uint NIF_MESSAGE = 0x01;
    private const uint NIF_ICON = 0x02;
    private const uint NIF_TIP = 0x04;
    private const uint NIF_INFO = 0x10;
    private const uint NIIF_INFO = 0x01;

    private const uint TRAY_ID = 1;
    private const int WATCH_INTERVAL_MS = 3000;

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct NOTIFYICONDATAW
    {
        public int cbSize;
        public IntPtr hWnd;
        public uint uID;
        public uint uFlags;
        public uint uCallbackMessage;
        public IntPtr hIcon;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 128)] public string szTip;
        public uint dwState;
        public uint dwStateMask;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 256)] public string szInfo;
        public uint uVersion;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 64)] public string szInfoTitle;
        public uint dwInfoFlags;
        public Guid guidItem;
        public IntPtr hBalloonIcon;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct NOTIFYICONIDENTIFIER
    {
        public uint cbSize;
        public IntPtr hWnd;
        public uint uID;
        public Guid guidItem;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct RECT { public int Left, Top, Right, Bottom; }

    [DllImport("shell32.dll", CharSet = CharSet.Unicode, EntryPoint = "Shell_NotifyIconW")]
    private static extern bool Shell_NotifyIcon(uint dwMessage, ref NOTIFYICONDATAW lpData);

    [DllImport("shell32.dll")]
    private static extern int Shell_NotifyIconGetRect(ref NOTIFYICONIDENTIFIER identifier, out RECT iconLocation);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern uint RegisterWindowMessage(string lpString);

    private readonly uint _taskbarCreated;
    private readonly object _sync = new object();
    private System.Drawing.Icon _icon;
    private DispatcherTimer _watch;
    private System.Threading.Timer _bgWatch;
    private string _tooltip;
    private bool _registered;
    private bool _lastCheckOk;
    private bool _disposed;
    private DateTime _lastFailureLog = DateTime.MinValue;

    public event Action Activated;
    public event Action RightClicked;

    public TrayIconHost(System.Drawing.Icon icon, string tooltip)
    {
        _icon = icon;
        _tooltip = Trim(tooltip, 127);
        _taskbarCreated = RegisterWindowMessage("TaskbarCreated");
        var cp = new CreateParams
        {
            Caption = "BSB Tray Host",
            Style = 0,
            ExStyle = 0x00000080   // WS_EX_TOOLWINDOW：不进 Alt+Tab / 任务栏
        };
        CreateHandle(cp);
        Log($"host created hwnd=0x{Handle.ToInt64():X} taskbarCreated={_taskbarCreated} pid={Environment.ProcessId}");
        // 启动时强制重新注册：Windows 登录自启时任务栏可能还没就绪，或者
        // Shell_NotifyIconGetRect 对上一会话残留的状态给出过时结果。
        var present = IsRegistered(out var hr0);
        Log($"startup probe: registered={present} hr=0x{hr0:X8}");
        RegisterIcon("startup");
        StartWatch();
    }

    private static string Trim(string s, int max) => string.IsNullOrEmpty(s) || s.Length <= max ? (s ?? "") : s.Substring(0, max);

    private NOTIFYICONDATAW NewData()
    {
        return new NOTIFYICONDATAW
        {
            cbSize = Marshal.SizeOf<NOTIFYICONDATAW>(),
            hWnd = Handle,
            uID = TRAY_ID,
            uCallbackMessage = WM_TRAY_CALLBACK,
            hIcon = _icon != null ? _icon.Handle : IntPtr.Zero,
            szTip = Trim(_tooltip, 127),
            szInfo = "",
            szInfoTitle = ""
        };
    }

    private bool IsRegistered(out int hr)
    {
        hr = unchecked((int)0x80004005);
        try
        {
            var id = new NOTIFYICONIDENTIFIER
            {
                cbSize = (uint)Marshal.SizeOf<NOTIFYICONIDENTIFIER>(),
                hWnd = Handle,
                uID = TRAY_ID,
                guidItem = Guid.Empty
            };
            hr = Shell_NotifyIconGetRect(ref id, out _);
            return hr == 0;
        }
        catch (Exception ex)
        {
            Log("GetRect exception: " + ex.Message);
            return false;
        }
    }

    /// <summary>无条件（重新）添加通知区图标。返回是否成功。</summary>
    private bool RegisterIcon(string reason)
    {
        lock (_sync)
        {
            if (_disposed || _icon == null) return false;
            try
            {
                var del = NewData();
                var delOk = Shell_NotifyIcon(NIM_DELETE, ref del);

                var data = NewData();
                data.uFlags = NIF_MESSAGE | NIF_ICON | NIF_TIP;
                var ok = Shell_NotifyIcon(NIM_ADD, ref data);
                if (!ok)
                {
                    // 有些 explorer 版本在刚就绪时对 NIM_ADD 返回 false（错误码常为 0），
                    // 稍后重试或走 MODIFY 即可恢复。
                    var mod = NewData();
                    mod.uFlags = NIF_MESSAGE | NIF_ICON | NIF_TIP;
                    ok = Shell_NotifyIcon(NIM_MODIFY, ref mod);
                }
                var err = Marshal.GetLastWin32Error();
                var nowRegistered = IsRegistered(out var hr);
                var hIcon = _icon != null ? _icon.Handle : IntPtr.Zero;
                if (ok || nowRegistered)
                    Log($"tray icon registered ({reason}) add={ok} delete={delOk} err={err} probeHr=0x{hr:X8} hIcon=0x{hIcon.ToInt64():X}");
                else if (now - _lastFailureLog > TimeSpan.FromSeconds(20))
                {
                    _lastFailureLog = now;
                    Log($"tray icon register FAILED ({reason}) err={err} probeHr=0x{hr:X8} hIcon=0x{hIcon.ToInt64():X} cbSize={data.cbSize} hwnd=0x{Handle.ToInt64():X}");
                }
                _registered = ok || nowRegistered;
                _lastCheckOk = nowRegistered;
                return _registered;
            }
            catch (Exception ex)
            {
                Log("tray register exception: " + ex.Message);
                return false;
            }
        }
    }

    private DateTime now => DateTime.Now;

    private void StartWatch()
    {
        // 主看门狗：后台线程 Timer，不依赖 WPF Dispatcher 调度。
        try
        {
            _bgWatch = new System.Threading.Timer(_ => Watchdog("bg"), null, WATCH_INTERVAL_MS, WATCH_INTERVAL_MS);
        }
        catch (Exception ex) { Log("bg watchdog start failed: " + ex.Message); }
        // 兼容保留：DispatcherTimer 也跑一份（幂等，重复检查无副作用）。
        try
        {
            var dispatcher = System.Windows.Application.Current?.Dispatcher ?? Dispatcher.CurrentDispatcher;
            _watch = new DispatcherTimer(DispatcherPriority.Background, dispatcher)
            {
                Interval = TimeSpan.FromMilliseconds(WATCH_INTERVAL_MS)
            };
            _watch.Tick += (_, _) => Watchdog("ui");
            _watch.Start();
        }
        catch (Exception ex) { Log("tray watchdog start failed: " + ex.Message); }
    }

    private void Watchdog(string source)
    {
        lock (_sync)
        {
            if (_disposed) return;
            try
            {
                var ok = IsRegistered(out var hr);
                if (!ok)
                {
                    if (_registered || _lastCheckOk)
                        Log($"tray icon missing (source={source}) -> re-registering");
                    _registered = false;
                    var added = RegisterIcon("watchdog:" + source);
                    if (added) _lastCheckOk = IsRegistered(out _);
                }
                else
                {
                    if (!_lastCheckOk)
                        Log($"tray icon present again (source={source})");
                    _registered = true;
                    _lastCheckOk = true;
                }
            }
            catch (Exception ex) { Log("tray watchdog exception: " + ex.Message); }
        }
    }

    protected override void WndProc(ref System.Windows.Forms.Message m)
    {
        if (_taskbarCreated != 0 && (uint)m.Msg == _taskbarCreated)
        {
            // explorer.exe 刚重启：旧图标已随旧任务栏消失，立即重新添加。
            Log("TaskbarCreated received -> re-add tray icon");
            _registered = false;
            RegisterIcon("TaskbarCreated");
            return;
        }
        if (m.Msg == WM_TRAY_CALLBACK)
        {
            var ev = (int)(m.LParam.ToInt64() & 0xFFFF);
            if (ev == WM_LBUTTONUP || ev == WM_LBUTTONDBLCLK)
            {
                try { Activated?.Invoke(); } catch (Exception ex) { Log("Activated handler: " + ex.Message); }
            }
            else if (ev == WM_RBUTTONUP || ev == WM_CONTEXTMENU)
            {
                try { RightClicked?.Invoke(); } catch (Exception ex) { Log("RightClicked handler: " + ex.Message); }
            }
            return;
        }
        base.WndProc(ref m);
    }

    public void SetTooltip(string text)
    {
        _tooltip = Trim(text, 127);
        if (_disposed) return;
        lock (_sync)
        {
            try
            {
                var data = NewData();
                data.uFlags = NIF_TIP;
                var ok = Shell_NotifyIcon(NIM_MODIFY, ref data);
                // MODIFY 失败说明图标可能已不在：下一轮 Watchdog 会补加。
                if (!ok) _lastCheckOk = false;
            }
            catch { }
        }
    }

    public void ShowBalloon(string title, string text)
    {
        if (_disposed) return;
        try
        {
            lock (_sync)
            {
                if (!IsRegistered(out _)) RegisterIcon("balloon");
                var data = NewData();
                data.uFlags = NIF_INFO;
                data.szInfo = Trim(text, 255);
                data.szInfoTitle = Trim(title, 63);
                data.dwInfoFlags = NIIF_INFO;
                data.uVersion = 6000;
                Shell_NotifyIcon(NIM_MODIFY, ref data);
            }
        }
        catch (Exception ex) { Log("balloon failed: " + ex.Message); }
    }

    public void Dispose()
    {
        if (_disposed) return;
        _disposed = true;
        lock (_sync)
        {
            try { _watch?.Stop(); } catch { }
            try { _bgWatch?.Dispose(); } catch { }
            try
            {
                if (Handle != IntPtr.Zero)
                {
                    var data = NewData();
                    Shell_NotifyIcon(NIM_DELETE, ref data);
                }
            }
            catch { }
            try { _icon?.Dispose(); } catch { }
            try { DestroyHandle(); } catch { }
            _registered = false;
        }
    }

    private static void Log(string message)
    {
        var line = $"[{DateTime.Now:yyyy-MM-dd HH:mm:ss}] {message}{Environment.NewLine}";
        var localAppData = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
        var dir = Path.Combine(localAppData, "bsb-client-patcher", "logs");
        var err = TryLog(Path.Combine(dir, "tray.log"), line);
        if (err == null) return;
        // 主日志目录写不进去时退到程序目录，否则出问题时没有任何线索。
        try
        {
            var exeDir = Path.GetDirectoryName(Environment.ProcessPath);
            if (!string.IsNullOrEmpty(exeDir))
                TryLog(Path.Combine(exeDir, "tray.log"), line +
                    $"[diag] main tray.log write failed: {err}; LocalAppData={localAppData}; LOCALAPPDATA={Environment.GetEnvironmentVariable("LOCALAPPDATA")}; target={Path.Combine(dir, "tray.log")}; user={Environment.UserName}{Environment.NewLine}");
        }
        catch { }
    }

    private static string TryLog(string path, string line)
    {
        try
        {
            Directory.CreateDirectory(Path.GetDirectoryName(path));
            File.AppendAllText(path, line);
            return null;
        }
        catch (Exception ex) { return ex.GetType().Name + ": " + ex.Message; }
    }
}
