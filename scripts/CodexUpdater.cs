using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Net;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text.RegularExpressions;
using System.Threading;

[assembly: AssemblyTitle("Codex Recovery Updater")]
[assembly: AssemblyProduct("Codex Desktop Rebuild")]
[assembly: AssemblyVersion("1.0.0.0")]

internal static class CodexUpdater
{
    private const string DefaultFeed = "https://github.com/anlifex/CodexDesktop-Rebuild/releases/download/windows-update-feed";
    // Keep in sync with DEFAULT_WINDOWS_UPDATE_PROXY_PREFIXES in patch-local-updater.js.
    private static readonly string[] DefaultProxyPrefixes = { "https://ghfast.top/", "https://gh-proxy.com/", "https://ghproxy.net/" };

    private static int Main(string[] args)
    {
        try { return Run(args); }
        finally { if (args.Contains("--temporary")) ScheduleSelfDelete(); }
    }

    private static int Run(string[] args)
    {
        try
        {
            if (args.Length > 0 && args[0].StartsWith("--maintenance-", StringComparison.Ordinal))
                return WindowsInstall.Run(args);
            if (!args.Contains("--temporary"))
            {
                RemoveStaleRecoveryCopies();
                string temporary = Path.Combine(Path.GetTempPath(), "CodexUpdater-recovery-" + Guid.NewGuid().ToString("N") + ".exe");
                File.Copy(Assembly.GetExecutingAssembly().Location, temporary, true);
                Process.Start(new ProcessStartInfo(temporary, "--temporary") { UseShellExecute = true });
                return 0;
            }

            if (!AllocConsole()) throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error(), "Could not open the recovery console");
            Console.Title = "Codex Recovery Updater " + UpdaterVersion();
            Console.WriteLine("Codex Recovery Updater " + UpdaterVersion());
            string root = FindInstallRoot();
            if (root == null) return Fail("Codex is not installed for the current user.");
            while (IsCodexRunning(root))
            {
                Console.WriteLine("Close Codex, then press Enter to retry. Type F to close it, or Q to quit.");
                string choice = Console.ReadLine();
                if (choice == null || choice.Equals("Q", StringComparison.OrdinalIgnoreCase)) return 1;
                if (choice.Equals("F", StringComparison.OrdinalIgnoreCase)) IsCodexRunning(root, true);
            }

            string feed = Environment.GetEnvironmentVariable("CODEX_REBUILD_UPDATE_URL") ?? DefaultFeed;
            string updateExe = Path.Combine(root, "Update.exe");
            Process existingUpdate = FindRunningUpdater(root);
            Console.WriteLine("Reading update feed...");
            string releases;
            try { releases = ReadReleaseFeed(feed); }
            catch (IOException) { if (existingUpdate == null) throw; releases = ""; }
            var packageSizes = ParsePackageSizes(releases);
            string logPath = Path.Combine(root, "Squirrel-Update.log");
            LocalFeed local = existingUpdate == null ? PrepareLocalFeed(root, feed, releases, true) : null;
            string error = RunUpdate(updateExe, local == null ? feed : local.Directory, root, packageSizes, logPath, existingUpdate);
            if (error != null && local != null && local.Delta)
            {
                Console.WriteLine("Delta update failed (" + error + ").");
                Console.WriteLine("Switching to the full package...");
                local = PrepareLocalFeed(root, feed, releases, false);
                error = RunUpdate(updateExe, local.Directory, root, packageSizes, logPath, null);
            }
            if (error != null) return Fail(error);
            Console.WriteLine("Update completed.");
            FinishRecoveryCleanup(root);

            Process.Start(new ProcessStartInfo(updateExe, "--processStart ChatGPT.exe") { UseShellExecute = false, CreateNoWindow = true });
            return 0;
        }
        catch (Exception error)
        {
            return Fail(error.Message);
        }
    }

    private static string RunUpdate(string updateExe, string feed, string root, Dictionary<string, long> packageSizes,
        string logPath, Process existingUpdate)
    {
        long logPosition = File.Exists(logPath) ? new FileInfo(logPath).Length : 0;
        if (existingUpdate != null) logPosition = Math.Max(0, logPosition - 65536);
        string pendingLog = "";
        Console.WriteLine(existingUpdate == null ? "Checking for updates..." :
            "Monitoring existing update (PID " + existingUpdate.Id + ")...");
        IntPtr job = CreateKillOnCloseJob();
        try
        {
            using (Process update = existingUpdate ?? Process.Start(new ProcessStartInfo(updateExe, "--update=\"" + feed + "\"")
            {
                UseShellExecute = false,
                CreateNoWindow = true,
            }))
            {
                if (!AssignProcessToJobObject(job, update.Handle))
                {
                    if (existingUpdate == null && !update.HasExited) update.Kill();
                    throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error(), "Could not bind Update.exe to the updater window");
                }
                var packages = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
                string stage = "Checking for updates";
                long reportedBytes = -1;
                int reportedPercent = -1;
                int progressWidth = 0;
                string lastDownloadError = null;
                do
                {
                    foreach (string line in ReadNewLogLines(logPath, ref logPosition, ref pendingLog))
                    {
                        const string downloading = "FileDownloader: Downloading file: ";
                        const string repacking = "DeltaPackageBuilder: Repacking into full package: ";
                        if (line.Contains(downloading))
                        {
                            string url = line.Substring(line.IndexOf(downloading) + downloading.Length).Trim();
                            string package = Path.GetFileName(new Uri(url).LocalPath);
                            bool retry = !packages.Add(package);
                            stage = "Downloading update packages";
                            if (progressWidth > 0) { Console.WriteLine(); progressWidth = 0; }
                            Console.WriteLine((retry ? "Retrying " : "Downloading ") + package);
                        }
                        else if (line.Contains(repacking))
                        {
                            packages.Clear();
                            stage = "Applying delta package";
                            if (progressWidth > 0) { Console.WriteLine(); progressWidth = 0; }
                            Console.WriteLine(stage + " (this can take several minutes)...");
                        }
                        else if (line.Contains("ApplyReleasesImpl: Writing files to app directory"))
                        {
                            packages.Clear();
                            stage = "Installing application files";
                            if (progressWidth > 0) { Console.WriteLine(); progressWidth = 0; }
                            Console.WriteLine(stage + "...");
                        }
                        else if (line.Contains("falling back to full updates"))
                        {
                            packages.Clear();
                            if (progressWidth > 0) { Console.WriteLine(); progressWidth = 0; }
                            Console.WriteLine("Delta download failed; trying the full package...");
                        }
                        if (line.Contains("Failed downloading URL:"))
                        {
                            lastDownloadError = line.Substring(line.IndexOf("Failed downloading URL:"));
                            if (progressWidth > 0) { Console.WriteLine(); progressWidth = 0; }
                            Console.WriteLine("Connection lost; waiting for a retry or full-package fallback...");
                        }
                    }

                    if (packages.Count > 0)
                    {
                        long bytes = 0, total = 0;
                        bool sizesKnown = true;
                        foreach (string package in packages)
                        {
                            string packagePath = Path.Combine(root, "packages", package);
                            if (File.Exists(packagePath)) bytes += new FileInfo(packagePath).Length;
                            long size;
                            if (packageSizes.TryGetValue(package, out size) && size > 0) total += size;
                            else sizesKnown = false;
                        }
                        if (reportedBytes >= 0 && bytes < reportedBytes)
                        {
                            if (progressWidth > 0) { Console.WriteLine(); progressWidth = 0; }
                            Console.WriteLine("Partial download was discarded; progress restarted.");
                        }
                        int percent = sizesKnown ? (int)Math.Min(100, bytes * 100 / total) : -1;
                        if (!Console.IsOutputRedirected && (bytes != reportedBytes || progressWidth == 0))
                        {
                            string progress = FormatProgress(bytes, sizesKnown ? total : 0);
                            Console.Write("\r" + progress.PadRight(progressWidth));
                            progressWidth = progress.Length;
                        }
                        else if (Console.IsOutputRedirected &&
                            (percent >= 0 && (reportedPercent < 0 || percent / 10 != reportedPercent / 10 || percent == 100 && reportedPercent != 100)
                             || percent < 0 && (reportedBytes < 0 || bytes / 10485760 > reportedBytes / 10485760)))
                            Console.WriteLine(FormatProgress(bytes, sizesKnown ? total : 0));
                        reportedBytes = bytes;
                        reportedPercent = percent;
                    }
                } while (!update.WaitForExit(1000));
                if (progressWidth > 0) Console.WriteLine();
                if (update.ExitCode != 0) return "Update.exe failed with exit code " + update.ExitCode +
                    (lastDownloadError == null ? ". See " + logPath : ": " + lastDownloadError);
            }
        }
        finally { CloseHandle(job); }
        return null;
    }

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool AllocConsole();

    // The release build stamps AssemblyInformationalVersion with the published rebuild version.
    private static string UpdaterVersion()
    {
        var attribute = (AssemblyInformationalVersionAttribute)Attribute.GetCustomAttribute(
            Assembly.GetExecutingAssembly(), typeof(AssemblyInformationalVersionAttribute));
        return attribute == null || string.IsNullOrEmpty(attribute.InformationalVersion) ? "dev" : attribute.InformationalVersion;
    }

    private static bool IsRecoveryCopy(string path)
    {
        string directory = Path.GetDirectoryName(Path.GetFullPath(path)) ?? "";
        return string.Equals(directory.TrimEnd(Path.DirectorySeparatorChar), Path.GetFullPath(Path.GetTempPath()).TrimEnd(Path.DirectorySeparatorChar),
                StringComparison.OrdinalIgnoreCase)
            && Regex.IsMatch(Path.GetFileName(path), @"^CodexUpdater-recovery-[0-9a-f]{32}\.exe$", RegexOptions.IgnoreCase);
    }

    // Copies from runs whose console was closed are left behind; running copies stay locked.
    private static void RemoveStaleRecoveryCopies()
    {
        try
        {
            foreach (string file in Directory.GetFiles(Path.GetTempPath(), "CodexUpdater-recovery-*.exe"))
            {
                if (!IsRecoveryCopy(file)) continue;
                try { File.Delete(file); } catch (IOException) { } catch (UnauthorizedAccessException) { }
            }
        }
        catch (IOException) { }
        catch (UnauthorizedAccessException) { }
    }

    private static void ScheduleSelfDelete()
    {
        try
        {
            string self = Assembly.GetExecutingAssembly().Location;
            if (string.IsNullOrEmpty(self) || !IsRecoveryCopy(self)) return;
            Process.Start(new ProcessStartInfo(Path.Combine(Environment.SystemDirectory, "cmd.exe"),
                "/d /c ping -n 3 127.0.0.1 >nul & del /f /q \"" + self + "\"")
            {
                UseShellExecute = false,
                CreateNoWindow = true,
                WorkingDirectory = Path.GetTempPath(),
            });
        }
        catch (Exception) { }
    }

    // Same order as the in-app updater: direct GitHub first, then the proxy prefixes
    // (CODEX_REBUILD_UPDATE_PROXY_PREFIXES overrides them; an empty value disables proxies).
    private static List<string> PackageUrls(string feed, string name)
    {
        string direct = feed.TrimEnd('/') + "/" + Uri.EscapeDataString(name);
        string setting = Environment.GetEnvironmentVariable("CODEX_REBUILD_UPDATE_PROXY_PREFIXES");
        IEnumerable<string> prefixes = setting == null ? DefaultProxyPrefixes
            : setting.Split(new[] { ';', ',', '\r', '\n' }, StringSplitOptions.RemoveEmptyEntries).Select(value => value.Trim());
        var proxies = new List<string>();
        foreach (string prefix in prefixes.Where(value => value.Length > 0).Distinct().Take(10))
        {
            Uri parsed;
            if (!Uri.TryCreate(prefix.Replace("{url}", direct), UriKind.Absolute, out parsed)
                || parsed.Scheme != Uri.UriSchemeHttp && parsed.Scheme != Uri.UriSchemeHttps) continue;
            proxies.Add(prefix.Contains("{url}") ? prefix.Replace("{url}", direct) : prefix.TrimEnd('/') + "/" + direct);
        }
        var urls = Environment.GetEnvironmentVariable("CODEX_REBUILD_UPDATE_PROXY_FIRST") == "1"
            ? proxies.Concat(new[] { direct }) : new[] { direct }.Concat(proxies);
        return urls.Distinct().ToList();
    }

    private static string FindInstallRoot()
    {
        string directory = Path.GetDirectoryName(Assembly.GetExecutingAssembly().Location);
        for (int depth = 0; depth < 3 && directory != null; depth++, directory = Path.GetDirectoryName(directory))
            if (File.Exists(Path.Combine(directory, "Update.exe"))) return directory;
        string local = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
        return new[] { Path.Combine(local, "Programs", "Codex"), Path.Combine(local, "Codex") }
            .FirstOrDefault(root => File.Exists(Path.Combine(root, "Update.exe")));
    }

    private static bool IsInstalledCodexPath(string root, string executable)
    {
        string installRoot = Path.GetFullPath(root).TrimEnd(Path.DirectorySeparatorChar);
        string path = Path.GetFullPath(executable);
        return (string.Equals(Path.GetDirectoryName(path), installRoot, StringComparison.OrdinalIgnoreCase)
                && (string.Equals(Path.GetFileName(path), "ChatGPT.exe", StringComparison.OrdinalIgnoreCase)
                    || string.Equals(Path.GetFileName(path), "Codex.exe", StringComparison.OrdinalIgnoreCase)))
            || path.StartsWith(installRoot + Path.DirectorySeparatorChar + "app-", StringComparison.OrdinalIgnoreCase);
    }

    private static bool IsCodexRunning(string root, bool forceClose = false)
    {
        bool running = false;
        foreach (Process process in Process.GetProcesses())
            using (process)
            {
                string executable;
                try { executable = process.MainModule.FileName; }
                catch (InvalidOperationException) { continue; }
                catch (System.ComponentModel.Win32Exception) { continue; }
                if (!IsInstalledCodexPath(root, executable)) continue;
                Console.WriteLine("{0} PID {1}: {2}", forceClose ? "Closing" : "Running", process.Id, executable);
                if (forceClose)
                {
                    try
                    {
                        process.Kill();
                        if (process.WaitForExit(5000)) Console.WriteLine("Closed PID " + process.Id);
                    }
                    catch (Exception error) { Console.Error.WriteLine("Could not close " + executable + ": " + error.Message); }
                }
                if (!process.HasExited) running = true;
            }
        return running;
    }

    private static bool IsInstalledUpdaterPath(string root, string executable)
    {
        return string.Equals(Path.GetFullPath(executable), Path.Combine(Path.GetFullPath(root), "Update.exe"),
            StringComparison.OrdinalIgnoreCase);
    }

    private static Process FindRunningUpdater(string root)
    {
        foreach (Process process in Process.GetProcessesByName("Update"))
        {
            try
            {
                if (!process.HasExited && IsInstalledUpdaterPath(root, process.MainModule.FileName)) return process;
            }
            catch (InvalidOperationException) { }
            catch (System.ComponentModel.Win32Exception) { }
            process.Dispose();
        }
        return null;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct JobLimits
    {
        public long PerProcessUserTimeLimit, PerJobUserTimeLimit;
        public uint LimitFlags;
        public UIntPtr MinimumWorkingSetSize, MaximumWorkingSetSize;
        public uint ActiveProcessLimit;
        public UIntPtr Affinity;
        public uint PriorityClass, SchedulingClass;
        public ulong ReadOperationCount, WriteOperationCount, OtherOperationCount;
        public ulong ReadTransferCount, WriteTransferCount, OtherTransferCount;
        public UIntPtr ProcessMemoryLimit, JobMemoryLimit, PeakProcessMemoryUsed, PeakJobMemoryUsed;
    }

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern IntPtr CreateJobObject(IntPtr securityAttributes, string name);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool SetInformationJobObject(IntPtr job, int infoClass, ref JobLimits limits, uint length);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
    [DllImport("kernel32.dll")]
    private static extern bool CloseHandle(IntPtr handle);

    private static IntPtr CreateKillOnCloseJob()
    {
        IntPtr job = CreateJobObject(IntPtr.Zero, null);
        if (job == IntPtr.Zero) throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
        var limits = new JobLimits { LimitFlags = 0x2000 }; // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
        if (!SetInformationJobObject(job, 9, ref limits, (uint)Marshal.SizeOf(typeof(JobLimits))))
        {
            int error = Marshal.GetLastWin32Error();
            CloseHandle(job);
            throw new System.ComponentModel.Win32Exception(error);
        }
        return job;
    }

    // The shipped updater targets .NET Framework, where HttpWebRequest is available without extra assemblies.
#pragma warning disable
    private static string ReadReleaseFeed(string feed)
    {
        ServicePointManager.SecurityProtocol |= (SecurityProtocolType)3072;
        Exception lastError = null;
        for (int attempt = 1; attempt <= 5; attempt++)
        {
            try
            {
                var request = (HttpWebRequest)WebRequest.Create(feed.TrimEnd('/') + "/RELEASES?t=" + DateTime.UtcNow.Ticks);
                request.Timeout = 15000;
                request.ReadWriteTimeout = 15000;
                using (var response = request.GetResponse())
                using (var reader = new StreamReader(response.GetResponseStream()))
                    return reader.ReadToEnd();
            }
            catch (WebException error)
            {
                lastError = error;
                Console.WriteLine("Update feed unavailable (attempt " + attempt + "/5): " + error.Message);
                if (attempt < 5) Thread.Sleep(3000);
            }
        }
        throw new IOException("Could not read update feed: " + lastError.Message, lastError);
    }
#pragma warning restore

    private sealed class FullPackage
    {
        public string Line, Name, Sha1, Version;
        public long Size;
    }

    private sealed class LocalFeed
    {
        public string Directory;
        public bool Delta;
    }

    private sealed class DeltaEdge
    {
        public string FromVersion, ToVersion, Name, Sha1;
        public long Size;
    }

    private sealed class DeltaManifest
    {
        public long SchemaVersion;
        public string LatestVersion, FullName, FullSha1, FullVersion;
        public long FullSize;
        public List<DeltaEdge> Deltas = new List<DeltaEdge>();
    }

    private static FullPackage ParseReleaseLine(string line)
    {
        string[] parts = line.Trim().TrimStart('﻿').Split(new[] { ' ' }, StringSplitOptions.RemoveEmptyEntries);
        long size;
        if (parts.Length != 3 || !parts[1].StartsWith("Codex-", StringComparison.OrdinalIgnoreCase)
            || !parts[1].EndsWith(".nupkg", StringComparison.OrdinalIgnoreCase)
            || Path.GetFileName(parts[1]) != parts[1] || parts[0].Length != 40
            || !parts[0].All(Uri.IsHexDigit) || !long.TryParse(parts[2], out size) || size <= 0) return null;
        string version = parts[1].Substring("Codex-".Length, parts[1].Length - "Codex-".Length - ".nupkg".Length);
        if (version.EndsWith("-full", StringComparison.OrdinalIgnoreCase)) version = version.Substring(0, version.Length - "-full".Length);
        else if (version.EndsWith("-delta", StringComparison.OrdinalIgnoreCase)) version = version.Substring(0, version.Length - "-delta".Length);
        if (version.Length == 0) return null;
        return new FullPackage { Line = string.Join(" ", parts), Name = parts[1], Sha1 = parts[0], Size = size, Version = version };
    }

    private static bool IsFullName(string name) { return name.EndsWith("-full.nupkg", StringComparison.OrdinalIgnoreCase); }
    private static bool IsDeltaName(string name) { return name.EndsWith("-delta.nupkg", StringComparison.OrdinalIgnoreCase); }

    private static FullPackage LatestFullPackage(string releases)
    {
        FullPackage latest = null;
        foreach (string line in releases.Split('\n'))
        {
            FullPackage package = ParseReleaseLine(line);
            if (package != null && IsFullName(package.Name)) latest = package;
        }
        if (latest == null) throw new InvalidDataException("Update feed has no valid full package.");
        return latest;
    }

    // Mirrors compareVersions in the in-app updater: X.Y.(Z+1)-rebuildNNNN sorts as X.Y.Z-rN.
    private static long[] ParseVersionParts(string value)
    {
        Match match = Regex.Match(value ?? "", @"^(\d+)\.(\d+)\.(\d+)-rebuild(\d{4})$", RegexOptions.IgnoreCase);
        if (match.Success)
            return new[] { long.Parse(match.Groups[1].Value), long.Parse(match.Groups[2].Value),
                long.Parse(match.Groups[3].Value) - 1, long.Parse(match.Groups[4].Value) };
        match = Regex.Match(value ?? "", @"^(\d+)\.(\d+)\.(\d+)(?:-r(\d+))?$", RegexOptions.IgnoreCase);
        if (match.Success)
            return new[] { long.Parse(match.Groups[1].Value), long.Parse(match.Groups[2].Value),
                long.Parse(match.Groups[3].Value), match.Groups[4].Success ? long.Parse(match.Groups[4].Value) : 0 };
        return null;
    }

    private static int CompareVersions(string a, string b)
    {
        long[] left = ParseVersionParts(a), right = ParseVersionParts(b);
        if (left == null || right == null)
        {
            left = Regex.Split(a ?? "", "[^0-9]+").Where(part => part.Length > 0).Select(long.Parse).ToArray();
            right = Regex.Split(b ?? "", "[^0-9]+").Where(part => part.Length > 0).Select(long.Parse).ToArray();
        }
        for (int i = 0; i < Math.Max(left.Length, right.Length); i++)
        {
            long x = i < left.Length ? left[i] : 0, y = i < right.Length ? right[i] : 0;
            if (x != y) return x < y ? -1 : 1;
        }
        return 0;
    }

    private static Dictionary<string, string> ParseJsonFields(string objectBody)
    {
        var fields = new Dictionary<string, string>(StringComparer.Ordinal);
        foreach (Match field in Regex.Matches(objectBody, "\"(\\w+)\"\\s*:\\s*(?:\"((?:[^\"\\\\]|\\\\.)*)\"|(-?\\d+))"))
            fields[field.Groups[1].Value] = field.Groups[2].Success ? field.Groups[2].Value : field.Groups[3].Value;
        return fields;
    }

    // delta-chain.json is generated by prepare-windows-update-feed.js; it only holds flat string/number objects.
    private static DeltaManifest ParseDeltaManifest(string text)
    {
        if (string.IsNullOrWhiteSpace(text)) return null;
        Match full = Regex.Match(text, "\"full\"\\s*:\\s*\\{([^{}]*)\\}");
        Match deltas = Regex.Match(text, "\"deltas\"\\s*:\\s*\\[([^\\[\\]]*)\\]");
        if (!full.Success || !deltas.Success) return null;
        string outer = text.Remove(deltas.Index, deltas.Length).Remove(full.Index < deltas.Index ? full.Index : full.Index - deltas.Length, full.Length);
        Dictionary<string, string> top = ParseJsonFields(outer), fullFields = ParseJsonFields(full.Groups[1].Value);
        long schema, fullSize;
        string latest;
        if (!top.ContainsKey("schemaVersion") || !long.TryParse(top["schemaVersion"], out schema)
            || !top.TryGetValue("latestVersion", out latest)
            || !fullFields.ContainsKey("size") || !long.TryParse(fullFields["size"], out fullSize)) return null;
        var manifest = new DeltaManifest { SchemaVersion = schema, LatestVersion = latest, FullSize = fullSize };
        fullFields.TryGetValue("fileName", out manifest.FullName);
        fullFields.TryGetValue("sha1", out manifest.FullSha1);
        fullFields.TryGetValue("version", out manifest.FullVersion);
        foreach (Match entry in Regex.Matches(deltas.Groups[1].Value, "\\{([^{}]*)\\}"))
        {
            Dictionary<string, string> fields = ParseJsonFields(entry.Groups[1].Value);
            string from, to, name, sha1, sizeText;
            long size;
            if (!fields.TryGetValue("fromVersion", out from) || !fields.TryGetValue("toVersion", out to)
                || !fields.TryGetValue("fileName", out name) || !fields.TryGetValue("sha1", out sha1)
                || !fields.TryGetValue("size", out sizeText) || !long.TryParse(sizeText, out size)) return null;
            manifest.Deltas.Add(new DeltaEdge { FromVersion = from, ToVersion = to, Name = name, Sha1 = sha1, Size = size });
        }
        return manifest;
    }

    // Same rules as selectReleasePlan in the in-app updater: a complete, continuous chain smaller than the full package.
    private static List<FullPackage> PlanDeltaChain(string releases, string manifestText, string currentVersion)
    {
        List<FullPackage> items = releases.Split('\n').Select(ParseReleaseLine).Where(item => item != null).ToList();
        FullPackage full = null;
        foreach (FullPackage item in items)
            if (IsFullName(item.Name) && (full == null || CompareVersions(item.Version, full.Version) > 0)) full = item;
        DeltaManifest manifest = ParseDeltaManifest(manifestText);
        if (full == null || manifest == null || manifest.SchemaVersion != 1 || manifest.LatestVersion != full.Version) return null;
        if (manifest.FullName != full.Name || !string.Equals(manifest.FullSha1, full.Sha1, StringComparison.OrdinalIgnoreCase)
            || manifest.FullSize != full.Size || manifest.FullVersion != full.Version) return null;
        for (int i = 0; i < manifest.Deltas.Count; i++)
            for (int j = 0; j < i; j++)
                if (CompareVersions(manifest.Deltas[i].FromVersion, manifest.Deltas[j].FromVersion) == 0) return null;

        string cursor = currentVersion;
        var chain = new List<FullPackage>();
        var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        long total = 0;
        while (CompareVersions(cursor, full.Version) < 0)
        {
            if (!seen.Add(cursor)) return null;
            string from = cursor;
            DeltaEdge edge = manifest.Deltas.FirstOrDefault(candidate => CompareVersions(candidate.FromVersion, from) == 0);
            if (edge == null || CompareVersions(edge.ToVersion, cursor) <= 0 || CompareVersions(edge.ToVersion, full.Version) > 0) return null;
            FullPackage delta = items.FirstOrDefault(candidate => IsDeltaName(candidate.Name) && candidate.Version == edge.ToVersion
                && candidate.Name == edge.Name && string.Equals(candidate.Sha1, edge.Sha1, StringComparison.OrdinalIgnoreCase)
                && candidate.Size == edge.Size);
            if (delta == null) return null;
            chain.Add(delta);
            total += delta.Size;
            cursor = edge.ToVersion;
        }
        if (CompareVersions(cursor, full.Version) != 0 || chain.Count == 0 || total >= full.Size) return null;
        return chain;
    }

    // Squirrel applies deltas on top of the newest full package recorded in packages\RELEASES.
    private static FullPackage LatestLocalPackage(string root)
    {
        string path = Path.Combine(root, "packages", "RELEASES");
        if (!File.Exists(path)) return null;
        FullPackage latest = null;
        foreach (string line in File.ReadAllLines(path))
        {
            FullPackage package = ParseReleaseLine(line);
            if (package == null || IsDeltaName(package.Name)) continue;
            if (latest == null || CompareVersions(package.Version, latest.Version) > 0) latest = package;
        }
        return latest;
    }

#pragma warning disable
    private static string ReadOptionalFeedFile(string feed, string name)
    {
        for (int attempt = 1; attempt <= 3; attempt++)
        {
            try
            {
                var request = (HttpWebRequest)WebRequest.Create(feed.TrimEnd('/') + "/" + name + "?t=" + DateTime.UtcNow.Ticks);
                request.Timeout = 15000;
                request.ReadWriteTimeout = 15000;
                using (var response = request.GetResponse())
                using (var reader = new StreamReader(response.GetResponseStream()))
                    return reader.ReadToEnd();
            }
            catch (WebException) { if (attempt < 3) Thread.Sleep(2000); }
            catch (IOException) { if (attempt < 3) Thread.Sleep(2000); }
        }
        return null;
    }
#pragma warning restore

    private static List<FullPackage> PlanRecoveryDeltas(string root, string feed, string releases)
    {
        FullPackage installed = LatestLocalPackage(root);
        if (installed == null) { Console.WriteLine("No installed base package was found; using the full package."); return null; }
        string manifest = ReadOptionalFeedFile(feed, "delta-chain.json");
        if (manifest == null) { Console.WriteLine("Delta chain is unavailable; using the full package."); return null; }
        List<FullPackage> chain = PlanDeltaChain(releases, manifest, installed.Version);
        if (chain == null) { Console.WriteLine("No complete delta chain from " + installed.Version + "; using the full package."); return null; }
        Console.WriteLine("Verifying installed base package " + installed.Name + "...");
        if (!MatchesPackage(Path.Combine(root, "packages", installed.Name), installed))
        {
            Console.WriteLine("Installed base package is missing or damaged; using the full package.");
            return null;
        }
        return chain;
    }

    private static string FormatMegabytes(long bytes) { return string.Format("{0:F1} MB", bytes / 1048576.0); }

    private static void ClearStaleDownloads(string directory, IEnumerable<string> keep)
    {
        var names = new HashSet<string>(keep, StringComparer.OrdinalIgnoreCase);
        foreach (string file in Directory.GetFiles(directory))
        {
            string name = Path.GetFileName(file);
            if (name.Equals("RELEASES", StringComparison.OrdinalIgnoreCase) || names.Contains(name)
                || name.EndsWith(".partial", StringComparison.OrdinalIgnoreCase) && names.Contains(name.Substring(0, name.Length - ".partial".Length)))
                continue;
            try { File.Delete(file); } catch (IOException) { } catch (UnauthorizedAccessException) { }
        }
    }

    // Same layout as the in-app updater: downloads resume from update-cache\<package>.partial,
    // so progress is shared between in-app updates and recovery runs.
    private static string CachePartialPath(string root, string name)
    {
        return Path.Combine(root, "update-cache", name + ".partial");
    }

    // After an update the in-app flow drops its sources; packages for the installed or older
    // versions are never needed again, wherever they were left behind.
    private static void FinishRecoveryCleanup(string root)
    {
        try { Directory.Delete(Path.Combine(root, "recovery-download"), true); }
        catch (IOException) { }
        catch (UnauthorizedAccessException) { }
        FullPackage installed = LatestLocalPackage(root);
        string cache = Path.Combine(root, "update-cache");
        if (installed == null || !Directory.Exists(cache)) return;
        foreach (string file in Directory.GetFiles(cache))
        {
            Match match = Regex.Match(Path.GetFileName(file), @"^Codex-(.+)-(?:full|delta)\.nupkg(?:\.partial)?$", RegexOptions.IgnoreCase);
            if (!match.Success || CompareVersions(match.Groups[1].Value, installed.Version) > 0) continue;
            try { File.Delete(file); } catch (IOException) { } catch (UnauthorizedAccessException) { }
        }
    }

    private static void DownloadVerified(string feed, string root, string directory, FullPackage package)
    {
        string complete = Path.Combine(directory, package.Name);
        string partial = CachePartialPath(root, package.Name);
        if (MatchesPackage(complete, package)) return;
        if (File.Exists(complete)) File.Delete(complete);
        Directory.CreateDirectory(Path.GetDirectoryName(partial));
        string legacyPartial = complete + ".partial";
        if (File.Exists(legacyPartial))
        {
            if (!File.Exists(partial) || new FileInfo(legacyPartial).Length > new FileInfo(partial).Length)
            {
                if (File.Exists(partial)) File.Delete(partial);
                File.Move(legacyPartial, partial);
            }
            else File.Delete(legacyPartial);
        }
        if (File.Exists(partial) && new FileInfo(partial).Length == package.Size && MatchesPackage(partial, package))
        {
            Console.WriteLine("Using cached " + package.Name + " (" + FormatMegabytes(package.Size) + ").");
            File.Move(partial, complete);
            return;
        }
        Console.WriteLine("Downloading " + package.Name + " (" + FormatMegabytes(package.Size) + ", resumes after connection loss)...");
        Exception lastError = null;
        List<string> urls = PackageUrls(feed, package.Name);
        for (int attempt = 1; attempt <= 30; attempt++)
        {
            string url = urls[(attempt - 1) % urls.Count];
            try
            {
                DownloadAttempt(url, partial, package.Size);
                if (new FileInfo(partial).Length < package.Size)
                    throw new IOException("Package download ended before all bytes arrived.");
                if (!MatchesPackage(partial, package))
                {
                    File.Delete(partial);
                    throw new InvalidDataException("Downloaded package failed SHA1 verification.");
                }
                File.Move(partial, complete);
                return;
            }
            catch (Exception error)
            {
                if (!(error is WebException || error is IOException || error is InvalidDataException)) throw;
                lastError = error;
                Console.WriteLine("\nDownload interrupted (attempt " + attempt + "/30, " + new Uri(url).Host + "): " + error.Message);
                if (attempt < 30) Thread.Sleep(3000);
            }
        }
        throw new IOException("Download could not complete; the partial file is saved for the next attempt. " + lastError.Message, lastError);
    }

    private static LocalFeed PrepareLocalFeed(string root, string feed, string releases, bool allowDelta)
    {
        FullPackage package = LatestFullPackage(releases);
        string directory = Path.Combine(root, "recovery-download");
        Directory.CreateDirectory(directory);
        string releasesPath = Path.Combine(directory, "RELEASES");
        string installedReleases = Path.Combine(root, "packages", "RELEASES");
        FullPackage local = LatestLocalPackage(root);
        bool installed = Directory.Exists(Path.Combine(root, "app-" + package.Version))
            && (File.Exists(installedReleases)
                && File.ReadAllLines(installedReleases).Any(line => string.Equals(line.Trim(), package.Line, StringComparison.OrdinalIgnoreCase))
                || local != null && CompareVersions(local.Version, package.Version) >= 0);
        if (installed)
        {
            Console.WriteLine("Latest version is already installed.");
            ClearStaleDownloads(directory, new string[0]);
            File.WriteAllText(releasesPath, package.Line + "\n");
            return new LocalFeed { Directory = directory, Delta = false };
        }

        List<FullPackage> chain = allowDelta ? PlanRecoveryDeltas(root, feed, releases) : null;
        if (chain != null)
        {
            Console.WriteLine("Using " + chain.Count + " delta package(s), " + FormatMegabytes(chain.Sum(item => item.Size))
                + " instead of the " + FormatMegabytes(package.Size) + " full package.");
            ClearStaleDownloads(directory, chain.Select(item => item.Name));
            foreach (FullPackage delta in chain) DownloadVerified(feed, root, directory, delta);
            // The full entry lets Squirrel size-check the chain; it is only fetched if the deltas fail.
            File.WriteAllText(releasesPath, string.Join("\n", chain.Select(item => item.Line)) + "\n" + package.Line + "\n");
            Console.WriteLine("Delta packages verified; installing from local files...");
            return new LocalFeed { Directory = directory, Delta = true };
        }

        ClearStaleDownloads(directory, new[] { package.Name });
        DownloadVerified(feed, root, directory, package);
        File.WriteAllText(releasesPath, package.Line + "\n");
        Console.WriteLine("Package verified; installing from local file...");
        return new LocalFeed { Directory = directory, Delta = false };
    }

#pragma warning disable
    private static void DownloadAttempt(string url, string partial, long size)
    {
        long offset = File.Exists(partial) ? new FileInfo(partial).Length : 0;
        if (offset > size) { File.Delete(partial); offset = 0; }
        if (offset == size) return;
        var request = (HttpWebRequest)WebRequest.Create(url);
        request.Timeout = 20000;
        request.ReadWriteTimeout = 30000;
        if (offset > 0) request.AddRange(offset);
        using (var response = (HttpWebResponse)request.GetResponse())
        {
            if (offset > 0 && response.StatusCode != HttpStatusCode.PartialContent)
                throw new InvalidDataException("Server ignored the resume request.");
            string contentRange = response.Headers["Content-Range"];
            if (offset > 0 && (contentRange == null || !contentRange.StartsWith("bytes " + offset + "-", StringComparison.Ordinal)))
                throw new InvalidDataException("Server returned the wrong byte range.");
            using (var input = response.GetResponseStream())
            using (var output = new FileStream(partial, FileMode.Append, FileAccess.Write, FileShare.Read))
            {
                byte[] buffer = new byte[131072];
                int count;
                DateTime nextReport = DateTime.MinValue;
                while ((count = input.Read(buffer, 0, buffer.Length)) > 0)
                {
                    output.Write(buffer, 0, count);
                    if (DateTime.UtcNow < nextReport) continue;
                    Console.Write("\r" + FormatProgress(output.Length, size));
                    nextReport = DateTime.UtcNow.AddSeconds(1);
                }
                Console.WriteLine("\r" + FormatProgress(output.Length, size));
            }
        }
    }
#pragma warning restore

    private static bool MatchesPackage(string path, FullPackage package)
    {
        if (!File.Exists(path) || new FileInfo(path).Length != package.Size) return false;
        using (var stream = File.OpenRead(path))
        using (var sha1 = SHA1.Create())
            return string.Equals(BitConverter.ToString(sha1.ComputeHash(stream)).Replace("-", ""), package.Sha1,
                StringComparison.OrdinalIgnoreCase);
    }

    private static Dictionary<string, long> ParsePackageSizes(string releases)
    {
        var sizes = new Dictionary<string, long>(StringComparer.OrdinalIgnoreCase);
        foreach (string line in releases.Split('\n'))
        {
            string[] parts = line.Trim().Split(new[] { ' ' }, StringSplitOptions.RemoveEmptyEntries);
            long size;
            if (parts.Length >= 3 && long.TryParse(parts[2], out size)) sizes[parts[1]] = size;
        }
        return sizes;
    }

    private static string FormatProgress(long bytes, long total)
    {
        if (total <= 0) return string.Format("Downloaded {0:F1} MB", bytes / 1048576.0);
        int percent = (int)Math.Min(100, bytes * 100 / total);
        int filled = percent * 30 / 100;
        return string.Format("Downloading [{0}{1}] {2}% ({3:F1}/{4:F1} MB)",
            new string('#', filled), new string('-', 30 - filled), percent,
            bytes / 1048576.0, total / 1048576.0);
    }

    private static string[] ReadNewLogLines(string path, ref long position, ref string pending)
    {
        if (!File.Exists(path)) return new string[0];
        try
        {
            using (var stream = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete))
            {
                if (stream.Length < position) { position = 0; pending = ""; }
                stream.Position = position;
                using (var reader = new StreamReader(stream))
                {
                    string content = pending + reader.ReadToEnd();
                    position = stream.Position;
                    int lastNewline = content.LastIndexOf('\n');
                    if (lastNewline < 0) { pending = content; return new string[0]; }
                    pending = content.Substring(lastNewline + 1);
                    return content.Substring(0, lastNewline).Split(new[] { '\n' }, StringSplitOptions.RemoveEmptyEntries);
                }
            }
        }
        catch (IOException) { return new string[0]; }
    }

    private static int Fail(string message)
    {
        Console.Error.WriteLine("Codex update failed: " + message);
        Console.Error.WriteLine("Press Enter to close.");
        Console.ReadLine();
        return 1;
    }
}
