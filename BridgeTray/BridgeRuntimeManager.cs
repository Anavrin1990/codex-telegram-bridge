using System.Diagnostics;
using System.Text.Json;

namespace BridgeTray;

internal sealed class BridgeRuntimeManager : IDisposable
{
    private const int StartVerificationDelayMs = 1500;
    private readonly bool _captureProcessOutput;
    private readonly WindowsJobObject? _jobObject;
    private readonly BridgeLifecycleGate _lifecycleGate = new();
    private Process? _managedBridgeProcess;
    private BridgeRuntimeStatus? _lastKnownStatus;
    private DateTimeOffset _lastFullScanUtc = DateTimeOffset.MinValue;
    private readonly object _sync = new();

    public BridgeRuntimeManager(string bridgeRoot, bool attachBridgeToHostJob = true)
    {
        _captureProcessOutput = attachBridgeToHostJob;
        _jobObject = attachBridgeToHostJob ? new WindowsJobObject() : null;
        BridgeRoot = bridgeRoot;
        IsInstalled = File.Exists(Path.Combine(BridgeRoot, "installed-runtime.json"));
        DataDirectory = IsInstalled
            ? Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                "CodexTelegramBridge", "user-data")
            : Path.Combine(BridgeRoot, "data");
        EnvironmentFilePath = Path.Combine(IsInstalled ? DataDirectory : BridgeRoot, ".env");
        DistEntryPoint = Path.Combine(BridgeRoot, "dist", "index.js");
        LogsDirectory = Path.Combine(IsInstalled ? DataDirectory : BridgeRoot, "logs");
        StdOutLogPath = Path.Combine(LogsDirectory, "bridge-stdout.log");
        StdErrLogPath = Path.Combine(LogsDirectory, "bridge-stderr.log");
    }

    public string BridgeRoot { get; }
    public bool IsInstalled { get; }
    public string DataDirectory { get; }
    public string EnvironmentFilePath { get; }
    public string DistEntryPoint { get; }
    public string LogsDirectory { get; }
    public string StdOutLogPath { get; }
    public string StdErrLogPath { get; }

    public async Task<BridgeRuntimeStatus> GetStatusAsync()
    {
        var processes = await FindBridgeProcessesAsync();
        var status = new BridgeRuntimeStatus(
            File.Exists(DistEntryPoint),
            BridgeRoot,
            processes.Count > 0,
            processes.Count,
            processes.Select(static process => process.ProcessId).ToArray());
        _lastKnownStatus = status;
        _lastFullScanUtc = DateTimeOffset.UtcNow;
        return status;
    }

    public Task<BridgeRuntimeStatus> GetStatusFastAsync()
    {
        lock (_sync)
        {
            if (_managedBridgeProcess is { HasExited: false } process)
            {
                return Task.FromResult(new BridgeRuntimeStatus(
                    File.Exists(DistEntryPoint), BridgeRoot, true, 1, [process.Id]));
            }

            if (_lastKnownStatus is not null &&
                DateTimeOffset.UtcNow - _lastFullScanUtc < TimeSpan.FromSeconds(5))
            {
                return Task.FromResult(_lastKnownStatus);
            }
        }

        return GetStatusAsync();
    }

    public Task StartBridgeAsync()
    {
        return _lifecycleGate.RunAsync(StartBridgeCoreAsync);
    }

    private async Task StartBridgeCoreAsync()
    {
        var status = await GetStatusAsync();
        if (status.Running)
        {
            return;
        }

        var startInfo = await CreateStartInfoAsync();
        Directory.CreateDirectory(LogsDirectory);

        var process = new Process
        {
            EnableRaisingEvents = true,
            StartInfo = startInfo
        };

        if (!process.Start())
        {
            throw new InvalidOperationException("Failed to start the Telegram bridge process.");
        }

        lock (_sync)
        {
            _managedBridgeProcess = process;
        }

        _jobObject?.AddProcess(process);

        process.Exited += (_, _) =>
        {
            lock (_sync)
            {
                if (ReferenceEquals(_managedBridgeProcess, process))
                {
                    _managedBridgeProcess = null;
                    _lastKnownStatus = new BridgeRuntimeStatus(
                        File.Exists(DistEntryPoint), BridgeRoot, false, 0, []);
                    _lastFullScanUtc = DateTimeOffset.UtcNow;
                }
            }
        };

        if (_captureProcessOutput)
        {
            _ = PumpStreamAsync(process.StandardOutput, StdOutLogPath);
            _ = PumpStreamAsync(process.StandardError, StdErrLogPath);
        }

        await Task.Delay(StartVerificationDelayMs);
        var verifiedStatus = await GetStatusAsync();
        if (!verifiedStatus.Running)
        {
            var errorTail = await ReadLogTailAsync(StdErrLogPath, 20);
            throw new InvalidOperationException(
                string.IsNullOrWhiteSpace(errorTail)
                    ? "Bridge process exited right after startup."
                    : $"Bridge process exited right after startup.{Environment.NewLine}{errorTail}");
        }
    }

    private async Task<ProcessStartInfo> CreateStartInfoAsync()
    {
        string nodePath;
        if (IsInstalled)
        {
            nodePath = Path.Combine(BridgeRoot, "runtime", "node.exe");
            foreach (var path in new[] { nodePath, DistEntryPoint,
                         Path.Combine(BridgeRoot, "node_modules", "dotenv", "package.json") })
            {
                if (!File.Exists(path))
                {
                    throw new FileNotFoundException("The installed Bridge runtime is incomplete. Run Setup again to repair it.", path);
                }
            }
        }
        else
        {
            await EnsureNodeModulesAsync();
            await EnsureBuildAsync();
            nodePath = await ResolveNodePathAsync();
        }

        var startInfo = new ProcessStartInfo
        {
            CreateNoWindow = true,
            FileName = nodePath,
            RedirectStandardError = _captureProcessOutput,
            RedirectStandardOutput = _captureProcessOutput,
            UseShellExecute = false,
            WorkingDirectory = IsInstalled ? DataDirectory : BridgeRoot
        };
        if (IsInstalled)
        {
            startInfo.Environment["BRIDGE_INSTALLED_RUNTIME"] = "1";
            startInfo.Environment["DATA_DIR"] = DataDirectory;
            startInfo.Environment["DOTENV_CONFIG_PATH"] = EnvironmentFilePath;
        }
        startInfo.ArgumentList.Add(DistEntryPoint);
        startInfo.ArgumentList.Add(BridgeProcessMatcher.Marker);
        return startInfo;
    }

    public Task StopBridgeAsync()
    {
        return _lifecycleGate.RunAsync(StopBridgeCoreAsync);
    }

    private async Task StopBridgeCoreAsync()
    {
        var processIds = (await FindBridgeProcessesAsync()).Select(static process => process.ProcessId).ToArray();
        if (processIds.Length == 0)
        {
            lock (_sync)
            {
                _managedBridgeProcess = null;
            }
            return;
        }

        var stopScript = string.Join(Environment.NewLine, new[]
        {
            $"$processIds = @({string.Join(", ", processIds)})",
            "foreach ($processId in $processIds) {",
            "  Stop-Process -Id $processId -Force -ErrorAction SilentlyContinue",
            "}"
        });
        await PowerShellRunner.RunAsync(stopScript);

        lock (_sync)
        {
            _managedBridgeProcess = null;
            _lastKnownStatus = new BridgeRuntimeStatus(
                File.Exists(DistEntryPoint), BridgeRoot, false, 0, []);
            _lastFullScanUtc = DateTimeOffset.UtcNow;
        }
    }

    public void OpenLogs()
    {
        Directory.CreateDirectory(LogsDirectory);
        Process.Start(new ProcessStartInfo
        {
            FileName = "explorer.exe",
            Arguments = $"\"{LogsDirectory}\"",
            UseShellExecute = true
        });
    }

    public void Dispose()
    {
        _jobObject?.Dispose();
        _lifecycleGate.Dispose();
    }

    private async Task EnsureBuildAsync()
    {
        if (!NeedsBuild())
        {
            return;
        }

        await RunProcessAndThrowOnFailureAsync("npm.cmd", "run build", BridgeRoot, "Bridge build failed.");
    }

    private async Task EnsureNodeModulesAsync()
    {
        if (Directory.Exists(Path.Combine(BridgeRoot, "node_modules")))
        {
            return;
        }

        await RunProcessAndThrowOnFailureAsync("npm.cmd", "install", BridgeRoot, "npm install failed for the bridge.");
    }

    private async Task<List<BridgeProcessInfo>> FindBridgeProcessesAsync()
    {
        var script = string.Join(Environment.NewLine, new[]
        {
            "$procs = Get-CimInstance Win32_Process -ErrorAction SilentlyContinue |",
            "  Where-Object {",
            "    $_.Name -match '^node(\\.exe)?$'",
            "  } |",
            "  Select-Object ProcessId, Name, CommandLine",
            "if (-not $procs) { '[]' } else { $procs | ConvertTo-Json -Compress }"
        });
        var json = (await PowerShellRunner.RunRawAsync(script)).Trim();
        if (string.IsNullOrWhiteSpace(json) || string.Equals(json, "null", StringComparison.OrdinalIgnoreCase))
        {
            return new List<BridgeProcessInfo>();
        }

        using var document = JsonDocument.Parse(json);
        var processes = document.RootElement.ValueKind switch
        {
            JsonValueKind.Array => JsonSerializer.Deserialize<List<BridgeProcessInfo>>(json) ?? new List<BridgeProcessInfo>(),
            JsonValueKind.Object => new List<BridgeProcessInfo>
            {
                JsonSerializer.Deserialize<BridgeProcessInfo>(json) ?? new BridgeProcessInfo()
            },
            _ => new List<BridgeProcessInfo>()
        };

        return processes
            .Where(process => BridgeProcessMatcher.Matches(process.Name, process.CommandLine, DistEntryPoint))
            .ToList();
    }

    private bool NeedsBuild()
    {
        if (!File.Exists(DistEntryPoint))
        {
            return true;
        }

        var distTimestamp = File.GetLastWriteTimeUtc(DistEntryPoint);
        return Directory.EnumerateFiles(Path.Combine(BridgeRoot, "src"), "*.ts", SearchOption.AllDirectories)
            .Select(File.GetLastWriteTimeUtc)
            .Any(sourceTimestamp => sourceTimestamp > distTimestamp);
    }

    private static async Task PumpStreamAsync(StreamReader reader, string targetPath)
    {
        await using var stream = new FileStream(targetPath, FileMode.Append, FileAccess.Write, FileShare.ReadWrite);
        await using var writer = new StreamWriter(stream) { AutoFlush = true };

        while (true)
        {
            var line = await reader.ReadLineAsync().ConfigureAwait(false);
            if (line is null)
            {
                break;
            }

            await writer.WriteLineAsync($"[{DateTimeOffset.Now:yyyy-MM-dd HH:mm:ss}] {line}").ConfigureAwait(false);
        }
    }

    private static async Task<string> ReadLogTailAsync(string path, int maxLines)
    {
        if (!File.Exists(path))
        {
            return string.Empty;
        }

        var lines = await File.ReadAllLinesAsync(path);
        return string.Join(Environment.NewLine, lines.TakeLast(maxLines));
    }

    private static async Task<string> ResolveNodePathAsync()
    {
        var output = await ProcessRunner.RunCaptureAsync("where.exe", "node", Environment.CurrentDirectory);
        var firstLine = output
            .Split(new[] { '\r', '\n' }, StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries)
            .FirstOrDefault();

        if (string.IsNullOrWhiteSpace(firstLine))
        {
            throw new InvalidOperationException("Node.js was not found in PATH.");
        }

        return firstLine;
    }

    private static async Task RunProcessAndThrowOnFailureAsync(string fileName, string arguments, string workingDirectory, string errorMessage)
    {
        var result = await ProcessRunner.RunResultAsync(fileName, arguments, workingDirectory);
        if (result.ExitCode == 0)
        {
            return;
        }

        throw new InvalidOperationException($"{errorMessage}{Environment.NewLine}{result.Output}");
    }
}

internal sealed record BridgeRuntimeStatus(
    bool Built,
    string BridgeRoot,
    bool Running,
    int ProcessCount,
    int[] ProcessIds);

internal sealed class BridgeProcessInfo
{
    public string? CommandLine { get; init; }
    public string? Name { get; init; }
    public int ProcessId { get; init; }
}
