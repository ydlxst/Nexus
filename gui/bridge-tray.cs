// bridge-tray.cs - 连通桥极简托盘常驻程序（.NET Framework 4.x WinForms）
// 编译：C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe /target:winexe /optimize+ /win32icon:bridge.ico /out:bridge-tray.exe bridge-tray.cs
// 入口：C:\Nexus\gui.cmd。默认启动后驻留托盘并拉起一次设置窗口；--tray-only 只驻留托盘。
// 托盘「关闭」只停 bridge.js（以及若存在的 supervise.ps1 进程 / 计划任务），绝不触碰 QQ.exe。
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.IO;
using System.Management;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows.Forms;

[assembly: System.Reflection.AssemblyTitle("Nexus 托盘")]
[assembly: System.Reflection.AssemblyProduct("Bridge Tray")]

internal static class Native
{
    [DllImport("kernel32.dll", SetLastError = true)] public static extern bool AttachConsole(uint pid);
    [DllImport("kernel32.dll", SetLastError = true)] public static extern bool FreeConsole();
    [DllImport("kernel32.dll")] public static extern bool SetConsoleCtrlHandler(IntPtr handler, bool add);
    [DllImport("kernel32.dll")] public static extern bool GenerateConsoleCtrlEvent(uint evt, uint group);
    [DllImport("user32.dll")] public static extern bool DestroyIcon(IntPtr hIcon);
    [DllImport("kernel32.dll")] public static extern bool SetProcessWorkingSetSize(IntPtr h, IntPtr min, IntPtr max);

    // 发送 Ctrl+C（node 映射为 SIGINT）。Ctrl+Break 无法被 SetConsoleCtrlHandler 屏蔽，会连带结束本进程，所以用 Ctrl+C。
    public static bool SendCtrlC(uint pid)
    {
        FreeConsole();
        if (!AttachConsole(pid)) return false;
        SetConsoleCtrlHandler(IntPtr.Zero, true);
        bool ok = GenerateConsoleCtrlEvent(0, 0);
        Thread.Sleep(200);
        FreeConsole();
        SetConsoleCtrlHandler(IntPtr.Zero, false);
        return ok;
    }
}


internal static class AutoClean
{
    public static string StatePath(string root) { return Path.Combine(root, "bridge\\state\\auto-clean.json"); }

    private static string ReadAll(string file)
    {
        using (FileStream fs = new FileStream(file, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete))
        using (StreamReader sr = new StreamReader(fs, Encoding.UTF8, true)) return sr.ReadToEnd();
    }

    private static void WriteAtomic(string file, string text)
    {
        string tmp = file + ".tray.tmp";
        File.WriteAllText(tmp, text, new UTF8Encoding(false));
        try { if (File.Exists(file)) File.Replace(tmp, file, null); else File.Move(tmp, file); }
        catch { File.Copy(tmp, file, true); try { File.Delete(tmp); } catch { } }
    }

    private static string Field(string json, string name)
    {
        var m = System.Text.RegularExpressions.Regex.Match(json, "\"" + name + "\"\\s*:\\s*(\"(?<s>[^\"]*)\"|(?<v>[^,}\\s]+))");
        if (!m.Success) return null;
        return m.Groups["s"].Success ? m.Groups["s"].Value : m.Groups["v"].Value;
    }

    // 只做日历比对；到期才返回 true。文件不存在时初始化为今天，不清理。
    public static bool IsDue(string root, DateTime today, out string reason)
    {
        string file = StatePath(root);
        string todayStr = today.ToString("yyyy-MM-dd");
        if (!File.Exists(file))
        {
            try
            {
                Directory.CreateDirectory(Path.GetDirectoryName(file));
                WriteAtomic(file, "{\r\n  \"enabled\": true,\r\n  \"intervalDays\": 7,\r\n  \"lastCleanDate\": \"" + todayStr + "\"\r\n}\r\n");
            }
            catch { }
            reason = "initialized"; return false;
        }
        string json;
        try { json = ReadAll(file); } catch { reason = "unreadable"; return false; }
        string en = Field(json, "enabled");
        if (en != null && en.Trim().ToLowerInvariant() == "false") { reason = "disabled"; return false; }
        int interval = 7;
        string iv = Field(json, "intervalDays");
        int parsed;
        if (iv != null && int.TryParse(iv.Trim(), out parsed) && parsed > 0) interval = parsed;
        string lastStr = Field(json, "lastCleanDate");
        DateTime last;
        if (lastStr == null || !DateTime.TryParseExact(lastStr.Trim(), "yyyy-MM-dd", System.Globalization.CultureInfo.InvariantCulture, System.Globalization.DateTimeStyles.None, out last))
        {
            reason = "no valid lastCleanDate"; return true;
        }
        int days = (int)(today.Date - last.Date).TotalDays;
        reason = days + "/" + interval + " days";
        return days >= interval;
    }

    private static int cleanerPid;
    public static bool LaunchCleaner(string root)
    {
        try
        {
            if (cleanerPid != 0) { try { Process p0 = Process.GetProcessById(cleanerPid); if (!p0.HasExited) return false; } catch { } }
            string node = Path.Combine(root, "runtime\\node.exe");
            if (!File.Exists(node)) node = "node";
            string script = Path.Combine(root, "gui\\clean-cache.js");
            if (!File.Exists(script)) return false;
            ProcessStartInfo psi = new ProcessStartInfo(node, "\"" + script + "\" --root \"" + root + "\"");
            psi.UseShellExecute = false;
            psi.CreateNoWindow = true;
            psi.WorkingDirectory = root;
            Process p = Process.Start(psi);
            cleanerPid = p.Id;
            return true;
        }
        catch { return false; }
    }

    public static string Check(string root, DateTime today, bool launch)
    {
        string reason;
        bool due = IsDue(root, today, out reason);
        if (!due) return "skip (" + reason + ")";
        if (!launch) return "due (" + reason + ")";
        return (LaunchCleaner(root) ? "due, cleaner launched" : "due, cleaner not launched") + " (" + reason + ")";
    }
}

internal static class Program
{
    [STAThread]
    private static void Main(string[] args)
    {
        bool trayOnly = false;
        string cleanRoot = null; string cleanToday = null; bool cleanCheck = false; bool cleanDry = false;
        for (int i = 0; i < args.Length; i++)
        {
            string a = args[i];
            if (string.Equals(a, "--tray-only", StringComparison.OrdinalIgnoreCase)) trayOnly = true;
            else if (string.Equals(a, "--clean-check", StringComparison.OrdinalIgnoreCase)) cleanCheck = true;
            else if (string.Equals(a, "--clean-dry", StringComparison.OrdinalIgnoreCase)) { cleanCheck = true; cleanDry = true; }
            else if (string.Equals(a, "--root", StringComparison.OrdinalIgnoreCase) && i + 1 < args.Length) cleanRoot = args[++i];
            else if (string.Equals(a, "--today", StringComparison.OrdinalIgnoreCase) && i + 1 < args.Length) cleanToday = args[++i];
        }
        bool ensureCheck = false, bridgeStatus = false;
        foreach (string a0 in args)
        {
            if (string.Equals(a0, "--ensure-bridge", StringComparison.OrdinalIgnoreCase)) ensureCheck = true;
            if (string.Equals(a0, "--bridge-status", StringComparison.OrdinalIgnoreCase)) bridgeStatus = true;
        }
        if (ensureCheck || bridgeStatus)
        {
            string rr = cleanRoot ?? Directory.GetParent(AppDomain.CurrentDomain.BaseDirectory.TrimEnd('\\')).FullName;
            string line;
            if (bridgeStatus)
            {
                List<int> ids = BridgeProc.Find(rr);
                line = "bridge processes: " + (ids.Count == 0 ? "none" : string.Join(",", ids.ConvertAll(delegate(int i) { return i.ToString(); }).ToArray()));
                foreach (int id in ids) line += " [cwd=" + (ProcCwd.Get(id) ?? "?") + "]";
            }
            else line = BridgeProc.Ensure(rr);
            try { File.AppendAllText(Path.Combine(rr, "bridge-ensure-result.txt"), line + "\r\n"); } catch { }
            return;
        }
        if (args.Length > 0 && string.Equals(args[0], "--schedule-test", StringComparison.OrdinalIgnoreCase))
        {
            DateTime now = TrayContext.BeijingNow();
            if (cleanToday != null) DateTime.TryParse(cleanToday, System.Globalization.CultureInfo.InvariantCulture, System.Globalization.DateTimeStyles.None, out now);
            long ms = TrayContext.MsUntilNext8(now, now.Hour < 8);
            string line = "beijing now " + now.ToString("yyyy-MM-dd HH:mm:ss") + ", next check at " + now.AddMilliseconds(ms).ToString("yyyy-MM-dd HH:mm:ss") + " (UTC+8), interval " + ms + " ms";
            try { File.WriteAllText(Path.Combine(cleanRoot ?? Path.GetTempPath(), "schedule-test-result.txt"), line + "\r\n"); } catch { }
            return;
        }
        if (cleanCheck)
        {
            string r = cleanRoot ?? Directory.GetParent(AppDomain.CurrentDomain.BaseDirectory.TrimEnd('\\')).FullName;
            DateTime t = DateTimeOffset.UtcNow.ToOffset(TimeSpan.FromHours(8)).Date;
            if (cleanToday != null) DateTime.TryParseExact(cleanToday, "yyyy-MM-dd", System.Globalization.CultureInfo.InvariantCulture, System.Globalization.DateTimeStyles.None, out t);
            string res = AutoClean.Check(r, t, !cleanDry);
            try { File.AppendAllText(Path.Combine(r, "clean-check-result.txt"), res + "\r\n"); } catch { }
            if (!cleanDry && res.StartsWith("due, cleaner launched")) Thread.Sleep(4000);
            return;
        }

        bool created;
        Mutex mutex;
        try { mutex = new Mutex(true, "Local\\BridgeGuiTrayHost", out created); }
        catch (AbandonedMutexException ex) { mutex = (Mutex)ex.Mutex ?? new Mutex(true, "Local\\BridgeGuiTrayHost", out created); created = true; }
        if (!created)
        {
            for (int i = 0; i < 30; i++)
            {
                try { using (EventWaitHandle ev = EventWaitHandle.OpenExisting("Local\\BridgeGuiTrayWake")) { ev.Set(); } break; }
                catch (WaitHandleCannotBeOpenedException) { Thread.Sleep(100); }
            }
            return;
        }
        using (mutex)
        using (EventWaitHandle wake = new EventWaitHandle(false, EventResetMode.AutoReset, "Local\\BridgeGuiTrayWake"))
        {
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);
            Application.Run(new TrayContext(wake, !trayOnly));
        }
    }
}

internal static class ProcCwd
{
    [StructLayout(LayoutKind.Sequential)]
    private struct PROCESS_BASIC_INFORMATION
    {
        public IntPtr Reserved1;
        public IntPtr PebBaseAddress;
        public IntPtr Reserved2_0;
        public IntPtr Reserved2_1;
        public IntPtr UniqueProcessId;
        public IntPtr Reserved3;
    }
    [DllImport("ntdll.dll")]
    private static extern int NtQueryInformationProcess(IntPtr h, int cls, ref PROCESS_BASIC_INFORMATION pbi, int len, out int ret);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool ReadProcessMemory(IntPtr h, IntPtr addr, byte[] buf, int size, out IntPtr read);
    [DllImport("kernel32.dll")]
    private static extern bool CloseHandle(IntPtr h);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool IsWow64Process(IntPtr h, out bool wow);

    private static bool Read(IntPtr h, IntPtr addr, byte[] buf) { IntPtr n; return ReadProcessMemory(h, addr, buf, buf.Length, out n); }

    public static string Get(int pid)
    {
        IntPtr h = OpenProcess(0x0400 | 0x0010, false, pid);
        if (h == IntPtr.Zero) return null;
        try
        {
            bool wow;
            if (IsWow64Process(h, out wow) && wow) return null;
            PROCESS_BASIC_INFORMATION pbi = new PROCESS_BASIC_INFORMATION();
            int ret;
            if (NtQueryInformationProcess(h, 0, ref pbi, Marshal.SizeOf(typeof(PROCESS_BASIC_INFORMATION)), out ret) != 0) return null;
            byte[] ptr = new byte[8];
            if (!Read(h, IntPtr.Add(pbi.PebBaseAddress, 0x20), ptr)) return null;
            IntPtr pp = (IntPtr)BitConverter.ToInt64(ptr, 0);
            byte[] us = new byte[16];
            if (!Read(h, IntPtr.Add(pp, 0x38), us)) return null;
            ushort len = BitConverter.ToUInt16(us, 0);
            IntPtr buf = (IntPtr)BitConverter.ToInt64(us, 8);
            if (len == 0 || buf == IntPtr.Zero) return null;
            byte[] chars = new byte[len];
            if (!Read(h, buf, chars)) return null;
            return Encoding.Unicode.GetString(chars);
        }
        catch { return null; }
        finally { CloseHandle(h); }
    }
}

// 桥进程的查找与按需启动（与 start.ps1 的 Start-Bridge 相同方式），只针对本 root，不碰 QQ
internal static class BridgeProc
{
    private static string NormDir(string p)
    {
        try { return Path.GetFullPath(p).TrimEnd('\\').ToLowerInvariant(); } catch { return (p ?? "").TrimEnd('\\').ToLowerInvariant(); }
    }

    public static List<int> Find(string root)
    {
        List<int> ids = new List<int>();
        string bridgeDir = Path.Combine(root, "bridge");
        string full = NormDir(Path.Combine(bridgeDir, "src\\bridge.js"));
        string bridgeDirN = NormDir(bridgeDir);
        try
        {
            using (ManagementObjectSearcher s = new ManagementObjectSearcher("SELECT ProcessId, Name, CommandLine FROM Win32_Process WHERE Name='node.exe'"))
            foreach (ManagementObject mo in s.Get())
            {
                string cmd = Convert.ToString(mo["CommandLine"]) ?? "";
                int pid = Convert.ToInt32(mo["ProcessId"]);
                mo.Dispose();
                if (cmd.IndexOf("bridge.js", StringComparison.OrdinalIgnoreCase) < 0) continue;
                string cmdN = cmd.Replace('/', '\\').ToLowerInvariant();
                if (cmdN.IndexOf(full, StringComparison.Ordinal) >= 0) { ids.Add(pid); continue; }
                if (System.Text.RegularExpressions.Regex.IsMatch(cmd, "(^|[\\s\"\\\\/])src[\\\\/]bridge\\.js", System.Text.RegularExpressions.RegexOptions.IgnoreCase))
                {
                    string cwd = ProcCwd.Get(pid);
                    if (cwd != null && NormDir(cwd) == bridgeDirN) ids.Add(pid);
                }
            }
        }
        catch { }
        return ids;
    }

    public static string Ensure(string root)
    {
        List<int> ids = Find(root);
        if (ids.Count > 0) return "bridge already running (pid " + ids[0] + ")";
        if (!File.Exists(Path.Combine(root, "bridge\\src\\bridge.js"))) return "bridge.js not found";
        string node = Path.Combine(root, "runtime\\node.exe");
        if (!File.Exists(node)) node = "node";
        try
        {
            ProcessStartInfo psi = new ProcessStartInfo(node, "src/bridge.js");
            psi.WorkingDirectory = Path.Combine(root, "bridge");
            psi.UseShellExecute = false;
            psi.CreateNoWindow = true;
            psi.WindowStyle = ProcessWindowStyle.Hidden;
            Process p = Process.Start(psi);
            return "bridge started (pid " + p.Id + ")";
        }
        catch (Exception ex) { return "bridge start failed: " + ex.Message; }
    }
}

internal sealed class TrayContext : ApplicationContext
{
    private readonly string root;
    private readonly string guiDir;
    private readonly NotifyIcon tray;
    private readonly Icon icon;
    private readonly IntPtr iconHandle;
    private readonly EventWaitHandle wake;
    private readonly Control marshal;
    private readonly Thread wakeThread;
    private volatile bool exiting;

    public TrayContext(EventWaitHandle wakeEvent, bool openPanel)
    {
        wake = wakeEvent;
        guiDir = AppDomain.CurrentDomain.BaseDirectory.TrimEnd('\\');
        root = Directory.GetParent(guiDir).FullName;

        marshal = new Control();
        IntPtr force = marshal.Handle;

        icon = CreateIcon(out iconHandle);
        ContextMenuStrip menu = new ContextMenuStrip();
        ToolStripMenuItem miSettings = new ToolStripMenuItem("设置");
        miSettings.Font = new Font(miSettings.Font, FontStyle.Bold);
        ToolStripMenuItem miClose = new ToolStripMenuItem("关闭");
        miSettings.Click += delegate { OpenSettings(); };
        miClose.Click += delegate { CloseBridge(); };
        menu.Items.Add(miSettings);
        menu.Items.Add(new ToolStripSeparator());
        menu.Items.Add(miClose);

        tray = new NotifyIcon();
        tray.Icon = icon;
        tray.Text = "Nexus";
        tray.ContextMenuStrip = menu;
        tray.MouseClick += delegate(object sender, MouseEventArgs e) { if (e.Button == MouseButtons.Left) OpenSettingsThrottled(); };
        tray.DoubleClick += delegate { OpenSettingsThrottled(); };
        tray.Visible = true;

        wakeThread = new Thread(WakeLoop);
        wakeThread.IsBackground = true;
        wakeThread.Start();

        ThreadPool.QueueUserWorkItem(delegate { try { BridgeProc.Ensure(root); } catch { } });
        if (openPanel) marshal.BeginInvoke((MethodInvoker)delegate { OpenSettings(); });
        marshal.BeginInvoke((MethodInvoker)delegate { TrimMemory(); });

        cleanTimer = new System.Windows.Forms.Timer();
        cleanTimer.Tick += delegate { OnCleanTimer(); };
        // 启动时按北京时间核对一次，并记下今天已核对；当天不再重复，下一次预约到明天 08:00（北京时间）
        lastCheckedDate = BeijingToday();
        ThreadPool.QueueUserWorkItem(delegate { RunCleanCheck(); });
        ScheduleNext8();
        try { Microsoft.Win32.SystemEvents.PowerModeChanged += OnPowerModeChanged; } catch { }
    }

    public static DateTime BeijingNow() { return DateTimeOffset.UtcNow.ToOffset(TimeSpan.FromHours(8)).DateTime; }
    public static string BeijingToday() { return BeijingNow().ToString("yyyy-MM-dd"); }

    public static long MsUntilNext8(DateTime bjNow, bool forceTomorrow)
    {
        DateTime next = bjNow.Date.AddHours(8);
        if (forceTomorrow || next <= bjNow) next = next.AddDays(1);
        long ms = (long)(next - bjNow).TotalMilliseconds;
        if (ms < 1000) ms = 1000;
        if (ms > int.MaxValue) ms = int.MaxValue;
        return ms;
    }

    private void ScheduleNext8()
    {
        try
        {
            cleanTimer.Stop();
            bool startedToday = lastCheckedDate == BeijingToday();
            cleanTimer.Interval = (int)MsUntilNext8(BeijingNow(), startedToday && BeijingNow().Hour < 8);
            cleanTimer.Start();
        }
        catch { }
    }

    private void CheckIfNewDay()
    {
        string today = BeijingToday();
        if (lastCheckedDate == today) return;
        lastCheckedDate = today;
        ThreadPool.QueueUserWorkItem(delegate { RunCleanCheck(); });
    }

    private void OnCleanTimer()
    {
        cleanTimer.Stop();
        CheckIfNewDay();
        ScheduleNext8();
    }

    private void OnPowerModeChanged(object sender, Microsoft.Win32.PowerModeChangedEventArgs e)
    {
        if (e.Mode != Microsoft.Win32.PowerModes.Resume) return;
        try
        {
            marshal.BeginInvoke((MethodInvoker)delegate
            {
                DateTime now = TrayContext.BeijingNow();
                if (now.Hour >= 8 && lastCheckedDate != now.ToString("yyyy-MM-dd")) CheckIfNewDay();
                ScheduleNext8();
            });
        }
        catch { }
    }

    private System.Windows.Forms.Timer cleanTimer;
    private readonly object cleanLock = new object();
    private string lastCheckedDate;

    private void RunCleanCheck()
    {
        lock (cleanLock)
        {
            try { AutoClean.Check(root, BeijingNow().Date, true); } catch { }
        }
    }

    private static void TrimMemory()
    {
        GC.Collect();
        GC.WaitForPendingFinalizers();
        GC.Collect();
        try { Native.SetProcessWorkingSetSize(Process.GetCurrentProcess().Handle, (IntPtr)(-1), (IntPtr)(-1)); } catch { }
    }

    private void WakeLoop()
    {
        while (!exiting)
        {
            try
            {
                if (wake.WaitOne())
                {
                    if (exiting) break;
                    marshal.BeginInvoke((MethodInvoker)delegate { OpenSettings(); });
                }
            }
            catch { break; }
        }
    }

    // 托盘图标与 exe / 桌面快捷方式保持一致：优先用 exe 内嵌图标，其次同目录 bridge.ico，最后自绘黑白兜底
    private static Icon CreateIcon(out IntPtr handle)
    {
        handle = IntPtr.Zero;
        int sz = System.Windows.Forms.SystemInformation.SmallIconSize.Width;
        try
        {
            string icoFile = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "bridge.ico");
            if (File.Exists(icoFile)) return new Icon(icoFile, sz, sz);
        }
        catch { }
        try
        {
            using (Icon ex = Icon.ExtractAssociatedIcon(Application.ExecutablePath))
            {
                if (ex != null) return (Icon)ex.Clone();
            }
        }
        catch { }
        return DrawFallbackIcon(out handle);
    }

    private static Icon DrawFallbackIcon(out IntPtr handle)
    {
        using (Bitmap bmp = new Bitmap(32, 32))
        {
            using (Graphics g = Graphics.FromImage(bmp))
            {
                g.SmoothingMode = SmoothingMode.AntiAlias;
                g.Clear(Color.Transparent);
                using (SolidBrush bg = new SolidBrush(Color.FromArgb(255, 10, 10, 12)))
                using (GraphicsPath gp = new GraphicsPath())
                {
                    int d = 14;
                    gp.AddArc(1, 1, d, d, 180, 90);
                    gp.AddArc(31 - d, 1, d, d, 270, 90);
                    gp.AddArc(31 - d, 31 - d, d, d, 0, 90);
                    gp.AddArc(1, 31 - d, d, d, 90, 90);
                    gp.CloseFigure();
                    g.FillPath(bg, gp);
                }
                using (Pen pen = new Pen(Color.White, 3.2f))
                {
                    pen.StartCap = LineCap.Round; pen.EndCap = LineCap.Round;
                    g.DrawArc(pen, 6, 9, 20, 20, 180, 180);
                    g.DrawLine(pen, 4, 22, 28, 22);
                    g.DrawLine(pen, 10, 19, 10, 22);
                    g.DrawLine(pen, 22, 19, 22, 22);
                }
            }
            handle = bmp.GetHicon();
        }
        using (Icon tmp = Icon.FromHandle(handle)) { return (Icon)tmp.Clone(); }
    }

    private static bool PanelRunning()
    {
        try { using (Mutex m = Mutex.OpenExisting("Local\\BridgeGuiPanelSingleton")) { return true; } }
        catch (WaitHandleCannotBeOpenedException) { return false; }
        catch (UnauthorizedAccessException) { return true; }
    }

    private static bool Signal(string name)
    {
        try { using (EventWaitHandle ev = EventWaitHandle.OpenExisting(name)) { ev.Set(); } return true; }
        catch { return false; }
    }

    private DateTime lastOpenUtc = DateTime.MinValue;

    private void OpenSettingsThrottled()
    {
        DateTime now = DateTime.UtcNow;
        if ((now - lastOpenUtc).TotalMilliseconds < Math.Max(1500, SystemInformation.DoubleClickTime * 3)) return;
        lastOpenUtc = now;
        OpenSettings();
    }

    private void OpenSettings()
    {
        if (PanelRunning()) { Signal("Local\\BridgeGuiPanelShow"); return; }
        string ps1 = Path.Combine(guiDir, "bridge-gui.ps1");
        if (!File.Exists(ps1)) { MessageBox.Show("找不到 " + ps1, "Nexus", MessageBoxButtons.OK, MessageBoxIcon.Error); return; }
        string ps = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.System), "WindowsPowerShell\\v1.0\\powershell.exe");
        ProcessStartInfo psi = new ProcessStartInfo(ps, "-NoProfile -STA -WindowStyle Hidden -ExecutionPolicy Bypass -File \"" + ps1 + "\"");
        psi.UseShellExecute = false;
        psi.CreateNoWindow = true;
        psi.WorkingDirectory = root;
        try { Process.Start(psi); } catch (Exception ex) { MessageBox.Show("打开设置窗口失败：" + ex.Message, "Nexus"); }
    }

    private List<int> FindProcesses(string exeNamePattern, string cmdNeedle, string cmdNeedle2)
    {
        List<int> ids = new List<int>();
        try
        {
            using (ManagementObjectSearcher s = new ManagementObjectSearcher("SELECT ProcessId, Name, CommandLine FROM Win32_Process"))
            foreach (ManagementObject mo in s.Get())
            {
                string name = Convert.ToString(mo["Name"]) ?? "";
                string cmd = Convert.ToString(mo["CommandLine"]) ?? "";
                if (!System.Text.RegularExpressions.Regex.IsMatch(name, exeNamePattern, System.Text.RegularExpressions.RegexOptions.IgnoreCase)) continue;
                if (cmd.IndexOf(cmdNeedle, StringComparison.OrdinalIgnoreCase) >= 0 ||
                    (cmdNeedle2 != null && cmd.IndexOf(cmdNeedle2, StringComparison.OrdinalIgnoreCase) >= 0))
                    ids.Add(Convert.ToInt32(mo["ProcessId"]));
                mo.Dispose();
            }
        }
        catch { }
        return ids;
    }

    private List<int> BridgeProcesses()
    {
        return BridgeProc.Find(root);
    }

    private List<int> PanelProcesses()
    {
        return FindProcesses("^(powershell|pwsh)\\.exe$", "bridge-gui.ps1", null);
    }

    private List<int> SuperviseProcesses()
    {
        return FindProcesses("^(powershell|pwsh)\\.exe$", "supervise.ps1", null);
    }

    private List<string> PauseSuperviseTasks()
    {
        List<string> paused = new List<string>();
        try
        {
            Type t = Type.GetTypeFromProgID("Schedule.Service");
            if (t == null) return paused;
            dynamic svc = Activator.CreateInstance(t);
            svc.Connect();
            WalkFolder(svc.GetFolder("\\"), paused);
        }
        catch { }
        if (paused.Count > 0)
        {
            try { File.WriteAllText(Path.Combine(guiDir, ".supervise-paused-by-gui"), string.Join("\r\n", paused.ToArray()), new UTF8Encoding(false)); } catch { }
        }
        return paused;
    }

    private static void WalkFolder(dynamic folder, List<string> paused)
    {
        foreach (dynamic task in folder.GetTasks(1))
        {
            bool match = false;
            try { foreach (dynamic act in task.Definition.Actions) { string s = ""; try { s = (string)act.Path + " " + (string)act.Arguments; } catch { } if (s.IndexOf("supervise.ps1", StringComparison.OrdinalIgnoreCase) >= 0) match = true; } } catch { }
            if (match && (bool)task.Enabled)
            {
                try { task.Enabled = false; paused.Add((string)task.Name); } catch { }
            }
        }
        foreach (dynamic sub in folder.GetFolders(0)) WalkFolder(sub, paused);
    }

    private void ClosePanel()
    {
        if (!PanelRunning() && PanelProcesses().Count == 0) return;
        Signal("Local\\BridgeGuiPanelClose");
        for (int i = 0; i < 30; i++)
        {
            if (!PanelRunning() && PanelProcesses().Count == 0) return;
            Thread.Sleep(100);
        }
        foreach (int id in PanelProcesses()) { try { Process.GetProcessById(id).Kill(); } catch { } }
    }

    private string StopBridge()
    {
        List<int> ids = BridgeProcesses();
        if (ids.Count == 0) return "桥进程本来就没有运行";
        bool sent = true;
        foreach (int id in ids) if (!Native.SendCtrlC((uint)id)) sent = false;
        DateTime deadline = DateTime.UtcNow.AddSeconds(8);
        while (DateTime.UtcNow < deadline)
        {
            bool alive = false;
            foreach (int id in ids) { try { Process p = Process.GetProcessById(id); if (!p.HasExited) alive = true; } catch { } }
            if (!alive) return "桥进程已优雅停止";
            Thread.Sleep(200);
        }
        foreach (int id in ids) { try { Process.GetProcessById(id).Kill(); } catch { } }
        return sent ? "桥进程优雅退出超时，已强制结束" : "无法发送 Ctrl+C，已强制结束桥进程";
    }

    private void CloseBridge()
    {
        DialogResult r = MessageBox.Show(
            "确定关闭 Nexus 吗？\n\n将关闭已打开的设置窗口，优雅停止桥进程 bridge.js（先保存状态再退出），并处理会自动拉起它的 supervise 守护（若存在）。\nQQ 不会被关闭或重启。\n\n之后再次双击 gui.cmd，在设置窗口点「启动桥进程」即可恢复。",
            "关闭 Nexus", MessageBoxButtons.YesNo, MessageBoxIcon.Warning);
        if (r != DialogResult.Yes) return;
        Cursor.Current = Cursors.WaitCursor;
        ClosePanel();
        List<string> paused = PauseSuperviseTasks();
        int supStopped = 0;
        foreach (int id in SuperviseProcesses()) { try { Process.GetProcessById(id).Kill(); supStopped++; } catch { } }
        string msg = StopBridge();
        Cursor.Current = Cursors.Default;
        string extra = "";
        if (paused.Count > 0) extra += "\n已暂停计划任务：" + string.Join(", ", paused.ToArray());
        if (supStopped > 0) extra += "\n已停止 supervise.ps1 进程 " + supStopped + " 个";
        ExitTray();
        MessageBox.Show(msg + extra + "\nQQ 未受影响。", "Nexus", MessageBoxButtons.OK, MessageBoxIcon.Information);
    }

    private void ExitTray()
    {
        exiting = true;
        try { wake.Set(); } catch { }
        try { tray.Visible = false; } catch { }
        try { tray.Dispose(); } catch { }
        try { icon.Dispose(); } catch { }
        try { Native.DestroyIcon(iconHandle); } catch { }
        try { Microsoft.Win32.SystemEvents.PowerModeChanged -= OnPowerModeChanged; } catch { }
        try { if (cleanTimer != null) { cleanTimer.Stop(); cleanTimer.Dispose(); } } catch { }
        try { marshal.Dispose(); } catch { }
        ExitThread();
    }

    protected override void Dispose(bool disposing)
    {
        if (disposing && !exiting) ExitTray();
        base.Dispose(disposing);
    }
}
