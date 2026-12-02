using System.Diagnostics;

namespace BridgeTray;

internal sealed class CodexDesktopManager
{
    public Task<CodexDesktopStatus> GetStatusAsync()
    {
        var paths = new List<string>();
        foreach (var process in Process.GetProcessesByName("Codex"))
        {
            using (process)
            {
                try
                {
                    if (process.MainWindowHandle == IntPtr.Zero)
                    {
                        continue;
                    }

                    var path = process.MainModule?.FileName;
                    if (!string.IsNullOrWhiteSpace(path))
                    {
                        paths.Add(path);
                    }
                    else
                    {
                        paths.Add(@"fallback\app\Codex.exe");
                    }
                }
                catch
                {
                    paths.Add(@"fallback\app\Codex.exe");
                }
            }
        }

        foreach (var process in Process.GetProcessesByName("ChatGPT"))
        {
            using (process)
            {
                try
                {
                    if (process.MainWindowHandle == IntPtr.Zero)
                    {
                        continue;
                    }

                    var path = process.MainModule?.FileName;
                    if (path?.Contains(@"\WindowsApps\OpenAI.Codex_", StringComparison.OrdinalIgnoreCase) == true)
                    {
                        paths.Add(path);
                    }
                }
                catch
                {
                    // An inaccessible helper process is not the interactive Codex window.
                }
            }
        }

        return Task.FromResult(ClassifyExecutablePaths(paths));
    }

    internal static CodexDesktopStatus ClassifyExecutablePaths(IEnumerable<string> executablePaths)
    {
        var paths = executablePaths.ToArray();
        var uiCount = paths.Count(path =>
            (path.EndsWith(@"\app\Codex.exe", StringComparison.OrdinalIgnoreCase) ||
             path.EndsWith(@"\app\ChatGPT.exe", StringComparison.OrdinalIgnoreCase)) &&
            !path.Contains(@"\app\resources\", StringComparison.OrdinalIgnoreCase));
        var appServerCount = paths.Count(path =>
            path.EndsWith(@"\app\resources\codex.exe", StringComparison.OrdinalIgnoreCase) ||
            (path.Contains(@"\AppData\Local\OpenAI\Codex\bin\", StringComparison.OrdinalIgnoreCase) &&
             path.EndsWith(@"\codex.exe", StringComparison.OrdinalIgnoreCase)));

        return new CodexDesktopStatus
        {
            Installed = paths.Length > 0,
            Running = uiCount + appServerCount > 0,
            UiProcessCount = uiCount,
            AppServerProcessCount = appServerCount
        };
    }

    public async Task StartAsync()
    {
        var package = await PowerShellRunner.RunJsonAsync<CodexPackageStatus>(
            "Get-AppxPackage OpenAI.Codex -ErrorAction SilentlyContinue | Select-Object -First 1 PackageFamilyName, InstallLocation | ConvertTo-Json -Compress");
        if (package is null || string.IsNullOrWhiteSpace(package.PackageFamilyName))
        {
            throw new InvalidOperationException("Codex Desktop is not installed.");
        }

        await PowerShellRunner.RunAsync(
            $"Start-Process explorer.exe \"shell:AppsFolder\\{package.PackageFamilyName}!App\"");
    }

    public Task StopAsync()
    {
        return PowerShellRunner.RunAsync(
            """
            $procs = Get-CimInstance Win32_Process -ErrorAction SilentlyContinue |
              Where-Object {
                $_.ExecutablePath -like '*\OpenAI.Codex_*\app\Codex.exe' -or
                $_.ExecutablePath -like '*\OpenAI.Codex_*\app\ChatGPT.exe' -or
                $_.ExecutablePath -like '*\OpenAI.Codex_*\app\resources\codex.exe' -or
                $_.ExecutablePath -like '*\AppData\Local\OpenAI\Codex\bin\*\codex.exe'
              }
            foreach ($proc in $procs) {
              Stop-Process -Id $proc.ProcessId -Force -ErrorAction SilentlyContinue
            }
            """);
    }
}

internal sealed class CodexPackageStatus
{
    public string? InstallLocation { get; init; }
    public string? PackageFamilyName { get; init; }
}

internal sealed class CodexDesktopStatus
{
    public int AppServerProcessCount { get; init; }
    public bool Installed { get; init; }
    public string? InstallLocation { get; init; }
    public string? PackageFamilyName { get; init; }
    public bool Running { get; init; }
    public int UiProcessCount { get; init; }
}
