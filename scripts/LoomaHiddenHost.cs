using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Net;
using System.Net.NetworkInformation;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;

internal static class LoomaHiddenHost
{
    private const int DefaultPort = 43310;
    private const int GracefulStopMs = 4000;
    private static readonly Encoding Utf8 = new UTF8Encoding(false);

    private static int Main(string[] args)
    {
        var options = new Options();
        try
        {
            options.Parse(args);
            if (options.Probe)
            {
                // Verify Framework trust for the installation path without bringing up a service.
                Assembly.LoadFile(Assembly.GetExecutingAssembly().Location);
                return 0;
            }
            string instance = @"Local\LoomaPcDaemon_" + options.Port;
            if (options.Stop)
            {
                EventWaitHandle signal;
                if (!EventWaitHandle.TryOpenExisting(instance + "_Stop", out signal)) return 1;
                using (signal) return signal.Set() ? 0 : 1;
            }

            using (var singleton = new Mutex(false, instance))
            {
                try { if (!singleton.WaitOne(3000)) return 0; }
                catch (AbandonedMutexException) { }
                try
                {
                    using (var stop = new EventWaitHandle(false, EventResetMode.ManualReset, instance + "_Stop"))
                    {
                        return new Supervisor(options, stop).Run();
                    }
                }
                finally { singleton.ReleaseMutex(); }
            }
        }
        catch (Exception error)
        {
            if (!options.Stop && !options.Probe)
            {
                try
                {
                    string logs = options.Port > 0 && options.Port <= 65535
                        ? Path.Combine(InstanceDirectory(options.Port), "logs") : Path.GetTempPath();
                    Directory.CreateDirectory(logs);
                    new RotatingLog(Path.Combine(logs, "daemon.log")).Append(
                        DateTime.UtcNow.ToString("o", CultureInfo.InvariantCulture) + " Host failed: " + error.GetType().Name
                        + " HRESULT=0x" + error.HResult.ToString("x8", CultureInfo.InvariantCulture) + Environment.NewLine + error.StackTrace);
                }
                catch (Exception) { }
            }
            return 2;
        }
    }

    private static string InstanceDirectory(int port)
    {
        string local = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
        string looma = Path.Combine(local, "Looma");
        return port == DefaultPort ? looma : Path.Combine(looma, "instances", port.ToString(CultureInfo.InvariantCulture));
    }

    private sealed class Options
    {
        internal int Port;
        internal string Root;
        internal string Node;
        internal bool LanOnly;
        internal bool LoopbackOnly;
        internal bool Stop;
        internal bool Probe;

        internal void Parse(string[] args)
        {
            for (var i = 0; i < args.Length; i++)
            {
                switch (args[i])
                {
                    case "--port": Port = int.Parse(args[++i], CultureInfo.InvariantCulture); break;
                    case "--root": Root = Path.GetFullPath(args[++i]); break;
                    case "--node": Node = Path.GetFullPath(args[++i]); break;
                    case "--lan-only": LanOnly = true; break;
                    case "--loopback-only": LoopbackOnly = LanOnly = true; break;
                    case "--stop": Stop = true; break;
                    case "--probe": Probe = true; break;
                    default: throw new ArgumentException("Unknown host argument.");
                }
            }
            if (Port == 0) Port = DefaultPort;
            if (Port < 1 || Port > 65535) throw new ArgumentOutOfRangeException("port");
            if (!Probe && !Stop && (Root == null || Node == null)) throw new ArgumentException("Repository and Node paths are required.");
        }
    }

    private sealed class Supervisor
    {
        private readonly Options options;
        private readonly EventWaitHandle stop;
        private readonly string instanceDirectory;
        private readonly string logDirectory;
        private readonly string stateFile;
        private readonly RotatingLog daemonLog;
        private readonly RotatingLog outputLog;
        private readonly RotatingLog errorLog;
        private readonly int hostPid;
        private int? lastExitCode;

        internal Supervisor(Options options, EventWaitHandle stop)
        {
            this.options = options;
            this.stop = stop;
            instanceDirectory = InstanceDirectory(options.Port);
            logDirectory = Path.Combine(instanceDirectory, "logs");
            Directory.CreateDirectory(logDirectory);
            stateFile = Path.Combine(logDirectory, "daemon-state.json");
            daemonLog = new RotatingLog(Path.Combine(logDirectory, "daemon.log"));
            outputLog = new RotatingLog(Path.Combine(logDirectory, "server-stdout.log"));
            errorLog = new RotatingLog(Path.Combine(logDirectory, "server-stderr.log"));
            using (var process = Process.GetCurrentProcess()) hostPid = process.Id;
            try
            {
                var previous = Regex.Match(File.ReadAllText(stateFile), "\"lastExitCode\"\\s*:\\s*(-?[0-9]+)");
                int code;
                if (previous.Success && int.TryParse(previous.Groups[1].Value, out code)) lastExitCode = code;
            }
            catch (IOException) { }
        }

        internal int Run()
        {
            Log("Host started PID=" + hostPid + " Port=" + options.Port + " LanOnly=" + options.LanOnly);
            var retryDelayMs = 1000;
            try
            {
                while (!stop.WaitOne(0))
                {
                    if (PortInUse())
                    {
                        SaveState(null, null);
                        Log("Port already in use; watching for the existing listener to release it.");
                        while (!stop.WaitOne(1000) && PortInUse()) { }
                        continue;
                    }

                    var uptime = TimeSpan.Zero;
                    try { uptime = RunChild(); }
                    catch (Exception error)
                    {
                        var win32 = error as Win32Exception;
                        Log("Cannot supervise Node: " + error.GetType().Name + (win32 == null ? "" : " nativeCode=" + win32.NativeErrorCode));
                        SaveState(null, null);
                    }

                    if (uptime.TotalSeconds >= 60) retryDelayMs = 1000;
                    if (stop.WaitOne(0)) break;
                    Log("Restart scheduled after " + retryDelayMs + "ms.");
                    if (stop.WaitOne(retryDelayMs)) break;
                    retryDelayMs = Math.Min(15000, retryDelayMs * 2);
                }
                return 0;
            }
            finally
            {
                SaveState(null, null, false);
                Log("Host stopped.");
            }
        }

        private bool PortInUse()
        {
            return IPGlobalProperties.GetIPGlobalProperties().GetActiveTcpListeners().Any(endpoint => endpoint.Port == options.Port);
        }

        private TimeSpan RunChild()
        {
            var startInfo = CreateStartInfo();
            string tunnelToken = startInfo.EnvironmentVariables["CLOUDFLARED_TUNNEL_TOKEN"];
            var tail = new Queue<string>(20);
            using (var child = new Process { StartInfo = startInfo })
            using (var tree = new ChildJob())
            {
                child.OutputDataReceived += (sender, line) =>
                {
                    if (line.Data != null) outputLog.Append(Redact(line.Data, tunnelToken));
                };
                child.ErrorDataReceived += (sender, line) =>
                {
                    if (line.Data == null) return;
                    string text = Redact(line.Data, tunnelToken);
                    errorLog.Append(text);
                    lock (tail)
                    {
                        if (tail.Count == 20) tail.Dequeue();
                        tail.Enqueue(text);
                    }
                };

                child.Start();
                var uptime = Stopwatch.StartNew();
                DateTime startedAt = DateTime.UtcNow;
                int nodePid = child.Id;
                try { tree.Add(child.Handle); }
                catch (Win32Exception)
                {
                    if (!child.HasExited)
                    {
                        child.Kill();
                        child.WaitForExit();
                        throw;
                    }
                }
                child.BeginOutputReadLine();
                child.BeginErrorReadLine();
                Log("Node started PID=" + nodePid);
                SaveState(nodePid, startedAt);

                try
                {
                    WaitForChild(child, uptime);
                }
                finally
                {
                    // Closing the job also closes pipes inherited by surviving grandchildren.
                    tree.Dispose();
                    child.WaitForExit();
                    uptime.Stop();
                    lastExitCode = child.ExitCode;
                    Log(string.Format(CultureInfo.InvariantCulture, "Node exited PID={0} ExitCode={1} UptimeSeconds={2:F3}", nodePid, lastExitCode, uptime.Elapsed.TotalSeconds));
                    lock (tail)
                    {
                        Log("Node stderr tail (" + tail.Count + " lines)");
                        foreach (string line in tail) Log("  stderr | " + line);
                    }
                    SaveState(null, null);
                }
                return uptime.Elapsed;
            }
        }

        private void WaitForChild(Process child, Stopwatch uptime)
        {
            long nextCheck = 1000;
            bool everHealthy = false;
            int misses = 0;
            while (!child.WaitForExit(125))
            {
                if (stop.WaitOne(0))
                {
                    StopChild(child, "host stop requested");
                    return;
                }
                if (uptime.ElapsedMilliseconds < nextCheck) continue;
                nextCheck = uptime.ElapsedMilliseconds + 4000;
                if (Healthy())
                {
                    everHealthy = true;
                    misses = 0;
                }
                else if (everHealthy ? ++misses >= 5 : uptime.ElapsedMilliseconds >= 45000)
                {
                    StopChild(child, "local health check failed");
                    return;
                }
            }
        }

        private bool Healthy()
        {
            try
            {
                var request = (HttpWebRequest)WebRequest.Create("http://127.0.0.1:" + options.Port + "/health?lite=1");
                request.Proxy = null;
                request.AllowAutoRedirect = false;
                request.Timeout = request.ReadWriteTimeout = 2000;
                using (var response = (HttpWebResponse)request.GetResponse())
                using (var reader = new StreamReader(response.GetResponseStream()))
                {
                    char[] content = new char[2048];
                    int length = reader.ReadBlock(content, 0, content.Length);
                    string body = new string(content, 0, length);
                    return response.StatusCode == HttpStatusCode.OK && Regex.IsMatch(body, "\"ok\"\\s*:\\s*true") && Regex.IsMatch(body, "\"service\"\\s*:\\s*\"agent-control\"");
                }
            }
            catch (WebException error)
            {
                if (error.Response != null) error.Response.Dispose();
                return false;
            }
            catch (IOException) { return false; }
        }

        private void StopChild(Process child, string reason)
        {
            Log("Requesting graceful Node shutdown: " + reason);
            try
            {
                child.StandardInput.WriteLine("shutdown");
                child.StandardInput.Close();
            }
            catch (IOException) { }
            if (!child.WaitForExit(GracefulStopMs)) Log("Graceful shutdown timed out; cleaning up the child process tree.");
        }

        private ProcessStartInfo CreateStartInfo()
        {
            string tools = Path.Combine(options.Root, "tools");
            var start = new ProcessStartInfo(options.Node, "src/server.mjs")
            {
                WorkingDirectory = Path.Combine(options.Root, "pc-server"),
                UseShellExecute = false,
                CreateNoWindow = true,
                RedirectStandardInput = true,
                RedirectStandardOutput = true,
                RedirectStandardError = true,
                StandardOutputEncoding = Utf8,
                StandardErrorEncoding = Utf8
            };
            var env = start.EnvironmentVariables;
            env["HOST"] = options.LoopbackOnly ? "127.0.0.1" : "0.0.0.0";
            env["PORT"] = options.Port.ToString(CultureInfo.InvariantCulture);
            env["AGENT_CONTROL_DAEMON_CONTROL"] = "1";
            env["AGENT_CONTROL_LIFECYCLE_LOG"] = Path.Combine(logDirectory, "server-lifecycle.log");
            env["AGENT_CONTROL_DISABLE_TELEMETRY"] = "1";
            env["AGENT_CONTROL_TUNNEL_AUTO_RECONNECT"] = "1";
            env["AGENT_CONTROL_AUTO_TUNNEL"] = options.LanOnly ? "0" : "1";
            if (options.LanOnly)
            {
                env["AGENT_CONTROL_DISABLE_TUNNEL"] = "1";
                env["AGENT_CONTROL_DISABLE_RELAY"] = "1";
            }
            if (options.Port != DefaultPort) env["AGENT_CONTROL_DATA_DIR"] = Path.Combine(instanceDirectory, "data");
            if (options.LoopbackOnly && options.Port != DefaultPort)
            {
                env["AGENT_CONTROL_DISABLE_AUTO_UPDATE"] = "1";
                env["AGENT_CONTROL_DISABLE_AUTOMATIONS"] = "1";
                env["AGENT_CONTROL_STRICT_OFFICIAL_ACP"] = "1";
                env["AGENT_CONTROL_BG_HARVEST_AI"] = "0";
            }

            if (options.LanOnly)
            {
                env.Remove("CLOUDFLARED_TUNNEL_TOKEN");
                env.Remove("CLOUDFLARED_TUNNEL_CONFIG");
                env.Remove("AGENT_CONTROL_FIXED_PUBLIC_URL");
            }
            else
            {
                UseUserSetting(env, "CLOUDFLARED_TUNNEL_TOKEN");
                UseUserSetting(env, "CLOUDFLARED_TUNNEL_CONFIG");
                UseUserSetting(env, "AGENT_CONTROL_FIXED_PUBLIC_URL");
            }
            UseUserSetting(env, "AGENT_CONTROL_STRICT_OFFICIAL_ACP");
            UseUserSetting(env, "AGENT_CONTROL_BG_HARVEST_AI");
            string npmGlobal = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData), "npm");
            env["PATH"] = string.Join(";", new[] { Path.GetDirectoryName(options.Node), tools, npmGlobal, env["PATH"] });
            string local = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
            UseUserSetting(env, "CLOUDFLARED_BIN");
            UseInstalledExecutable(env, "AGY_BIN", Path.Combine(local, "agy", "bin", "agy.exe"));
            UseInstalledExecutable(env, "CLOUDFLARED_BIN", Path.Combine(tools, "cloudflared.exe"));
            string currentCodexBin = env["CODEX_BIN"];
            bool isStaleOrStoreCodex = string.IsNullOrWhiteSpace(currentCodexBin)
                || !File.Exists(currentCodexBin)
                || Regex.IsMatch(currentCodexBin, @"[\\/]WindowsApps[\\/]OpenAI\.Codex_[^\\/]+[\\/]", RegexOptions.IgnoreCase);
            if (isStaleOrStoreCodex)
            {
                if (!string.IsNullOrWhiteSpace(currentCodexBin) && !File.Exists(currentCodexBin))
                {
                    env.Remove("CODEX_BIN");
                }
                try
                {
                    string apps = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), "WindowsApps");
                    string codex = Directory.GetDirectories(apps, "OpenAI.Codex_*")
                        .OrderByDescending(path => Regex.Replace(Path.GetFileName(path), @"\d+", m => m.Value.PadLeft(10, '0')), StringComparer.OrdinalIgnoreCase)
                        .Select(path => Path.Combine(path, "app", "resources", "codex.exe"))
                        .FirstOrDefault(File.Exists);
                    if (!string.IsNullOrWhiteSpace(codex)) env["CODEX_BIN"] = codex;
                }
                catch (IOException) { }
                catch (UnauthorizedAccessException) { }
            }
            return start;
        }

        private static void UseInstalledExecutable(System.Collections.Specialized.StringDictionary env, string name, string path)
        {
            if (string.IsNullOrWhiteSpace(env[name]) && File.Exists(path)) env[name] = path;
        }

        private static void UseUserSetting(System.Collections.Specialized.StringDictionary env, string name)
        {
            if (!string.IsNullOrWhiteSpace(env[name])) return;
            string value = Environment.GetEnvironmentVariable(name, EnvironmentVariableTarget.User);
            if (!string.IsNullOrWhiteSpace(value)) env[name] = value;
        }

        private void Log(string text)
        {
            daemonLog.Append(DateTime.UtcNow.ToString("o", CultureInfo.InvariantCulture) + " " + text);
        }

        private void SaveState(int? nodePid, DateTime? startedAt, bool running = true)
        {
            string temp = stateFile + ".tmp";
            string json = string.Format(CultureInfo.InvariantCulture,
                "{{\"hostPid\":{0},\"nodePid\":{1},\"nodeStartedAt\":{2},\"lastExitCode\":{3}}}",
                running ? hostPid.ToString(CultureInfo.InvariantCulture) : "null",
                nodePid.HasValue ? nodePid.Value.ToString(CultureInfo.InvariantCulture) : "null",
                startedAt.HasValue ? "\"" + startedAt.Value.ToString("o", CultureInfo.InvariantCulture) + "\"" : "null",
                lastExitCode.HasValue ? lastExitCode.Value.ToString(CultureInfo.InvariantCulture) : "null");
            try
            {
                File.WriteAllText(temp, json, Utf8);
                if (File.Exists(stateFile)) File.Replace(temp, stateFile, null);
                else File.Move(temp, stateFile);
            }
            catch (IOException error) { Log("Cannot save host status: " + error.GetType().Name); }
            catch (UnauthorizedAccessException error) { Log("Cannot save host status: " + error.GetType().Name); }
        }
    }

    private static string Redact(string line, string tunnelToken)
    {
        if (!string.IsNullOrEmpty(tunnelToken)) line = line.Replace(tunnelToken, "[redacted]");
        line = Regex.Replace(line, @"(?i)(?:(?:https?://[^\s'""<>/]+)?[/]connect[/]|%2fconnect%2f)[^\s'""<>]+", "/connect/[redacted]");
        line = Regex.Replace(line, @"(?i)(?:\b(?:set[-_ ]?)?cookie|\bauthorization)\b[""']?\s*[:=]\s*.*", "[redacted header]");
        line = Regex.Replace(line, @"(?i)\b(?:[a-z][a-z0-9_.-]*[-_ ]?)?(?:token|(?:api[-_ ]?)key|secret|password)\b[""']?(?:\s*[:=]\s*|\s+)[""']?[^\s,;""'<>]+", "[redacted credential]");
        line = Regex.Replace(line, @"(?i)\bbearer\s+[a-z0-9._~+/=-]+|\b[a-z][a-z0-9+.-]*://[^\s/]+:[^\s/]+@", "[redacted credential]");
        line = Regex.Replace(line, @"[\p{L}\p{N}._%+\-]+@(?:[\p{L}\p{N}-]+\.)+[\p{L}]{2,}", "[redacted email]");
        return line.Length <= 16384 ? line : line.Substring(0, 16384) + " [truncated]";
    }

    private sealed class RotatingLog
    {
        private const int MaxBytes = 5 * 1024 * 1024;
        private const int Backups = 3;
        private readonly string path;
        private readonly object sync = new object();

        internal RotatingLog(string path) { this.path = path; }

        internal void Append(string line)
        {
            var bytes = Utf8.GetBytes(line + Environment.NewLine);
            lock (sync)
            {
                try
                {
                    var file = new FileInfo(path);
                    if (file.Exists && file.Length + bytes.Length > MaxBytes) Rotate();
                }
                // An open reader can briefly block a rename. Retain the new log line and retry rotation on the next write.
                catch (IOException) { }
                catch (UnauthorizedAccessException) { }
                try
                {
                    using (var stream = new FileStream(path, FileMode.Append, FileAccess.Write, FileShare.ReadWrite | FileShare.Delete))
                        stream.Write(bytes, 0, bytes.Length);
                }
                catch (IOException) { }
                catch (UnauthorizedAccessException) { }
            }
        }

        private void Rotate()
        {
            File.Delete(path + "." + Backups);
            for (var suffix = Backups - 1; suffix >= 1; suffix--)
            {
                string source = path + "." + suffix;
                if (File.Exists(source)) File.Move(source, path + "." + (suffix + 1));
            }
            File.Move(path, path + ".1");
        }
    }

    private sealed class ChildJob : IDisposable
    {
        private IntPtr handle;

        internal ChildJob()
        {
            handle = CreateJobObject(IntPtr.Zero, null);
            if (handle == IntPtr.Zero) throw new Win32Exception();
            var limits = new JobExtendedLimitInformation();
            limits.BasicLimitInformation.LimitFlags = 0x00002000; // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
            if (!SetInformationJobObject(handle, 9, ref limits, (uint)Marshal.SizeOf(typeof(JobExtendedLimitInformation))))
            {
                var error = new Win32Exception();
                Dispose();
                throw error;
            }
        }

        internal void Add(IntPtr process)
        {
            if (!AssignProcessToJobObject(handle, process)) throw new Win32Exception();
        }

        public void Dispose()
        {
            if (handle == IntPtr.Zero) return;
            CloseHandle(handle);
            handle = IntPtr.Zero;
        }

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern IntPtr CreateJobObject(IntPtr attributes, string name);
        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool SetInformationJobObject(IntPtr job, int infoClass, ref JobExtendedLimitInformation information, uint size);
        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool CloseHandle(IntPtr value);

        [StructLayout(LayoutKind.Sequential)]
        private struct JobExtendedLimitInformation
        {
            internal JobBasicLimitInformation BasicLimitInformation;
            internal ulong ReadOperations, WriteOperations, OtherOperations, ReadBytes, WriteBytes, OtherBytes;
            internal UIntPtr ProcessMemoryLimit, JobMemoryLimit, PeakProcessMemory, PeakJobMemory;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct JobBasicLimitInformation
        {
            internal long PerProcessUserTimeLimit, PerJobUserTimeLimit;
            internal uint LimitFlags;
            internal UIntPtr MinimumWorkingSetSize, MaximumWorkingSetSize;
            internal uint ActiveProcessLimit;
            internal UIntPtr Affinity;
            internal uint PriorityClass, SchedulingClass;
        }
    }
}
