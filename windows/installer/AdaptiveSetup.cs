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

    const string Prefix = "TailRemote-Adaptive/";
    static readonly string[] RequiredFiles = {
        "TailRemote.exe", "tailremote.com", "Update-Adaptive.ps1", "Source.zip", "trusted-peers.txt",
        "BUILD.txt", "ADAPTIVE.md", "LICENSE", "THIRD_PARTY_LICENSES.md",
        "Web/index.html", "Web/app.js", "Web/style.css"
    };

    // The host can serve a .gz file directly to a phone. Check that the name
    // and expanded content both match the script or stylesheet it represents.
    static void CheckCompressedViewer(ZipArchive zip, ZipArchiveEntry entry) {
        const string message = "Compressed viewer file does not match the application.";
        var match = Regex.Match(entry.FullName, @"^(.+)\.([0-9a-f]{64})\.gz\z");
        var source = match.Success ? zip.GetEntry(match.Groups[1].Value) : null;
        // Same cache limit as viewerAsset in TailHTTP.cpp. Never expand past it.
        Require(source != null && source.Length > 0 && source.Length <= 1024 * 1024, message);
        string expected = match.Groups[2].Value;
        using (var raw = source.Open()) Require(Digest(raw) == expected, message);
        try {
            using (var input = entry.Open())
            using (var gzip = new GZipStream(input, CompressionMode.Decompress)) {
                var bytes = new byte[(int)source.Length];
                int offset = 0;
                while (offset < bytes.Length) {
                    int count = gzip.Read(bytes, offset, bytes.Length - offset);
                    Require(count > 0, message);
                    offset += count;
                }
                Require(gzip.ReadByte() == -1, message);
                using (var decoded = new MemoryStream(bytes)) Require(Digest(decoded) == expected, message);
            }
        } catch (InvalidDataException) {
            throw new InvalidDataException(message);
        }
    }

    // Check the entire directory before creating files or closing the tray.
    // Keep the accepted asset names in sync with Update-Adaptive.ps1.
    static HashSet<string> Inspect(ZipArchive zip) {
        const string asset = @"^Web/[a-zA-Z0-9_-]+(?:\.(?:js|css)(?:\.[0-9a-f]{64}\.gz)?|\.(?:png|svg|webp|webmanifest))\z";
        var files = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var required = new HashSet<string>(RequiredFiles, StringComparer.Ordinal);
        long total = 0;
        foreach (var e in zip.Entries) {
            Require(e.FullName.StartsWith(Prefix, StringComparison.Ordinal), "Invalid package root.");
            string name = e.FullName.Substring(Prefix.Length);
            Require((required.Remove(name) || Regex.IsMatch(name, asset)) &&
                    files.Add(name) && files.Count <= 256 &&
                    (e.Length > 0 || name == "trusted-peers.txt") && e.Length <= 128L * 1024 * 1024 - total,
                    "Unexpected file or size in the update package.");
            total += e.Length;
            if (name != "trusted-peers.txt" && name != "BUILD.txt") continue;
            Require(e.Length <= 8192, "Unexpected update metadata size.");
            using (var reader = new StreamReader(e.Open(), new UTF8Encoding(false, true))) {
                if (name == "BUILD.txt") {
                    Require(reader.ReadLine() == "TailRemote Adaptive " + Package.Product,
                            "The package and installer versions do not match.");
                } else {
                    string line;
                    while ((line = reader.ReadLine()) != null)
                        Require(String.IsNullOrWhiteSpace(line) || line.TrimStart().StartsWith("#", StringComparison.Ordinal),
                                "The portable package must have an empty trusted viewer list.");
                }
            }
        }
        Require(required.Count == 0, "The update package is incomplete.");
        foreach (var e in zip.Entries)
            if (e.FullName.EndsWith(".gz", StringComparison.Ordinal)) CheckCompressedViewer(zip, e);
        return files;
    }

    static void ReadPayload(Action<ZipArchive,HashSet<string>> extract) {
        using (var data = Self.GetManifestResourceStream("payload")) {
            Require(data != null && Digest(data) == Package.Digest, "Package checksum failed.");
            data.Position = 0;
            using (var zip = new ZipArchive(data, ZipArchiveMode.Read)) {
                var files = Inspect(zip);
                if (extract != null) extract(zip, files);
            }
        }
    }

    static void Prepare(string stage, byte[] peers, Action beforeSwitch) {
        bool created = false;
        try {
            ReadPayload((zip, files) => {
                Require(!Directory.Exists(stage), "The staging folder is in use.");
                Directory.CreateDirectory(stage);
                Regular(stage);
                created = true;
                Extract(zip, files, stage, peers);
            });
            beforeSwitch();
        } catch {
            // Only our new staging directory can be discarded. Once Switch
            // begins, any remaining files may be needed for recovery.
            if (created) {
                Regular(stage);
                Directory.Delete(stage, true);
            }
            throw;
        }
    }

    static void Extract(ZipArchive zip, HashSet<string> files, string stage, byte[] peers) {
        foreach (var e in zip.Entries) {
            string name = e.FullName.Substring(Prefix.Length);
            if (name == "trusted-peers.txt") continue;
            var dest = Path.Combine(stage, name);
            Directory.CreateDirectory(Path.GetDirectoryName(dest));
            e.ExtractToFile(dest);
        }
        Require(VersionOf(Path.Combine(stage,"TailRemote.exe")) == Package.Product, "Wrong application version.");
        File.WriteAllBytes(Path.Combine(stage,"trusted-peers.txt"), peers);
        files.Add("install-manifest.txt");
        File.WriteAllLines(Path.Combine(stage,"install-manifest.txt"), files.Select(n => n.Replace('/','\\')));
    }

    // The local API first requires a per-process key in Adaptive Preview 11.
    // Re-read it after every service restart, including during rollback.
    static bool UsesLocalKey(string product) {
        return product != "2.1.0" && Numeric(product) >= new Version(2, 4, 0, 11);
    }

    static string ReadLocalKey(string folder) {
        var path = Path.Combine(folder, "local.key");
        Regular(folder);
        Regular(path);
        using (var stream = File.OpenRead(path)) {
            if (stream.Length < 64 || stream.Length > 66) return null;
            using (var reader = new BinaryReader(stream)) {
                var key = Encoding.ASCII.GetString(reader.ReadBytes(66)).TrimEnd('\r', '\n');
                return Regex.IsMatch(key, @"\A[0-9a-f]{64}\z") ? key : null;
            }
        }
    }

    static bool Ready(string expected, out int viewers) {
        viewers = -1;
        var req = (HttpWebRequest)WebRequest.Create("http://127.0.0.1:17581/api/status");
        req.Proxy = null;
        req.AllowAutoRedirect = false;
        if (UsesLocalKey(VersionOf(Exe))) {
            var folder = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.CommonApplicationData), "TailRemote");
            string key;
            try { key = ReadLocalKey(folder); }
            catch (IOException) { return false; }
            catch (UnauthorizedAccessException) { return false; }
            if (key == null) return false;
            req.Headers["X-TailRemote-Local"] = key;
        }
        req.Timeout = req.ReadWriteTimeout = 2500;
        using (var response = req.GetResponse())
        using (var reader = new StreamReader(response.GetResponseStream())) {
            var s = new JavaScriptSerializer().Deserialize<Dictionary<string,object>>(reader.ReadToEnd());
            if (!Equals(s["localSettings"],true) || !Equals(s["remoteUnlock"],true) ||
                String.IsNullOrEmpty(s["url"] as string) || !Equals(s["screenRecording"],true) ||
                !Equals(((Dictionary<string,object>)s["direct"])["enabled"],false)) return false;
            object count;
            if (s.TryGetValue("connections", out count) && count is int && (int)count >= 0)
                viewers = (int)count;
            if (expected == null) return true;
            return Equals(s["adaptiveScale"],true) &&
                   Equals(((Dictionary<string,object>)s["update"])["current"],expected);
        }
    }

    static int ValidateService() {
        using (var key = Registry.LocalMachine.OpenSubKey(@"SYSTEM\CurrentControlSet\Services\TailRemote"))
        using (var svc = new ServiceController("TailRemote")) {
            Require(key != null && String.Equals(key.GetValue("ImagePath") as string, "\"" + Exe + "\" --service",
                    StringComparison.OrdinalIgnoreCase) && Equals(key.GetValue("ObjectName"),"LocalSystem") &&
                    svc.Status == ServiceControllerStatus.Running && svc.DependentServices.Length == 0,
                    "Expected the running TailRemote Remote Unlock service in Program Files.");
        }
        int viewers;
        Require(Ready(null, out viewers), "Check that TailRemote is online, sharing a display and Direct Network is off.");
        return viewers;
    }

    static string ViewerNotice(int viewers) {
        if (viewers < 0) return "Any connected viewers will disconnect briefly.";
        if (viewers == 0) return "No viewers are connected right now.";
        if (viewers == 1) return "One connected viewer will disconnect briefly.";
        return viewers + " connected viewers will disconnect briefly.";
    }

    static bool NoticeStillApplies(int shown, int current) {
        // Older hosts without a count already warned about all viewers.
        return shown < 0 || (current >= 0 && current <= shown);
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
            int viewers;
            try { if (Ready(expected, out viewers)) return; } catch (WebException) { }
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
        Require(ViewerNotice(-1).StartsWith("Any ") && ViewerNotice(0).StartsWith("No ") &&
                ViewerNotice(1).StartsWith("One ") && ViewerNotice(3).StartsWith("3 "),
                "Viewer count message test failed.");
        Require(NoticeStillApplies(0, 0) && NoticeStillApplies(2, 1) && NoticeStillApplies(-1, 1) &&
                NoticeStillApplies(-1, -1) && !NoticeStillApplies(0, 1) && !NoticeStillApplies(1, 2) &&
                !NoticeStillApplies(1, -1), "Viewer count change test failed.");
        ReadPayload(null);
        var root = Path.Combine(Path.GetTempPath(), "TailRemote-test-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(root);
        try {
            RehearseSwitch(root);
        } finally {
            Regular(root);
            Directory.Delete(root, true);
        }
    }

    static void RehearseSwitch(string root) {
        Require(!UsesLocalKey("2.1.0") && !UsesLocalKey("2.1.0-adaptive.9") &&
                !UsesLocalKey("2.2.0-adaptive.10") && UsesLocalKey("2.4.0-adaptive.11") &&
                UsesLocalKey("2.4.0-adaptive.12"), "Local management version check failed.");
        var keyFile = Path.Combine(root, "local.key");
        var key = new string('a', 64);
        File.WriteAllText(keyFile, key + "\n", Encoding.ASCII);
        Require(ReadLocalKey(root) == key, "Local key read failed.");
        File.WriteAllText(keyFile, new string('b', 64), Encoding.ASCII);
        Require(ReadLocalKey(root) == new string('b', 64), "Local key rotation failed.");
        File.WriteAllText(keyFile, key + "0", Encoding.ASCII);
        Require(ReadLocalKey(root) == null, "Invalid local key accepted.");
        var live = Path.Combine(root, "current");
        var stage = Path.Combine(root, "stage");
        var backup = Path.Combine(root, "backup");
        var rules = Encoding.ASCII.GetBytes("# test only\r\n");
        Directory.CreateDirectory(live);
        File.WriteAllText(Path.Combine(live, "original"), "test");
        try {
            Prepare(live, rules, delegate {});
            throw new Exception("Staging reused an existing folder.");
        } catch (InvalidOperationException) {
            Require(File.Exists(Path.Combine(live, "original")), "Staging changed the existing folder.");
        }
        try {
            Prepare(stage, rules, delegate { throw new OperationCanceledException(); });
            throw new Exception("Staging ignored a canceled upgrade.");
        } catch (OperationCanceledException) {
            Require(!Directory.Exists(stage), "Canceled upgrade left a staging folder.");
        }
        Prepare(stage, rules, delegate {});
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
    }

    [STAThread]
    static int Main(string[] args) {
        bool test = args.Length == 1 && args[0] == "--self-test";
        bool check = args.Length == 1 && args[0] == "--check";
        if (args.Length != 0 && !test && !check) {
            Console.Error.WriteLine("Open Setup without arguments, or use --check to verify the upgrade.");
            return 2;
        }
        try {
            if (test) { Rehearse(); return 0; }
            ReadPayload(null);
            var peers = ViewerRules();
            int viewers = ValidateService();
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
                Package.Product + "?\n\n" + ViewerNotice(viewers) +
                " Setup will close the panel and tray and restart the host. Leave Tailscale running.\n\n" +
                "This build is unsigned. " + (VersionOf(Exe) == "2.1.0" ?
                "It will use the private viewer list prepared for this PC." : "Your trusted viewer list will be preserved.") +
                " The previous installation will be backed up.";
            if (MessageBox.Show(message, Title, MessageBoxButtons.OKCancel, MessageBoxIcon.Information,
                                MessageBoxDefaultButton.Button2) != DialogResult.OK) return 2;
            using (var guard = new Mutex(false, @"Global\TailRemoteAdaptiveUpgrade")) {
                Require(guard.WaitOne(0), "Another upgrade is already running.");
                Action review = delegate {
                    Require(ViewerRules().SequenceEqual(peers), "Viewer settings changed. Restart the upgrade.");
                    Require(NoticeStillApplies(viewers, ValidateService()),
                            "The connected viewer count increased or is no longer available. " +
                            "The host is still running. Reopen Setup to review the current connections.");
                };
                review();
                Prepare(stage, peers, delegate {
                    CloseInterface();
                    // Closing the panel and tray can take several seconds.
                    review();
                });
                Switch(Live, stage, backup, Stop, Start);
            }
            MessageBox.Show("The updated host is online. Reload open viewer tabs to use the new controls." +
                            "\n\nThe previous installation is in\n" + backup,
                            Title, MessageBoxButtons.OK, MessageBoxIcon.Information);
            return 0;
        } catch (Exception e) {
            if (test || check) Console.Error.WriteLine(e.Message);
            else MessageBox.Show(e.Message, Title, MessageBoxButtons.OK, MessageBoxIcon.Warning);
            return 1;
        }
    }
}
