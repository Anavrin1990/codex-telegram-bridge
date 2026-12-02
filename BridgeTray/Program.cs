using System.Text.Json;
using System.Threading;

namespace BridgeTray;

internal static class Program
{
    private static Mutex? _singleInstanceMutex;
    private static bool _ownsSingleInstanceMutex;

    [STAThread]
    private static void Main(string[] args)
    {
        if (Mutex.TryOpenExisting("CodexTelegramBridge.Installation", out var installerMutex))
        {
            installerMutex.Dispose();
            Environment.ExitCode = 2;
            return;
        }
        ApplicationConfiguration.Initialize();

        try
        {
            var bridgeRoot = BridgeWorkspaceLocator.FindBridgeRoot(AppContext.BaseDirectory);
            var runtime = new BridgeRuntimeManager(
                bridgeRoot,
                BridgeProcessLifetime.ShouldAttachToHostJob(args.Length == 0));
            var codex = new CodexDesktopManager();
            var autostart = new AutostartManager();

            if (args.Length > 0)
            {
                NativeConsole.AttachToParentConsoleIfNeeded();
                RunCliMode(args, runtime, codex, autostart).GetAwaiter().GetResult();
                runtime.Dispose();
                return;
            }

            _singleInstanceMutex = new Mutex(true, "CodexTelegramBridge.BridgeTray.SingleInstance", out var createdNew);
            _ownsSingleInstanceMutex = createdNew;
            if (!createdNew)
            {
                return;
            }

            Application.Run(new BridgeControlForm(runtime, codex, autostart));
        }
        finally
        {
            if (_singleInstanceMutex is not null)
            {
                if (_ownsSingleInstanceMutex)
                {
                    _singleInstanceMutex.ReleaseMutex();
                }
                _singleInstanceMutex.Dispose();
                _singleInstanceMutex = null;
                _ownsSingleInstanceMutex = false;
            }
        }
    }

    private static async Task RunCliMode(
        string[] args,
        BridgeRuntimeManager runtime,
        CodexDesktopManager codex,
        AutostartManager autostart)
    {
        var command = args[0].ToLowerInvariant();

        switch (command)
        {
            case "--status-json":
                await WriteJsonAsync(new
                {
                    autostartEnabled = autostart.IsEnabled(),
                    bridge = await runtime.GetStatusAsync(),
                    codex = await codex.GetStatusAsync(),
                    bridgeRoot = runtime.BridgeRoot,
                    executablePath = ExecutableLocator.GetPreferredExecutablePath()
                });
                return;
            case "--start-bridge":
                await runtime.StartBridgeAsync();
                await WriteJsonAsync(await runtime.GetStatusAsync());
                return;
            case "--stop-bridge":
                await runtime.StopBridgeAsync();
                await WriteJsonAsync(await runtime.GetStatusAsync());
                return;
            case "--start-codex":
                await codex.StartAsync();
                await WriteJsonAsync(await codex.GetStatusAsync());
                return;
            case "--stop-codex":
                await codex.StopAsync();
                await WriteJsonAsync(await codex.GetStatusAsync());
                return;
            case "--autostart-on":
                autostart.Enable();
                await WriteJsonAsync(new { autostartEnabled = true });
                return;
            case "--autostart-off":
                autostart.Disable();
                await WriteJsonAsync(new { autostartEnabled = false });
                return;
            case "--check-updates" when args.Length == 1 && runtime.IsInstalled:
                await WriteJsonAsync(await new InstalledFeatures(runtime.BridgeRoot, runtime.DataDirectory).CheckAsync());
                return;
            case "--download-update" when args.Length == 2 && runtime.IsInstalled:
                await WriteJsonAsync(await new InstalledFeatures(runtime.BridgeRoot, runtime.DataDirectory).DownloadAsync(args[1]));
                return;
            case "--help":
            case "-h":
            case "/?":
                Console.WriteLine("""
                    BridgeTray options:
                      --status-json
                      --start-bridge
                      --stop-bridge
                      --start-codex
                      --stop-codex
                      --autostart-on
                      --autostart-off
                      --check-updates                 (installed version)
                      --download-update <version>      (download only, does not install)
                    """);
                return;
            default:
                throw new InvalidOperationException($"Unknown argument: {command}");
        }
    }

    private static Task WriteJsonAsync(object value)
    {
        var json = JsonSerializer.Serialize(value, new JsonSerializerOptions { WriteIndented = true });
        Console.WriteLine(json);
        return Task.CompletedTask;
    }
}
