// Windows x64, .NET Framework 4.8. No scripts, shell commands or network downloads.
// Only upgrades a running, standard Program Files Remote Unlock installation.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.IO.Compression;
using System.Linq;
using System.Net;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Security.Principal;
using System.ServiceProcess;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Forms;
using Microsoft.Win32;

internal static class AdaptiveSetup {
    static readonly string Root = Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles);
    static readonly string Live = Path.Combine(Root, "TailRemote");
    static readonly string Exe = Path.Combine(Live, "TailRemote.exe");
    static readonly string Title = "TailRemote Adaptive " + Package.Product;
    static readonly TimeSpan Timeout = TimeSpan.FromSeconds(20);
    static readonly Assembly Self = Assembly.GetExecutingAssembly();

    static void Require(bool ok, string error) {
        if (!ok) throw new InvalidOperationException(error);
    }

    static string Digest(Stream input) {
        using (var h = SHA256.Create())
            return BitConverter.ToString(h.ComputeHash(input)).Replace("-", "").ToLowerInvariant();
    }

    static string VersionOf(string path) {
        return FileVersionInfo.GetVersionInfo(path).ProductVersion;
    }

    static Version Numeric(string version) {
        Require(Regex.IsMatch(version ?? "", @"^\d+\.\d+\.\d+-adaptive\.\d+\z"),
                "Expected an Adaptive version. No changes were made.");
        return new Version(version.Replace("-adaptive.", "."));
    }

    static void Regular(string path) {
        Require((File.GetAttributes(path) & FileAttributes.ReparsePoint) == 0,
                "Unexpected link in the installation path.");
    }

    static byte[] ViewerRules() {
        Regular(Live);
        Regular(Exe);
        var current = VersionOf(Exe);
        if (current == "2.1.0" && Package.Machine.Length > 0) {
            Require(String.Equals(Environment.MachineName, Package.Machine, StringComparison.OrdinalIgnoreCase),
                    "This private migration package belongs to another PC.");
            using (var old = File.OpenRead(Exe))
                Require(Digest(old) == Package.Original, "Unexpected original host version.");
            using (var rules = Self.GetManifestResourceStream("migration"))
            using (var bytes = new MemoryStream()) {
                rules.CopyTo(bytes);
                return bytes.ToArray();
            }
        }
        Require(Numeric(current) < Numeric(Package.Product), "This host already has this version or a newer one.");
        var file = Path.Combine(Live, "trusted-peers.txt");
        Regular(file);
        Require(new FileInfo(file).Length <= 8192, "Unexpected size for trusted-peers.txt.");
        return File.ReadAllBytes(file);
    }

    static void Prepare(string stage, byte[] peers) {
        Require(!Directory.Exists(stage), "The staging folder is in use.");
        Directory.CreateDirectory(stage);
        Regular(stage);
        var files = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        using (var data = Self.GetManifestResourceStream("payload")) {
            Require(Digest(data) == Package.Digest, "Package checksum failed.");
            data.Position = 0;
            using (var zip = new ZipArchive(data, ZipArchiveMode.Read)) {
                long total = 0;
                foreach (var e in zip.Entries) {
                    const string prefix = "TailRemote-Adaptive/";
                    Require(e.FullName.StartsWith(prefix, StringComparison.Ordinal), "Invalid package root.");
                    string name = e.FullName.Substring(prefix.Length);
                    Require(Regex.IsMatch(name, @"^(Web/)?[a-zA-Z0-9_-][a-zA-Z0-9_.-]*\z") &&
                            !name.EndsWith(".") && files.Add(name) && files.Count <= 256 &&
                            (total += e.Length) <= 128L * 1024 * 1024, "Invalid archive entry.");
                    if (name == "trusted-peers.txt") continue;
                    var dest = Path.Combine(stage, name);
                    Directory.CreateDirectory(Path.GetDirectoryName(dest));
                    e.ExtractToFile(dest);
                }
            }
        }
        foreach (var name in new[]{"TailRemote.exe","tailremote.com","Web/index.html","Web/app.js",
                                    "trusted-peers.txt","BUILD.txt","Source.zip"})
            Require(files.Contains(name), "Incomplete package: " + name);
        Require(VersionOf(Path.Combine(stage,"TailRemote.exe")) == Package.Product, "Wrong application version.");
        File.WriteAllBytes(Path.Combine(stage,"trusted-peers.txt"), peers);
        files.Add("install-manifest.txt");
        File.WriteAllLines(Path.Combine(stage,"install-manifest.txt"), files.Select(n => n.Replace('/','\\')));
    }

    static bool Ready(string expected) {
        var req = (HttpWebRequest)WebRequest.Create("http://127.0.0.1:17581/api/status");
        req.Proxy = null;
        req.AllowAutoRedirect = false;
        req.Timeout = req.ReadWriteTimeout = 2500;
        using (var response = req.GetResponse())
        using (var reader = new StreamReader(response.GetResponseStream())) {
            var s = new JavaScriptSerializer().Deserialize<Dictionary<string,object>>(reader.ReadToEnd());
            if (!Equals(s["localSettings"],true) || !Equals(s["remoteUnlock"],true) ||
                String.IsNullOrEmpty(s["url"] as string) || !Equals(s["screenRecording"],true) ||
                !Equals(((Dictionary<string,object>)s["direct"])["enabled"],false)) return false;
            if (expected == null) return true;
            return Equals(s["adaptiveScale"],true) &&
                   Equals(((Dictionary<string,object>)s["update"])["current"],expected);
        }
    }

    static void ValidateService() {
        using (var key = Registry.LocalMachine.OpenSubKey(@"SYSTEM\CurrentControlSet\Services\TailRemote"))
        using (var svc = new ServiceController("TailRemote")) {
            Require(key != null && String.Equals(key.GetValue("ImagePath") as string, "\"" + Exe + "\" --service",
                    StringComparison.OrdinalIgnoreCase) && Equals(key.GetValue("ObjectName"),"LocalSystem") &&
                    svc.Status == ServiceControllerStatus.Running && svc.DependentServices.Length == 0,
                    "Expected the running TailRemote Remote Unlock service in Program Files.");
        }
        Require(Ready(null), "Check that TailRemote is online, sharing a display and Direct Network is off.");
    }

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    static extern IntPtr FindWindow(string cls, string title);
    [DllImport("user32.dll")]
    static extern uint GetWindowThreadProcessId(IntPtr window, out int pid);
    [DllImport("user32.dll")]
    static extern bool PostMessage(IntPtr window, uint message, IntPtr w, IntPtr l);

    static void CloseInterface() {
        const string hint = "Please close the TailRemote window and quit its tray icon, then retry. The service is still running.";
        foreach (var cls in new[]{"TailRemote.NativePanel","TailRemoteHost"}) {
            IntPtr window = FindWindow(cls, null);
            if (window == IntPtr.Zero) continue;
            int pid;
            Require(GetWindowThreadProcessId(window, out pid) != 0, hint);
            using (var app = Process.GetProcessById(pid)) {
                Require(String.Equals(app.MainModule.FileName, Exe, StringComparison.OrdinalIgnoreCase), hint);
                Require(PostMessage(window, 0x10, IntPtr.Zero, IntPtr.Zero) && app.WaitForExit(10000), hint);
            }
        }
    }

    static void Stop() {
        using (var svc = new ServiceController("TailRemote")) {
            if (svc.Status != ServiceControllerStatus.Stopped && svc.Status != ServiceControllerStatus.StopPending)
                svc.Stop();
            svc.WaitForStatus(ServiceControllerStatus.Stopped, Timeout);
        }
    }

    static void Start(string expected) {
        using (var svc = new ServiceController("TailRemote")) {
            if (svc.Status == ServiceControllerStatus.StopPending)
                svc.WaitForStatus(ServiceControllerStatus.Stopped, Timeout);
            if (svc.Status == ServiceControllerStatus.Stopped) svc.Start();
            svc.WaitForStatus(ServiceControllerStatus.Running, Timeout);
        }
        var watch = Stopwatch.StartNew();
        while (watch.Elapsed.TotalSeconds < 45) {
            try { if (Ready(expected)) return; } catch (WebException) { }
            Thread.Sleep(500);
        }
        throw new System.TimeoutException("Host did not become ready.");
    }

    static void Move(string source, string destination) {
        for (int i = 0; ; ++i) {
            try { Directory.Move(source, destination); return; }
            catch (Exception ex) {
                if (i >= 15 || !(ex is IOException || ex is UnauthorizedAccessException)) throw;
                Thread.Sleep(300);
            }
        }
    }

    static void Switch(string live, string stage, string backup, Action stop, Action<string> start) {
        bool saved = false, activated = false;
        try {
            stop();
            Move(live, backup);
            saved = true;
            Move(stage, live);
            activated = true;
            start(Package.Product);
        } catch (Exception failure) {
            try {
                if (activated) { stop(); Move(live, stage); }
                if (saved) Move(backup, live);
                start(null);
            } catch (Exception rollback) {
                throw new Exception(failure.Message + "\nRecovery failed: " + rollback.Message +
                                    "\nCheck the installation and backup at " + backup);
            }
            throw new Exception(failure.Message + "\nPrevious host is running.");
        }
    }

    // Exercise the real staging and recovery paths without service access.
    static void Rehearse() {
        var root = Path.Combine(Path.GetTempPath(), "TailRemote-test-" + Guid.NewGuid().ToString("N"));
        var live = Path.Combine(root, "current");
        var stage = Path.Combine(root, "stage");
        var backup = Path.Combine(root, "backup");
        var rules = Encoding.ASCII.GetBytes("# test only\r\n");
        Directory.CreateDirectory(live);
        File.WriteAllText(Path.Combine(live, "original"), "test");
        Prepare(stage, rules);
        bool recovered = false;
        try {
            Switch(live, stage, backup, delegate {}, version => {
                if (version != null) throw new Exception("Test startup failure");
                recovered = File.Exists(Path.Combine(live,"original"));
            });
        } catch (Exception) { if (!recovered) throw; }
        Require(recovered, "Rollback test failed.");
        Switch(live, stage, backup, delegate {}, version => {
            Require(VersionOf(Path.Combine(live,"TailRemote.exe")) == version, "Incorrect version.");
        });
        Require(File.ReadAllBytes(Path.Combine(live,"trusted-peers.txt")).SequenceEqual(rules) &&
                File.Exists(Path.Combine(backup,"original")), "Viewer rules or backup lost.");
        Directory.Delete(root,true);
    }

    [STAThread]
    static int Main(string[] args) {
        bool test = args.Length == 1 && args[0] == "--self-test";
        bool check = args.Length == 1 && args[0] == "--check";
        try {
            if (test) { Rehearse(); return 0; }
            var peers = ViewerRules();
            ValidateService();
            if (check) return 0;
            Application.EnableVisualStyles();
            bool admin = new WindowsPrincipal(WindowsIdentity.GetCurrent()).IsInRole(WindowsBuiltInRole.Administrator);
            if (!admin) {
                var request = new ProcessStartInfo(Self.Location) { UseShellExecute = true, Verb = "runas",
                                                                   WorkingDirectory = Root };
                using (var child = Process.Start(request)) {
                    child.WaitForExit();
                    if (child.ExitCode != 0) return child.ExitCode;
                }
                Process.Start(new ProcessStartInfo(Exe,"--tray") { WorkingDirectory = Live });
                return 0;
            }
            var backup = Path.Combine(Root, "TailRemote-Backup-" + Guid.NewGuid().ToString("N"));
            var stage = Path.Combine(Root, "TailRemote-Stage-" + Guid.NewGuid().ToString("N"));
            var message = "Upgrade " + Environment.MachineName + " from " + VersionOf(Exe) + " to " +
                Package.Product + "?\n\nSetup will close the TailRemote panel and tray. " +
                "Leave Tailscale running.\n\nThis unsigned build will replace the running host and briefly " +
                "disconnect viewers. " + (VersionOf(Exe) == "2.1.0" ?
                "It will use the private viewer list prepared for this PC." : "Your trusted viewer list will be preserved.") +
                " The previous installation will be backed up.";
            if (MessageBox.Show(message, Title, MessageBoxButtons.OKCancel, MessageBoxIcon.Information,
                                MessageBoxDefaultButton.Button2) != DialogResult.OK) return 2;
            using (var guard = new Mutex(false, @"Global\TailRemoteAdaptiveUpgrade")) {
                Require(guard.WaitOne(0), "Another upgrade is already running.");
                ValidateService();
                Require(ViewerRules().SequenceEqual(peers), "Viewer settings changed. Restart the upgrade.");
                CloseInterface();
                Prepare(stage, peers);
                Switch(Live, stage, backup, Stop, Start);
            }
            MessageBox.Show("The updated host is online.\n\nPrevious installation:\n" + backup,
                            Title, MessageBoxButtons.OK, MessageBoxIcon.Information);
            return 0;
        } catch (Exception e) {
            if (test || check) Console.Error.WriteLine(e.Message);
            else MessageBox.Show(e.Message, Title, MessageBoxButtons.OK, MessageBoxIcon.Warning);
            return 1;
        }
    }
}
