using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.IO.Compression;
using System.Net;
using System.Reflection;
using System.Security.Cryptography;
using System.Text;
using System.Threading;
using System.Windows.Forms;
using Microsoft.Win32;

namespace InfiniteCanvasOnline
{
    internal static class Program
    {
        internal const string Version = "__IC_VERSION__";
        internal const string AssetName = "InfiniteCanvas-__IC_VERSION__-x64-payload.zip";
        internal const string DefaultBaseUrl = "https://github.com/ykonizuka/infinite-canvas-desktop/releases/download/v__IC_VERSION__/";
        internal const string ProductLabel = "__IC_PRODUCT_LABEL__";
        internal const string UninstallKey = "__IC_UNINSTALL_KEY__";
        // Replaced at compile time with the SHA-256 of the exact payload zip; also detects truncated/corrupt downloads.
        internal const string PayloadSha256 = "__PAYLOAD_SHA256__";

        [STAThread]
        internal static int Main(string[] args)
        {
            bool silent = HasArg(args, "/silent") || HasArg(args, "/s") || HasArg(args, "--silent") || HasArg(args, "/quiet");
            string dir = ArgValue(args, "--install-dir=") ?? ArgValue(args, "/dir=") ?? ArgValue(args, "--dir=");
            if (silent)
            {
                try { return InstallerEngine.Install(dir, null, true); }
                catch (Exception e) { InstallerEngine.Log("FAILED: " + e.Message); return 1; }
            }
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);
            Application.Run(new InstallerForm(dir));
            return 0;
        }
        internal static bool HasArg(string[] args, string flag) { foreach (string a in args) if (string.Equals(a, flag, StringComparison.OrdinalIgnoreCase)) return true; return false; }
        internal static string ArgValue(string[] args, string prefix) { foreach (string a in args) if (a.StartsWith(prefix, StringComparison.OrdinalIgnoreCase)) return a.Substring(prefix.Length).Trim('"'); return null; }
    }

    internal sealed class InstallerForm : Form
    {
        private readonly string _installDir;
        private readonly Label _status = new Label();
        private readonly ProgressBar _bar = new ProgressBar();
        private readonly Button _retry = new Button();
        private readonly Button _close = new Button();
        private bool _running;
        internal InstallerForm(string installDir)
        {
            _installDir = string.IsNullOrEmpty(installDir) ? InstallerEngine.DefaultInstallDir() : installDir;
            Text = Program.ProductLabel + " " + Program.Version + " 在线安装器";
            Width = 500; Height = 240; StartPosition = FormStartPosition.CenterScreen; FormBorderStyle = FormBorderStyle.FixedDialog; MaximizeBox = false; Font = new Font("Microsoft YaHei UI", 9F);
            _status.Left = 22; _status.Top = 22; _status.Width = 440; _status.Height = 56; _status.Text = "准备从 GitHub Release 下载应用负载（约 100 MB 左右）…";
            _bar.Left = 22; _bar.Top = 86; _bar.Width = 440; _bar.Height = 22; _bar.Minimum = 0; _bar.Maximum = 100;
            _retry.Left = 260; _retry.Top = 132; _retry.Width = 96; _retry.Height = 30; _retry.Text = "重试下载"; _retry.Visible = false; _retry.Click += delegate { StartInstall(); };
            _close.Left = 366; _close.Top = 132; _close.Width = 96; _close.Height = 30; _close.Text = "关闭"; _close.Click += delegate { Close(); };
            Controls.Add(_status); Controls.Add(_bar); Controls.Add(_retry); Controls.Add(_close);
            Shown += delegate { StartInstall(); };
            FormClosing += delegate(object s, FormClosingEventArgs e) { if (_running) { e.Cancel = true; _status.Text = "正在安装，请稍候…"; } };
        }
        private void StartInstall()
        {
            if (_running) return; _running = true; _retry.Visible = false; _close.Enabled = false; _bar.Value = 0; _status.Text = "正在下载应用负载…";
            Thread t = new Thread(delegate()
            {
                try
                {
                    int code = InstallerEngine.Install(_installDir, delegate(int percent, string text) { BeginInvoke((MethodInvoker)delegate { try { if (percent >= 0) _bar.Value = Math.Max(0, Math.Min(100, percent)); if (!string.IsNullOrEmpty(text)) _status.Text = text; } catch { } }); }, false);
                    BeginInvoke((MethodInvoker)delegate
                    {
                        _running = false; _close.Enabled = true; _bar.Value = 100; _status.Text = "安装完成。正在启动 " + Program.ProductLabel + "…";
                        try { InstallerEngine.Launch(_installDir); Close(); } catch (Exception e) { _status.Text = "安装完成，但启动失败：" + e.Message; _close.Text = "退出"; }
                    });
                }
                catch (Exception e)
                {
                    BeginInvoke((MethodInvoker)delegate { _running = false; _close.Enabled = true; _retry.Visible = true; _status.Text = "安装未完成：" + e.Message; });
                }
            });
            t.IsBackground = true; t.SetApartmentState(ApartmentState.STA); t.Start();
        }
    }

    internal static class InstallerEngine
    {
        internal static string DefaultInstallDir()
        {
            string p = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
            return Path.Combine(Path.Combine(p, "Programs"), "InfiniteCanvas");
        }
        internal static string PayloadUrl()
        {
            string full = Environment.GetEnvironmentVariable("IC_ONLINE_PAYLOAD_URL");
            if (!string.IsNullOrEmpty(full)) return full;
            string b = Environment.GetEnvironmentVariable("IC_RELEASE_BASE_URL");
            if (string.IsNullOrEmpty(b)) b = Program.DefaultBaseUrl;
            if (!b.EndsWith("/")) b += "/";
            return b + Program.AssetName;
        }
        internal static void Log(string line)
        {
            try { File.AppendAllText(Path.Combine(Path.GetTempPath(), "InfiniteCanvas-online-install-" + Program.Version + ".log"), DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss") + " " + line + Environment.NewLine, Encoding.UTF8); } catch { }
        }
        internal static int Install(string dirOverride, Action<int, string> progress, bool silent)
        {
            string dir = string.IsNullOrEmpty(dirOverride) ? DefaultInstallDir() : Path.GetFullPath(dirOverride);
            string url = PayloadUrl(); string temp = Path.Combine(Path.GetTempPath(), "InfiniteCanvas-" + Program.Version + "-payload-" + Process.GetCurrentProcess().Id + ".zip.part");
            Log("START version=" + Program.Version + " url=" + url + " installDir=" + dir);
            if (progress != null) progress(0, "正在连接 " + new Uri(url).Host + "…");
            Exception last = null;
            for (int attempt = 1; attempt <= 3; attempt++)
            {
                try
                {
                    if (File.Exists(temp)) File.Delete(temp);
                    Download(url, temp, progress, attempt);
                    break;
                }
                catch (Exception e)
                {
                    last = e; Log("DOWNLOAD_FAILED attempt=" + attempt + " " + e.Message);
                    if (attempt < 3) { if (progress != null) progress(-1, "下载失败，正在重试（" + (attempt + 1) + "/3）：" + e.Message); Thread.Sleep(1200 * attempt); }
                }
            }
            if (last != null && (!File.Exists(temp) || new FileInfo(temp).Length < 1048576)) { try { if (File.Exists(temp)) File.Delete(temp); } catch { } throw new IOException("下载失败（已重试 3 次）：" + last.Message); }
            FileInfo info = new FileInfo(temp); if (info.Length < 1048576) throw new IOException("下载的负载不完整");
            if (progress != null) progress(-1, "正在校验下载负载（SHA-256）…");
            string actual = Sha256File(temp); bool check = Program.PayloadSha256.StartsWith("__") == false;
            if (check && !string.Equals(actual, Program.PayloadSha256, StringComparison.OrdinalIgnoreCase)) throw new IOException("下载负载校验失败（SHA-256 不匹配），请重试或检查网络");
            Log("DOWNLOAD_OK bytes=" + info.Length + " sha256=" + actual + " verified=" + check);
            string staging = dir + ".staging-" + Process.GetCurrentProcess().Id;
            if (Directory.Exists(staging)) Directory.Delete(staging, true);
            Directory.CreateDirectory(staging);
            if (progress != null) progress(-1, "正在解压应用文件…");
            ZipFile.ExtractToDirectory(temp, staging);
            if (!File.Exists(Path.Combine(staging, "InfiniteCanvas.exe"))) throw new IOException("应用负载缺少 InfiniteCanvas.exe");
            if (Directory.Exists(dir)) Directory.Delete(dir, true);
            Directory.CreateDirectory(Path.GetDirectoryName(dir)); Directory.Move(staging, dir);
            try { File.Delete(temp); } catch { }
            WriteUninstaller(dir); CreateShortcuts(dir);
            Log("INSTALL_OK dir=" + dir);
            if (progress != null) progress(100, "安装完成：" + dir);
            return 0;
        }
        private static void Download(string url, string file, Action<int, string> progress, int attempt)
        {
            Uri uri = new Uri(url); HttpWebRequest req = (HttpWebRequest)WebRequest.Create(uri); req.Method = "GET"; req.AllowAutoRedirect = true; req.UserAgent = "InfiniteCanvas-Online-Installer/" + Program.Version; req.Timeout = 30000; req.ReadWriteTimeout = 30000; if (uri.IsLoopback) req.Proxy = null; ServicePointManager.SecurityProtocol = (SecurityProtocolType)3072;
            using (HttpWebResponse res = (HttpWebResponse)req.GetResponse())
            using (Stream input = res.GetResponseStream())
            using (FileStream output = new FileStream(file, FileMode.Create, FileAccess.Write, FileShare.None))
            {
                long total = res.ContentLength; long got = 0; byte[] buffer = new byte[131072]; DateTime last = DateTime.MinValue; int read;
                while ((read = input.Read(buffer, 0, buffer.Length)) > 0)
                {
                    output.Write(buffer, 0, read); got += read;
                    if (progress != null && (DateTime.Now - last).TotalMilliseconds > 180)
                    {
                        last = DateTime.Now; int pct = total > 0 ? (int)(got * 100 / total) : 0;
                        progress(pct, "正在下载应用负载（第 " + attempt + "/3 次）：" + (got / 1048576.0).ToString("0.0") + " MiB" + (total > 0 ? " / " + (total / 1048576.0).ToString("0.0") + " MiB（" + pct + "%）" : ""));
                    }
                }
                output.Flush(); output.Close(); input.Close();
                Log("HTTP " + (int)res.StatusCode + " bytes=" + got + " expected=" + total);
                if (total > 0 && got != total) throw new IOException("连接中断，已接收 " + got + " / " + total + " 字节");
            }
        }
        internal static string Sha256File(string file)
        {
            using (FileStream s = File.OpenRead(file)) using (SHA256 h = SHA256.Create())
            { byte[] hash = h.ComputeHash(s); StringBuilder sb = new StringBuilder(); foreach (byte b in hash) sb.Append(b.ToString("x2")); return sb.ToString(); }
        }
        private static object Invoke(object target, string method, object[] args) { return target.GetType().InvokeMember(method, BindingFlags.InvokeMethod, null, target, args); }
        private static void SetProperty(object target, string prop, object value) { target.GetType().InvokeMember(prop, BindingFlags.SetProperty, null, target, new object[] { value }); }
        private static void CreateShortcuts(string dir)
        {
            try
            {
                Type type = Type.GetTypeFromProgID("WScript.Shell"); if (type == null) return; object shell = Activator.CreateInstance(type);
                string exe = Path.Combine(dir, "InfiniteCanvas.exe");
                string desktop = Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory); string start = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.Programs), Program.ProductLabel);
                Directory.CreateDirectory(start);
                string[] links = new string[] { Path.Combine(desktop, Program.ProductLabel + ".lnk"), Path.Combine(start, Program.ProductLabel + ".lnk") };
                foreach (string lnk in links)
                {
                    try { object sc = Invoke(shell, "CreateShortcut", new object[] { lnk }); SetProperty(sc, "TargetPath", exe); SetProperty(sc, "WorkingDirectory", dir); SetProperty(sc, "Arguments", ""); SetProperty(sc, "Description", Program.ProductLabel); Invoke(sc, "Save", null); }
                    catch (Exception e) { Log("SHORTCUT_FAILED " + lnk + " " + e.Message); }
                }
            }
            catch (Exception e) { Log("SHORTCUTS_FAILED " + e.Message); }
        }
        private static void WriteUninstaller(string dir)
        {
            try
            {
                string cmd = Path.Combine(dir, "Uninstall InfiniteCanvas.cmd");
                string script = "@echo off\r\nchcp 65001 >nul\r\nstart \"\" cmd /c \"timeout /t 1 /nobreak >nul & rmdir /s /q \"\"%~dp0\"\"\"\r\n";
                File.WriteAllText(cmd, script, Encoding.UTF8);
                RegistryKey key = Registry.CurrentUser.CreateSubKey("Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\" + Program.UninstallKey);
                key.SetValue("DisplayName", Program.ProductLabel); key.SetValue("DisplayVersion", Program.Version); key.SetValue("InstallLocation", dir);
                key.SetValue("UninstallString", "\"" + cmd + "\""); key.SetValue("NoModify", 1, RegistryValueKind.DWord); key.SetValue("NoRepair", 1, RegistryValueKind.DWord); key.Close();
            }
            catch (Exception e) { Log("UNINSTALLER_ENTRY_FAILED " + e.Message); }
        }
        internal static void Launch(string dir)
        {
            ProcessStartInfo psi = new ProcessStartInfo(Path.Combine(dir, "InfiniteCanvas.exe")); psi.WorkingDirectory = dir; psi.UseShellExecute = false;
            string[] vars = new string[] { "ELECTRON_RUN_AS_NODE", "IC_CORE_CANDIDATE_DIR", "IC_V11_DESKTOP_TOKEN", "IC_BACKGROUND", "IC_V11_PORT" }; foreach (string v in vars) if (psi.EnvironmentVariables.ContainsKey(v)) psi.EnvironmentVariables.Remove(v);
            Process.Start(psi);
        }
    }
}
