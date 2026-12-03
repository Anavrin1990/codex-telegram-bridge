using System.Reflection;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Imaging;
using System.IO;
using System.Runtime.InteropServices;
using System.Windows.Automation;
using System.Windows.Forms;
using Microsoft.Win32;

namespace BridgeTray.Tests;

internal static class Program
{
    [STAThread]
    private static int Main(string[] args)
    {
        if (args.Length == 6 && args[0] == "--update-helper-fixture")
        {
            if (Environment.GetEnvironmentVariable("GITHUB_ACTIONS") != "true") return 1;
            var language = new BridgeTray.UiLanguage(args[4], System.Globalization.CultureInfo.GetCultureInfo("en-US"));
            BridgeTray.UpdateInstaller.Queue(new(args[5], args[1], args[2]), args[3], args[4], language);
            return 0;
        }
        if (args.SequenceEqual(["--runtime-layout-tests"], StringComparer.OrdinalIgnoreCase))
        {
            var processFailures = new List<string>();
            AssertBridgeProcessMatching(processFailures);
            AssertCliOutputIsBomFree(processFailures);
            AssertUiLanguagePreference(processFailures);
            AssertLocalizedTrayControls(processFailures);
            AssertTrayUpdateWorkflowAsync(processFailures).GetAwaiter().GetResult();
            AssertUpdateTrayTooltip(processFailures);
            AssertUpdateProgressWindow(processFailures);
            AssertReleaseIcons(processFailures);
            if (processFailures.Count != 0)
            {
                Console.Error.WriteLine(string.Join(Environment.NewLine, processFailures));
                return 1;
            }
            return RunRuntimeLayoutTests();
        }

        if (args.SequenceEqual(["--published"], StringComparer.OrdinalIgnoreCase))
        {
            Assembly.LoadFrom(Path.Combine(FindBridgeRoot()!, "tray-dist", "BridgeTray.dll"));
        }
        if (args.SequenceEqual(["--smoke-tray"], StringComparer.OrdinalIgnoreCase))
        {
            return RunTraySmokeTest();
        }

        if (args.SequenceEqual(["--probe-system-icon"], StringComparer.OrdinalIgnoreCase))
        {
            return RunSystemIconProbe();
        }

        if (args.SequenceEqual(["--smoke-tray-visual"], StringComparer.OrdinalIgnoreCase))
        {
            return RunVisualTraySmokeTest();
        }

        var failures = new List<string>();
        Console.Error.WriteLine("Running Windows startup approval...");
        AssertStartupApproval(failures);
        Console.Error.WriteLine("Running duplicate tray launch...");
        AssertDuplicateTrayLaunch(failures);

        Console.Error.WriteLine("Running tray icon asset...");
        AssertTrayIconUsesSharedApplicationAsset(failures);
        Console.Error.WriteLine("Running stream pump...");
        AssertPumpStreamDoesNotBlockCaller(failures);
        Console.Error.WriteLine("Running native tray integration...");
        AssertBridgeControlFormUsesNativeTrayIntegration(failures);
        AssertTrayButtonsFitWindow(failures);
        Console.Error.WriteLine("Running failed tray action...");
        AssertFailedTrayActionDoesNotEscapeEventHandler(failures);
        Console.Error.WriteLine("Running bridge process matching...");
        AssertBridgeProcessMatching(failures);
        Console.Error.WriteLine("Running manual launchers...");
        AssertManualLaunchersRemainTrayCompatible(failures);
        Console.Error.WriteLine("Running lifecycle gate...");
        AssertLifecycleGateSerializesOperations(failures);
        Console.Error.WriteLine("Running Codex lifecycle policy...");
        AssertCodexLifecyclePolicy(failures);
        Console.Error.WriteLine("Running lightweight Codex process detection...");
        AssertCodexProcessClassification(failures);
        AssertBridgeLifetime(true, true, "Tray-host завершает свой bridge при выходе", failures);
        AssertBridgeLifetime(false, false, "CLI не завершает bridge при завершении команды", failures);
        Console.Error.WriteLine("All assertions completed.");

        if (failures.Count > 0)
        {
            Console.Error.WriteLine(string.Join(Environment.NewLine, failures));
            return 1;
        }

        Console.WriteLine("BridgeTray integration tests passed.");
        return 0;
    }

    private static void AssertCliOutputIsBomFree(List<string> failures)
    {
        var native = Assembly.Load("BridgeTray").GetType("BridgeTray.NativeConsole")!;
        var createWriter = native.GetMethod("CreateWriter", BindingFlags.NonPublic | BindingFlags.Static)!;
        using var output = new MemoryStream();
        using var writer = (StreamWriter)createWriter.Invoke(null, [output])!;
        const string status = "{\"status\":\"Готово\"}";
        writer.Write(status);
        if (!output.ToArray().SequenceEqual(System.Text.Encoding.UTF8.GetBytes(status)))
            failures.Add("Tray agent CLI stdout must emit UTF-8 JSON without a byte order mark.");
    }

    private static void AssertUiLanguagePreference(List<string> failures)
    {
        var root = Path.Combine(Path.GetTempPath(), "bridge-ui-language-" + Guid.NewGuid().ToString("N"));
        var type = Assembly.Load("BridgeTray").GetType("BridgeTray.UiLanguage");
        if (type is null) { failures.Add("Russian and English tray preferences are not implemented."); return; }
        object New(string windowsLanguage) => Activator.CreateInstance(type, root,
            System.Globalization.CultureInfo.GetCultureInfo(windowsLanguage))!;
        string Translate(object instance) => (string)type.GetMethod("Text")!.Invoke(instance, ["Check for updates", "Проверить обновления"])!;
        void Select(object instance, string mode) => type.GetMethod("Select")!.Invoke(instance, [mode]);
        try
        {
            var russian = New("ru-RU");
            if (Translate(russian) != "Проверить обновления" || Directory.Exists(root))
                failures.Add("Auto language should follow Windows without creating user-data.");
            if (Translate(New("de-DE")) != "Check for updates")
                failures.Add("Unsupported Windows languages should use English.");
            Select(russian, "en");
            if (Translate(russian) != "Check for updates" || Translate(New("ru-RU")) != "Check for updates")
                failures.Add("English override should take effect immediately and survive restart.");
            Select(russian, "ru");
            if (Translate(New("en-US")) != "Проверить обновления")
                failures.Add("Russian override should survive restart on English Windows.");
            Select(russian, "auto");
            if (Translate(New("en-US")) != "Check for updates" || Translate(New("ru-RU")) != "Проверить обновления")
                failures.Add("Returning to system language should clear the override.");
            File.WriteAllText(Path.Combine(root, "tray-language"), "unknown-language");
            if (Translate(New("ru-RU")) != "Проверить обновления")
                failures.Add("Invalid preferences should fall back to the Windows language.");
        }
        finally
        {
            if (Directory.Exists(root)) Directory.Delete(root, true);
        }
    }

    private static void AssertLocalizedTrayControls(List<string> failures)
    {
        var assembly = Assembly.Load("BridgeTray");
        var root = Path.Combine(Path.GetTempPath(), "bridge-localized-controls-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(root);
        File.WriteAllText(Path.Combine(root, "package.json"), """{"version":"1.2.3"}""");
        using var runtime = (IDisposable)Create(assembly, "BridgeTray.BridgeRuntimeManager", root, false);
        using var form = (Form)Create(assembly, "BridgeTray.BridgeControlForm", runtime,
            Create(assembly, "BridgeTray.CodexDesktopManager"), Create(assembly, "BridgeTray.AutostartManager"));
        var type = form.GetType();
        var menu = (ContextMenuStrip)type.GetField("_trayMenu", BindingFlags.Instance | BindingFlags.NonPublic)!.GetValue(form)!;
        var icon = (NotifyIcon)type.GetField("_trayIcon", BindingFlags.Instance | BindingFlags.NonPublic)!.GetValue(form)!;
        icon.Visible = false;
        try
        {
            var status = Create(assembly, "BridgeTray.TrayStatusSnapshot", true, true, 1, true, 1, 1);
            type.GetMethod("UpdateStatus")!.Invoke(form, [status]);
            var language = menu.Items.OfType<ToolStripMenuItem>().Single(x => x.Text?.Contains("Language") == true);
            if (!ReferenceEquals(icon.ContextMenuStrip, menu) || (!SystemInformation.HighContrast &&
                (menu.Renderer.GetType().Name != "FluentMenuRenderer" || language.DropDown.Renderer.GetType() != menu.Renderer.GetType())))
                failures.Add("The main menu and submenu should share the Fluent renderer and stay attached to the native NotifyIcon.");
            language.DropDownItems.OfType<ToolStripMenuItem>().Single(x => x.Text == "Русский").PerformClick();
            if (menu.Items[0].Text != "Версия 1.2.3" ||
                !Descendants(form).OfType<Label>().Any(x => x.Text == "1.2.3"))
                failures.Add("The installed version must be visible in the Russian tray menu and form without a network check.");
            if (icon.Text != "Codex Telegram Bridge 1.2.3: работает")
                failures.Add("The standard tray tooltip did not show the installed version.");
            if (!menu.Items.OfType<ToolStripMenuItem>().Any(x => x.Text == "Бридж: работает (1)") ||
                !menu.Items.OfType<ToolStripMenuItem>().Any(x => x.Text == "Открыть окно") ||
                !Descendants(form).OfType<Button>().Any(x => x.Text == "Остановить бридж"))
                failures.Add("Russian locale did not update the live tray menu, status and form buttons.");
            foreach (var button in Descendants(form).OfType<Button>())
                if (TextRenderer.MeasureText(button.Text, button.Font).Width > button.ClientSize.Width)
                    failures.Add($"Localized button '{button.Text}' is clipped.");

            language.DropDownItems.OfType<ToolStripMenuItem>().Single(x => x.Text == "English").PerformClick();
            if (menu.Items[0].Text != "Version 1.2.3")
                failures.Add("Changing tray language must also relocalize the installed version.");
            if (icon.Text != "Codex Telegram Bridge 1.2.3: running")
                failures.Add("The installed version was lost after switching the tooltip language.");
            if (!menu.Items.OfType<ToolStripMenuItem>().Any(x => x.Text == "Bridge: running (1)") ||
                !Descendants(form).OfType<Button>().Any(x => x.Text == "Stop bridge"))
                failures.Add("English locale did not restore the live tray menu and form buttons.");
            if (Environment.GetEnvironmentVariable("GITHUB_ACTIONS") == "true")
            {
                typeof(NotifyIcon).GetMethod("OnDoubleClick", BindingFlags.Instance | BindingFlags.NonPublic)!.Invoke(icon, [EventArgs.Empty]);
                if (!form.Visible) failures.Add("The native tray double-click no longer opens the form.");
                form.Hide();
            }
        }
        finally
        {
            type.GetMethod("OnFormClosed", BindingFlags.Instance | BindingFlags.NonPublic | BindingFlags.DeclaredOnly)!.Invoke(form, null);
            if (Directory.Exists(root)) Directory.Delete(root, true);
        }

        static IEnumerable<Control> Descendants(Control control) => control.Controls.Cast<Control>()
            .SelectMany(child => Descendants(child).Prepend(child));
    }

    private static async Task AssertTrayUpdateWorkflowAsync(List<string> failures)
    {
        var checkedCount = 0;
        var downloads = new List<string>();
        var advertised = "1.1.6";
        var verifiable = true;
        var sha = new string('a', 64);
        Task<BridgeTray.UpdateCheck> Check()
        {
            checkedCount++;
            return Task.FromResult(new BridgeTray.UpdateCheck("1.1.5", new(advertised, "release-page", verifiable ? new(1024, sha) : null)));
        }
        Task<BridgeTray.InstallerDownload> Download(string version)
        {
            downloads.Add(version);
            return Task.FromResult(new BridgeTray.InstallerDownload("setup-fixture.exe"));
        }
        var updates = new BridgeTray.TrayUpdates(Check, Download);
        await updates.CheckAsync();
        if (updates.Available?.Version != "1.1.6" || downloads.Count != 0)
            failures.Add("Startup should only check and retain the version for the tray badge.");
        advertised = "1.1.7";
        var offered = "";
        var declined = await updates.PrepareInteractiveAsync(result =>
        {
            offered = result.Release!.Version;
            return false;
        });
        if (declined is not null || offered != "1.1.7" || downloads.Count != 0 || updates.Available?.Version != offered)
            failures.Add("No should leave the fresh release in the menu without downloading.");
        var prepared = await updates.PrepareInteractiveAsync(result =>
        {
            if (downloads.Count != 0) failures.Add("Downloading started before the user answered.");
            return result.Release?.Version == "1.1.7";
        });
        verifiable = false;
        var unverified = await updates.PrepareInteractiveAsync(_ => true);
        if (checkedCount != 4 || !downloads.SequenceEqual(["1.1.7"]) || unverified is not null ||
            prepared?.Sha256 != sha || prepared.Path != "setup-fixture.exe" || prepared.Version != "1.1.7")
            failures.Add("Yes should download the verified release immediately, and unverified releases must not be downloaded.");
    }

    private static void AssertUpdateTrayTooltip(List<string> failures)
    {
        var root = Path.Combine(Path.GetTempPath(), "bridge-tooltip-" + Guid.NewGuid().ToString("N"));
        foreach (var (locale, ready, downloading, checkInProgress) in new[]
        {
            ("en-US", "Codex Telegram Bridge: 1.1.8 available", "Codex Telegram Bridge: downloading 1.1.8", "Checking for updates…"),
            ("ru-RU", "Codex Telegram Bridge: доступна 1.1.8", "Codex Telegram Bridge: скачивание 1.1.8", "Проверяем обновления…")
        })
        {
            var language = new BridgeTray.UiLanguage(root, System.Globalization.CultureInfo.GetCultureInfo(locale));
            if (BridgeTray.TrayUpdates.Tooltip(language, "1.1.8", false) != ready ||
                BridgeTray.TrayUpdates.Tooltip(language, "1.1.8", true) != downloading)
                failures.Add($"The {locale} tray tooltip did not reflect the download state.");
            if (BridgeTray.TrayUpdates.MenuLabel(language, null, true, false) != checkInProgress ||
                BridgeTray.TrayUpdates.MenuLabel(language, "1.1.8", true, false) != checkInProgress ||
                BridgeTray.TrayUpdates.MenuLabel(language, "1.1.8", true, true) == checkInProgress)
                failures.Add($"The {locale} menu did not distinguish checking from downloading.");
        }
    }

    private static void AssertUpdateProgressWindow(List<string> failures)
    {
        var root = Path.Combine(Path.GetTempPath(), "bridge-progress-" + Guid.NewGuid().ToString("N"));
        foreach (var (locale, checking, downloading, installing) in new[]
        {
            ("ru-RU", "Проверяем", "проверяем SHA-256", "Открываем установщик"),
            ("en-US", "Checking", "verifying its SHA-256", "Opening the installer")
        })
        {
            var language = new BridgeTray.UiLanguage(root, System.Globalization.CultureInfo.GetCultureInfo(locale));
            using var progress = new BridgeTray.UpdateProgressForm(language, "1.1.8");
            if (!progress.VersionLine.Contains("1.1.8") || !progress.StepLine.Contains(checking))
                failures.Add($"The {locale} progress window did not identify the current version and initial phase.");
            progress.Report(BridgeTray.UpdatePhase.Downloading, "1.1.9");
            if (!progress.VersionLine.Contains("1.1.8 → 1.1.9") || !progress.StepLine.Contains(downloading))
                failures.Add($"The {locale} progress window did not identify the target version and verification phase.");
            progress.Report(BridgeTray.UpdatePhase.Installing, "1.1.9");
            if (!progress.StepLine.Contains(installing))
                failures.Add($"The {locale} progress window did not report the Setup handoff.");
        }
    }

    private static void AssertReleaseIcons(List<string> failures)
    {
        foreach (var file in new[] { "bridge-tray.ico", "bridge-update.ico" })
        {
            var bytes = File.ReadAllBytes(Path.Combine(AppContext.BaseDirectory, "Assets", file));
            var sizes = Enumerable.Range(0, BitConverter.ToUInt16(bytes, 4))
                .Select(i => (int)bytes[6 + i * 16]).ToHashSet();
            if (!new[] { 16, 20, 24, 32, 48, 0 }.All(sizes.Contains))
                failures.Add($"The icon {file} is missing tray, DPI or Explorer sizes.");
        }
        using var normal = BridgeTray.TrayIconFactory.CreateIcon();
        using var update = BridgeTray.TrayIconFactory.CreateUpdateIcon();
        if (IconsMatch(normal, update)) failures.Add("The update badge must use a visibly distinct icon.");
        foreach (var dpi in new[] { 96, 144, 192 })
        {
            var radius = BridgeTray.FluentTrayMenu.Scale(8, dpi);
            using var path = BridgeTray.FluentTrayMenu.Rounded(new Rectangle(0, 0, 100, 80), radius);
            if (path.IsVisible(0, 0) || !path.IsVisible(50, 1) || !path.IsVisible(50, 40))
                failures.Add($"The Fluent menu geometry is incorrect at {dpi} DPI.");
        }
    }

    private static int RunRuntimeLayoutTests()
    {
        var root = Path.Combine(Path.GetTempPath(), "codex-telegram-layout-" + Guid.NewGuid().ToString("N"));
        try
        {
            Directory.CreateDirectory(Path.Combine(root, "runtime"));
            Directory.CreateDirectory(Path.Combine(root, "dist"));
            Directory.CreateDirectory(Path.Combine(root, "node_modules", "dotenv"));
            File.WriteAllText(Path.Combine(root, "installed-runtime.json"), """{"schema":1}""");
            File.WriteAllText(Path.Combine(root, "package.json"), """{"name":"codex-telegram-bridge"}""");
            File.WriteAllText(Path.Combine(root, "dist", "index.js"), "");
            File.WriteAllText(Path.Combine(root, "node_modules", "dotenv", "package.json"), "{}");
            var bundledNode = Path.Combine(root, "runtime", "node.exe");
            File.WriteAllText(bundledNode, "");

            var assembly = Assembly.Load("BridgeTray");
            var locator = assembly.GetType("BridgeTray.BridgeWorkspaceLocator")!;
            var locatorResult = locator.GetMethod("FindBridgeRoot")!.Invoke(null, [root]);
            if (!Equals(locatorResult, root))
            {
                throw new InvalidOperationException("Compact package.json did not identify the installed bridge.");
            }

            using var runtime = (IDisposable)Create(assembly, "BridgeTray.BridgeRuntimeManager", root, false);
            var type = runtime.GetType();
            var dataDirectory = Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                "CodexTelegramBridge", "user-data");
            if (!Equals(type.GetProperty("IsInstalled")?.GetValue(runtime), true) ||
                !Equals(type.GetProperty("DataDirectory")?.GetValue(runtime), dataDirectory) ||
                !Equals(type.GetProperty("EnvironmentFilePath")?.GetValue(runtime), Path.Combine(dataDirectory, ".env")) ||
                !Equals(type.GetProperty("LogsDirectory")?.GetValue(runtime), Path.Combine(dataDirectory, "logs")))
            {
                throw new InvalidOperationException("Installed bridge paths must be separate from replaceable binaries.");
            }

            ProcessStartInfo GetStartInfo() => ((Task<ProcessStartInfo>)type.GetMethod(
                "CreateStartInfoAsync", BindingFlags.Instance | BindingFlags.NonPublic)!.Invoke(runtime, null)!)
                .GetAwaiter().GetResult();
            var startInfo = GetStartInfo();
            if (startInfo.FileName != bundledNode || startInfo.WorkingDirectory != dataDirectory ||
                startInfo.Environment["BRIDGE_INSTALLED_RUNTIME"] != "1" ||
                startInfo.Environment["DATA_DIR"] != dataDirectory ||
                startInfo.Environment["DOTENV_CONFIG_PATH"] != Path.Combine(dataDirectory, ".env") ||
                !startInfo.ArgumentList.Contains(Path.Combine(root, "dist", "index.js")))
            {
                throw new InvalidOperationException("Installed Node process would use a system runtime or write to its own install directory.");
            }

            File.Delete(bundledNode);
            try
            {
                _ = GetStartInfo();
                throw new InvalidOperationException("A damaged installation fell back to system Node/npm.");
            }
            catch (FileNotFoundException)
            {
                // A broken release must be repaired by reinstalling, never by invoking npm on the user's machine.
            }

            Console.WriteLine("Installed runtime layout tests passed.");
            return 0;
        }
        catch (Exception error)
        {
            Console.Error.WriteLine(error.GetBaseException().Message);
            return 1;
        }
        finally
        {
            Directory.Delete(root, recursive: true);
        }
    }

    private static void AssertDuplicateTrayLaunch(List<string> failures)
    {
        // Holding the named object is sufficient to make a second launcher take its duplicate branch.
        using var mutex = new Mutex(false, "CodexTelegramBridge.BridgeTray.SingleInstance");
        var executable = Path.ChangeExtension(Assembly.Load("BridgeTray").Location, ".exe");
        using var process = Process.Start(new ProcessStartInfo(executable)
        {
            UseShellExecute = false, CreateNoWindow = true,
            RedirectStandardError = true, RedirectStandardOutput = true
        });
        if (process is null)
        {
            failures.Add("Could not run the duplicate tray test.");
            return;
        }
        if (!process.WaitForExit(10000))
        {
            process.Kill(true);
            failures.Add("Duplicate tray launch failed to exit promptly.");
            return;
        }
        if (process.ExitCode != 0)
        {
            failures.Add($"Duplicate tray launch crashed: {process.StandardError.ReadToEnd()}");
        }
    }

    private static void AssertStartupApproval(List<string> failures)
    {
        var root = @"Software\CodexTelegramBridge\Tests\" + Guid.NewGuid().ToString("N");
        try
        {
            var manager = Create(Assembly.Load("BridgeTray"), "BridgeTray.AutostartManager", root + @"\Run", root + @"\Approval");
            var type = manager.GetType();
            var enable = type.GetMethod("Enable")!;
            var disable = type.GetMethod("Disable")!;
            var isEnabled = type.GetMethod("IsEnabled")!;
            enable.Invoke(manager, null);
            using var approval = Registry.CurrentUser.CreateSubKey(root + @"\Approval", true);
            foreach (var state in new byte[] { 2, 6 })
            {
                var enabled = new byte[12];
                enabled[0] = state;
                approval.SetValue("CodexTelegramBridgeTray", enabled, RegistryValueKind.Binary);
                if (!(bool)isEnabled.Invoke(manager, null)!) failures.Add($"Enabled Windows startup ({state}) was reported disabled.");
            }
            foreach (var state in new byte[] { 3, 7 })
            {
                var disabled = new byte[12];
                disabled[0] = state;
                approval.SetValue("CodexTelegramBridgeTray", disabled, RegistryValueKind.Binary);
                if ((bool)isEnabled.Invoke(manager, null)!) failures.Add($"Startup blocked by Windows ({state}) was reported enabled.");
                enable.Invoke(manager, null);
                if (!(bool)isEnabled.Invoke(manager, null)!) failures.Add("Enable failed to restore Windows startup approval.");
                var restored = approval.GetValue("CodexTelegramBridgeTray") as byte[];
                if (restored is null || restored[0] != 2) failures.Add("Windows startup approval remained disabled after Enable.");
            }
            disable.Invoke(manager, null);
            if ((bool)isEnabled.Invoke(manager, null)!) failures.Add("Startup remained enabled after Disable.");
        }
        catch (Exception error)
        {
            failures.Add($"Startup approval test failed: {error.GetBaseException().Message}");
        }
        finally
        {
            Registry.CurrentUser.DeleteSubKeyTree(root, false);
        }
    }

    private static void AssertTrayIconUsesSharedApplicationAsset(List<string> failures)
    {
        var assembly = Assembly.Load("BridgeTray");
        var iconFactory = assembly.GetType("BridgeTray.TrayIconFactory");
        var createIcon = iconFactory?.GetMethod("CreateIcon", BindingFlags.Static | BindingFlags.Public | BindingFlags.NonPublic);
        var assetPath = Path.Combine(
            Path.GetDirectoryName(assembly.Location) ?? string.Empty,
            "Assets",
            "bridge-tray.ico");

        if (!File.Exists(assetPath))
        {
            failures.Add("Tray icon asset is missing from the application output.");
            return;
        }

        var icon = createIcon?.Invoke(null, null) as Icon;
        if (icon is null)
        {
            failures.Add("TrayIconFactory.CreateIcon did not return an icon.");
            return;
        }

        using (icon)
        using (var expected = new Icon(assetPath))
        {
            if (!IconsMatch(icon, expected))
            {
                failures.Add("The tray icon differs from the executable icon asset.");
            }
        }
    }

    private static bool IconsMatch(Icon actual, Icon expected)
    {
        using var actualBitmap = actual.ToBitmap();
        using var expectedBitmap = expected.ToBitmap();

        if (actualBitmap.Size != expectedBitmap.Size)
        {
            return false;
        }

        for (var y = 0; y < actualBitmap.Height; y++)
        {
            for (var x = 0; x < actualBitmap.Width; x++)
            {
                if (actualBitmap.GetPixel(x, y) != expectedBitmap.GetPixel(x, y))
                {
                    return false;
                }
            }
        }

        return true;
    }

    private static void AssertFailedTrayActionDoesNotEscapeEventHandler(List<string> failures)
    {
        var assembly = Assembly.Load("BridgeTray");
        var runtime = Create(assembly, "BridgeTray.BridgeRuntimeManager", Path.GetFullPath("."), true);
        Form? form = null;

        try
        {
            var codex = Create(assembly, "BridgeTray.CodexDesktopManager");
            var autostart = Create(assembly, "BridgeTray.AutostartManager");
            form = (Form)Create(assembly, "BridgeTray.BridgeControlForm", runtime, codex, autostart);
            var method = form.GetType().GetMethod("RunActionAsync", BindingFlags.Instance | BindingFlags.NonPublic);
            var task = (Task?)method?.Invoke(
                form,
                [new Func<Task>(() => Task.FromException(new InvalidOperationException("test failure")))]);

            task?.GetAwaiter().GetResult();
        }
        catch (Exception error)
        {
            failures.Add($"A failed tray action escaped its event handler: {error.GetBaseException().Message}");
        }
        finally
        {
            form?.Dispose();
            (runtime as IDisposable)?.Dispose();
        }
    }

    private static void AssertManualLaunchersRemainTrayCompatible(List<string> failures)
    {
        var bridgeRoot = FindBridgeRoot();
        if (bridgeRoot is null)
        {
            failures.Add("Could not locate the bridge root for manual launcher tests.");
            return;
        }

        foreach (var launcher in new[] { "start-bot.cmd", "start-runtime.cmd" })
        {
            var path = Path.Combine(bridgeRoot, launcher);
            var script = File.Exists(path) ? File.ReadAllText(path) : string.Empty;

            if (!script.Contains("--codex-telegram-bridge", StringComparison.OrdinalIgnoreCase))
            {
                failures.Add($"{launcher} starts a bridge that cannot be identified by the tray application.");
            }
            if (!script.Contains("\"%~dp0dist\\index.js\"", StringComparison.OrdinalIgnoreCase))
            {
                failures.Add($"{launcher} does not put its own absolute entry point in the Node command line.");
            }

            if (script.Contains("goto run", StringComparison.OrdinalIgnoreCase))
            {
                failures.Add($"{launcher} restarts the bridge after the tray application stops it.");
            }
        }
    }

    private static void AssertLifecycleGateSerializesOperations(List<string> failures)
    {
        var assembly = Assembly.Load("BridgeTray");
        var gateType = assembly.GetType("BridgeTray.BridgeLifecycleGate");
        var runAsync = gateType?.GetMethod("RunAsync", BindingFlags.Instance | BindingFlags.Public | BindingFlags.NonPublic);
        if (gateType is null || runAsync is null)
        {
            failures.Add("Bridge lifecycle gate is missing.");
            return;
        }

        var gate = Activator.CreateInstance(gateType, nonPublic: true)!;
        var active = 0;
        var maximumActive = 0;

        async Task Operation()
        {
            var current = Interlocked.Increment(ref active);
            maximumActive = Math.Max(maximumActive, current);
            await Task.Delay(100);
            Interlocked.Decrement(ref active);
        }

        Task InvokeOperation() => Task.Run(async () =>
        {
            var task = (Task)runAsync.Invoke(gate, [new Func<Task>(Operation)])!;
            await task;
        });

        var first = InvokeOperation();
        var second = InvokeOperation();
        Task.WhenAll(first, second).GetAwaiter().GetResult();

        if (maximumActive != 1)
        {
            failures.Add($"Bridge lifecycle operations overlapped: {maximumActive} active.");
        }

        (gate as IDisposable)?.Dispose();
    }

    private static void AssertCodexLifecyclePolicy(List<string> failures)
    {
        var assembly = Assembly.Load("BridgeTray");
        var policyType = assembly.GetType("BridgeTray.BridgeCodexLifecyclePolicy");
        var decide = policyType?.GetMethod("Decide", BindingFlags.Static | BindingFlags.Public | BindingFlags.NonPublic);
        if (decide is null)
        {
            failures.Add("Bridge/Codex lifecycle policy is missing.");
            return;
        }

        AssertDecision(false, false, "None");
        AssertDecision(false, true, "Stop");
        AssertDecision(true, false, "Start");
        AssertDecision(true, true, "None");

        void AssertDecision(bool codexUiRunning, bool bridgeRunning, string expected)
        {
            var actual = decide.Invoke(null, [codexUiRunning, bridgeRunning])?.ToString();
            if (!string.Equals(actual, expected, StringComparison.Ordinal))
            {
                failures.Add($"Lifecycle decision for Codex={codexUiRunning}, bridge={bridgeRunning}: expected {expected}, got {actual ?? "<null>"}.");
            }
        }
    }

    private static void AssertCodexProcessClassification(List<string> failures)
    {
        var assembly = Assembly.Load("BridgeTray");
        var managerType = assembly.GetType("BridgeTray.CodexDesktopManager");
        var classify = managerType?.GetMethod("ClassifyExecutablePaths", BindingFlags.Static | BindingFlags.Public | BindingFlags.NonPublic);
        if (classify is null)
        {
            failures.Add("Lightweight Codex process classification is missing.");
            return;
        }

        var status = classify.Invoke(null,
        [
            new[]
            {
                @"C:\Program Files\WindowsApps\OpenAI.Codex_1.0\app\Codex.exe",
                @"C:\Program Files\WindowsApps\OpenAI.Codex_2.0\app\ChatGPT.exe",
                @"C:\Program Files\WindowsApps\OpenAI.Codex_1.0\app\resources\codex.exe",
                @"C:\Tools\unrelated.exe"
            }
        ]);
        var uiCount = (int?)status?.GetType().GetProperty("UiProcessCount")?.GetValue(status);
        var serverCount = (int?)status?.GetType().GetProperty("AppServerProcessCount")?.GetValue(status);
        if (uiCount != 2 || serverCount != 1)
        {
            failures.Add($"Codex path classification returned UI={uiCount}, server={serverCount}.");
        }
    }

    private static string? FindBridgeRoot()
    {
        foreach (var startDirectory in new[] { Directory.GetCurrentDirectory(), AppContext.BaseDirectory })
        {
            for (var directory = new DirectoryInfo(startDirectory); directory is not null; directory = directory.Parent)
            {
                if (File.Exists(Path.Combine(directory.FullName, "package.json")) &&
                    File.Exists(Path.Combine(directory.FullName, "start-bot.cmd")))
                {
                    return directory.FullName;
                }
            }
        }

        return null;
    }

    private static int RunTraySmokeTest()
    {
        var process = Process.GetProcessesByName("BridgeTray").SingleOrDefault();
        if (process is null)
        {
            Console.Error.WriteLine("BridgeTray process was not found.");
            return 1;
        }

        var root = AutomationElement.RootElement;
        var trayIcon = FindTrayIcon(root);
        if (trayIcon is null)
        {
            WriteProcessWindowDiagnostics(root, process);
            WriteTrayAutomationDiagnostics(root);
            CapturePrimaryScreen();
            Console.Error.WriteLine("Tray icon was not found by Windows UI Automation.");
            return 1;
        }

        var bounds = trayIcon.Current.BoundingRectangle;
        if (bounds.IsEmpty)
        {
            Console.Error.WriteLine("Tray icon has no clickable bounds.");
            return 1;
        }

        NativeMethods.RightClick(bounds);
        if (!WaitUntil(() => FindMenuItem("Show") is not null, TimeSpan.FromSeconds(3)))
        {
            Console.Error.WriteLine("Right-click did not open the tray menu.");
            return 1;
        }

        NativeMethods.PressEscape();
        NativeMethods.DoubleLeftClick(bounds);
        if (!WaitUntil(
                () => NativeMethods.FindTopLevelWindows(process.Id)
                    .Any(window => window.Title == "Codex Telegram Bridge" && window.Visible),
                TimeSpan.FromSeconds(3)))
        {
            Console.Error.WriteLine("Double left-click did not show the BridgeTray window.");
            return 1;
        }

        Console.WriteLine($"Tray menu and double-click window passed; BridgeTray PID={process.Id}.");
        return 0;
    }

    private static int RunSystemIconProbe()
    {
        using var icon = new NotifyIcon
        {
            Icon = SystemIcons.Application,
            Text = "BridgeTray system icon probe",
            Visible = true
        };
        using var timer = new System.Windows.Forms.Timer { Interval = 1000 };
        timer.Tick += (_, _) =>
        {
            timer.Stop();
            var root = AutomationElement.RootElement;
            var overflowButton = FindTaskbar(root)?.FindFirst(
                TreeScope.Descendants,
                new PropertyCondition(AutomationElement.NameProperty, "Показать скрытые значки"));
            if (overflowButton?.TryGetCurrentPattern(InvokePattern.Pattern, out var pattern) == true)
            {
                ((InvokePattern)pattern).Invoke();
            }

            Thread.Sleep(300);
            CapturePrimaryScreen();
            Application.ExitThread();
        };
        timer.Start();
        Application.Run();
        return 0;
    }

    private static int RunVisualTraySmokeTest()
    {
        var process = Process.GetProcessesByName("BridgeTray").SingleOrDefault();
        if (process is null)
        {
            Console.Error.WriteLine("BridgeTray process was not found.");
            return 1;
        }

        var overflow = NativeMethods.FindAllTopLevelWindows()
            .SingleOrDefault(window => window.ClassName == "TopLevelWindowForOverflowXamlIsland" && window.Visible);
        if (overflow is null)
        {
            Console.Error.WriteLine("Notification overflow window was not found.");
            return 1;
        }

        // SystemIcons.Application is the second icon in the first row of the visible overflow grid.
        var iconBounds = new System.Windows.Rect(
            overflow.Bounds.Left + overflow.Bounds.Width / 3,
            overflow.Bounds.Top + overflow.Bounds.Height / 6,
            1,
            1);
        NativeMethods.RightClick(iconBounds);
        if (!WaitUntil(
                () => NativeMethods.FindTopLevelWindows(process.Id)
                    .Any(window => window.Visible && window.Title != "Codex Telegram Bridge"),
                TimeSpan.FromSeconds(3)))
        {
            CapturePrimaryScreen();
            WriteVisibleWindowDiagnostics();
            Console.Error.WriteLine("Right-click did not open the BridgeTray menu.");
            return 1;
        }

        NativeMethods.PressEscape();
        NativeMethods.DoubleLeftClick(iconBounds);
        if (!WaitUntil(
                () => NativeMethods.FindTopLevelWindows(process.Id)
                    .Any(window => window.Title == "Codex Telegram Bridge" && window.Visible),
                TimeSpan.FromSeconds(3)))
        {
            Console.Error.WriteLine("Double left-click did not show the BridgeTray window.");
            return 1;
        }

        Console.WriteLine("Visual tray right-click menu and double-click window passed.");
        return 0;
    }

    private static AutomationElement? FindTrayIcon(AutomationElement root)
    {
        var taskbar = FindTaskbar(root);
        var trayIcon = taskbar is null ? null : FindTrayIconByName(taskbar);
        if (trayIcon is not null)
        {
            return trayIcon;
        }

        var overflowButton = taskbar?.FindAll(
            TreeScope.Descendants,
            new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Button))
            .Cast<AutomationElement>()
            .FirstOrDefault(element => element.Current.Name.StartsWith("Показать скрытые значки", StringComparison.Ordinal));
        var existingOverflow = FindOverflow();
        if (existingOverflow is not null)
        {
            return FindTrayIconByName(existingOverflow);
        }
        if (overflowButton?.TryGetCurrentPattern(InvokePattern.Pattern, out var pattern) == true)
        {
            ((InvokePattern)pattern).Invoke();
            WaitUntil(() => FindOverflow() is not null, TimeSpan.FromSeconds(3));
        }
        var overflow = FindOverflow();
        return overflow is null ? null : FindTrayIconByName(overflow);

        static AutomationElement? FindOverflow()
        {
            var window = NativeMethods.FindAllTopLevelWindows().FirstOrDefault(window => window.Visible &&
                window.ClassName is "NotifyIconOverflowWindow" or "TopLevelWindowForOverflowXamlIsland");
            return window is null ? null : AutomationElement.FromHandle(window.Handle);
        }
    }

    private static AutomationElement? FindTrayIconByName(AutomationElement root)
    {
        foreach (var name in new[]
                 {
                     "Codex Telegram Bridge: running",
                     "Codex Telegram Bridge: stopped",
                     "Codex Telegram Bridge"
                 })
        {
            var element = root.FindFirst(
                TreeScope.Descendants,
                new PropertyCondition(AutomationElement.NameProperty, name));
            if (element is not null)
            {
                return element;
            }
        }

        return null;
    }

    private static AutomationElement? FindMenuItem(string name)
    {
        return AutomationElement.RootElement.FindFirst(
            TreeScope.Descendants,
            new AndCondition(
                new PropertyCondition(AutomationElement.NameProperty, name),
                new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.MenuItem)));
    }

    private static bool WaitUntil(Func<bool> condition, TimeSpan timeout)
    {
        var deadline = Stopwatch.GetTimestamp() + (long)(timeout.TotalSeconds * Stopwatch.Frequency);
        while (Stopwatch.GetTimestamp() < deadline)
        {
            if (condition())
            {
                return true;
            }

            Thread.Sleep(50);
        }

        return condition();
    }

    private static void WriteProcessWindowDiagnostics(AutomationElement root, Process process)
    {
        foreach (ProcessThread thread in process.Threads)
        {
            Console.Error.WriteLine(
                $"Thread {thread.Id}: state={thread.ThreadState}, wait={thread.WaitReason}, start={thread.StartAddress}.");
        }

        var windows = NativeMethods.FindTopLevelWindows(process.Id);

        if (windows.Length == 0)
        {
            Console.Error.WriteLine($"BridgeTray PID={process.Id} has no top-level window.");
            return;
        }

        foreach (var window in windows)
        {
            var responsive = NativeMethods.SendMessageTimeout(
                window.Handle,
                NativeMethods.WmNull,
                IntPtr.Zero,
                IntPtr.Zero,
                NativeMethods.SendMessageTimeoutAbortIfHung,
                1000,
                out _);
            Console.Error.WriteLine(
                $"Window '{window.Title}', class={window.ClassName}, handle={window.Handle}, visible={window.Visible}, responsive={responsive}.");
        }
    }

    private static void WriteTrayAutomationDiagnostics(AutomationElement root)
    {
        var taskbar = FindTaskbar(root);
        if (taskbar is null)
        {
            Console.Error.WriteLine("Shell_TrayWnd was not found by Windows UI Automation.");
            return;
        }

        var descendants = taskbar.FindAll(TreeScope.Descendants, Condition.TrueCondition)
            .Cast<AutomationElement>()
            .Select(element => new
            {
                Name = element.Current.Name,
                ClassName = element.Current.ClassName,
                Type = element.Current.ControlType.ProgrammaticName
            })
            .Where(element => !string.IsNullOrWhiteSpace(element.Name))
            .Take(100);

        foreach (var element in descendants)
        {
            Console.Error.WriteLine($"Taskbar element: '{element.Name}', class={element.ClassName}, type={element.Type}.");
        }
    }

    private static AutomationElement? FindTaskbar(AutomationElement root)
    {
        return root.FindFirst(
            TreeScope.Descendants,
            new PropertyCondition(AutomationElement.ClassNameProperty, "Shell_TrayWnd"));
    }

    private static void CapturePrimaryScreen()
    {
        var bounds = Screen.PrimaryScreen?.Bounds ?? Rectangle.Empty;
        if (bounds.IsEmpty)
        {
            return;
        }

        using var bitmap = new Bitmap(bounds.Width, bounds.Height);
        using var graphics = Graphics.FromImage(bitmap);
        graphics.CopyFromScreen(bounds.Location, Point.Empty, bounds.Size);
        var path = Path.Combine(Environment.CurrentDirectory, "tray-smoke.png");
        bitmap.Save(path, ImageFormat.Png);
        Console.Error.WriteLine($"Saved tray screenshot: {path}");

        var cropWidth = Math.Min(900, bounds.Width);
        var cropHeight = Math.Min(600, bounds.Height);
        var source = new Rectangle(bounds.Width - cropWidth, bounds.Height - cropHeight, cropWidth, cropHeight);
        using var crop = bitmap.Clone(source, PixelFormat.Format32bppArgb);
        var cropPath = Path.Combine(Environment.CurrentDirectory, "tray-smoke-crop.png");
        crop.Save(cropPath, ImageFormat.Png);
        Console.Error.WriteLine($"Saved tray crop: {cropPath}");
    }

    private static void WriteVisibleWindowDiagnostics()
    {
        foreach (var window in NativeMethods.FindAllTopLevelWindows().Where(window => window.Visible))
        {
            Console.Error.WriteLine($"Visible window: '{window.Title}', class={window.ClassName}, bounds={window.Bounds}.");
        }
    }

    private static void AssertBridgeControlFormUsesNativeTrayIntegration(List<string> failures)
    {
        var assembly = Assembly.Load("BridgeTray");
        var runtime = Create(assembly, "BridgeTray.BridgeRuntimeManager", Path.GetFullPath("."), true);
        Form? form = null;

        try
        {
            var codex = Create(assembly, "BridgeTray.CodexDesktopManager");
            var autostart = Create(assembly, "BridgeTray.AutostartManager");
            form = (Form)Create(assembly, "BridgeTray.BridgeControlForm", runtime, codex, autostart);

            var formType = form.GetType();
            var trayIcon = (NotifyIcon?)formType
                .GetField("_trayIcon", BindingFlags.Instance | BindingFlags.NonPublic)
                ?.GetValue(form);
            var trayMenu = (ContextMenuStrip?)formType
                .GetField("_trayMenu", BindingFlags.Instance | BindingFlags.NonPublic)
                ?.GetValue(form);

            if (!ReferenceEquals(trayIcon?.ContextMenuStrip, trayMenu))
            {
                failures.Add("ПКМ: меню не назначено через NotifyIcon.ContextMenuStrip.");
            }

            if (trayIcon?.Icon is null || form.Icon is null || !IconsMatch(trayIcon.Icon, form.Icon))
            {
                failures.Add("The tray icon and the application window icon differ.");
            }

            var onDoubleClick = typeof(NotifyIcon).GetMethod("OnDoubleClick", BindingFlags.Instance | BindingFlags.NonPublic);
            onDoubleClick?.Invoke(trayIcon, [EventArgs.Empty]);

            if (!form.Visible)
            {
                failures.Add("Даблклик ЛКМ: стандартный NotifyIcon.DoubleClick не открывает форму.");
            }
        }
        finally
        {
            form?.Dispose();
            (runtime as IDisposable)?.Dispose();
        }
    }

    private static void AssertPumpStreamDoesNotBlockCaller(List<string> failures)
    {
        var assembly = Assembly.Load("BridgeTray");
        var managerType = assembly.GetType("BridgeTray.BridgeRuntimeManager");
        var pump = managerType?.GetMethod("PumpStreamAsync", BindingFlags.Static | BindingFlags.NonPublic);
        if (pump is null)
        {
            failures.Add("PumpStreamAsync не найден.");
            return;
        }

        var logPath = Path.GetTempFileName();
        using var process = new Process
        {
            StartInfo = new ProcessStartInfo
            {
                FileName = "powershell.exe",
                Arguments = "-NoProfile -NonInteractive -Command \"Write-Output 'ready'; Start-Sleep -Seconds 4\"",
                RedirectStandardOutput = true,
                UseShellExecute = false,
                CreateNoWindow = true
            }
        };

        try
        {
            process.Start();
            var stopwatch = Stopwatch.StartNew();
            var task = (Task?)pump.Invoke(null, [process.StandardOutput, logPath]);
            stopwatch.Stop();

            if (stopwatch.Elapsed > TimeSpan.FromMilliseconds(500))
            {
                failures.Add($"Перекачка stdout блокирует UI-поток {stopwatch.ElapsedMilliseconds} мс до первого await.");
            }

            process.Kill(entireProcessTree: true);
            task?.GetAwaiter().GetResult();
        }
        finally
        {
            if (!process.HasExited)
            {
                process.Kill(entireProcessTree: true);
            }

            File.Delete(logPath);
        }
    }

    private static void AssertTrayButtonsFitWindow(List<string> failures)
    {
        var assembly = Assembly.Load("BridgeTray");
        using var runtime = (IDisposable)Create(assembly, "BridgeTray.BridgeRuntimeManager", Path.GetFullPath("."), true);
        using var form = (Form)Create(assembly, "BridgeTray.BridgeControlForm", runtime,
            Create(assembly, "BridgeTray.CodexDesktopManager"), Create(assembly, "BridgeTray.AutostartManager"));
        form.CreateControl();
        form.PerformLayout();
        Check(form);

        void Check(Control parent)
        {
            parent.PerformLayout();
            foreach (Control child in parent.Controls)
            {
                if (child is Button && !parent.ClientRectangle.Contains(child.Bounds))
                {
                    failures.Add($"Button '{child.Text}' is clipped by its container.");
                }
                Check(child);
            }
        }
    }

    private static void AssertBridgeProcessMatching(List<string> failures)
    {
        var assembly = Assembly.Load("BridgeTray");
        var matcherType = assembly.GetType("BridgeTray.BridgeProcessMatcher");
        var matches = matcherType?.GetMethod("Matches", BindingFlags.Static | BindingFlags.Public | BindingFlags.NonPublic);
        const string entryPoint = @"D:\Fixture\Bridge Project\bridge\dist\index.js";

        AssertMatch(
            "node.exe",
            $"\"C:\\Program Files\\nodejs\\node.exe\" \"{entryPoint}\" --codex-telegram-bridge",
            true,
            "Абсолютный путь bridge распознаётся",
            failures,
            matches,
            entryPoint);
        AssertMatch(
            "node.exe",
            "node dist/index.js --codex-telegram-bridge",
            false,
            "Относительный bridge нельзя безопасно сопоставить с установкой",
            failures,
            matches,
            entryPoint);
        AssertMatch("node.exe",
            "node \"D:\\Other Bridge\\dist\\index.js\" --codex-telegram-bridge",
            false, "Маркер не делает чужой Bridge нашим", failures, matches, entryPoint);
        AssertMatch("node.exe", $"node \"{entryPoint}.bak\" --codex-telegram-bridge",
            false, "Совпадающий префикс не делает процесс нашим", failures, matches, entryPoint);
        AssertMatch("node.exe", $"node other.js \"{entryPoint}\"",
            false, "Путь передан чужому скрипту как аргумент", failures, matches, entryPoint);
        AssertMatch("node", $"node \"{entryPoint.ToUpperInvariant()}\"",
            true, "Совпадает абсолютный путь без маркера", failures, matches, entryPoint);
        AssertMatch(
            "node.exe",
            "node dist/index.js",
            false,
            "Непомеченный относительный Node-процесс не останавливается",
            failures,
            matches,
            entryPoint);
    }

    private static void AssertMatch(
        string processName,
        string commandLine,
        bool expected,
        string name,
        List<string> failures,
        MethodInfo? matches,
        string entryPoint)
    {
        var actual = matches?.Invoke(null, [processName, commandLine, entryPoint]) as bool?;
        if (actual != expected)
        {
            failures.Add($"{name}: ожидалось {expected}, получено {actual?.ToString() ?? "<нет matcher>"}.");
        }
    }

    private static object Create(Assembly assembly, string typeName, params object?[] arguments)
    {
        var type = assembly.GetType(typeName)
            ?? throw new InvalidOperationException($"Type {typeName} not found.");
        return Activator.CreateInstance(
                   type,
                   BindingFlags.Instance | BindingFlags.Public | BindingFlags.NonPublic,
                   binder: null,
                   arguments,
                   culture: null)
               ?? throw new InvalidOperationException($"Could not create {typeName}.");
    }

    private static void AssertBridgeLifetime(bool isTrayHost, bool expected, string name, List<string> failures)
    {
        var assembly = Assembly.Load("BridgeTray");
        var lifetimeType = assembly.GetType("BridgeTray.BridgeProcessLifetime");
        var method = lifetimeType?.GetMethod("ShouldAttachToHostJob", BindingFlags.Static | BindingFlags.Public | BindingFlags.NonPublic);
        var actual = method?.Invoke(null, [isTrayHost]) as bool?;

        if (actual != expected)
        {
            failures.Add($"{name}: ожидалось {expected}, получено {actual?.ToString() ?? "<нет обработчика>"}.");
        }
    }

    private static class NativeMethods
    {
        private const uint KeyEventKeyUp = 0x0002;
        private const uint MouseEventLeftDown = 0x0002;
        private const uint MouseEventLeftUp = 0x0004;
        private const uint MouseEventRightDown = 0x0008;
        private const uint MouseEventRightUp = 0x0010;
        private const byte VirtualKeyEscape = 0x1B;
        internal const uint SendMessageTimeoutAbortIfHung = 0x0002;
        internal const uint WmNull = 0x0000;

        [DllImport("user32.dll", SetLastError = true)]
        internal static extern bool SendMessageTimeout(
            IntPtr windowHandle,
            uint message,
            IntPtr wParam,
            IntPtr lParam,
            uint flags,
            uint timeoutMilliseconds,
            out IntPtr result);

        internal static TopLevelWindow[] FindTopLevelWindows(int processId)
        {
            var windows = new List<TopLevelWindow>();
            EnumWindows(
                (handle, _) =>
                {
                    GetWindowThreadProcessId(handle, out var ownerProcessId);
                    if (ownerProcessId == processId)
                    {
                        windows.Add(new TopLevelWindow(
                            handle,
                            GetWindowText(handle),
                            GetClassName(handle),
                            IsWindowVisible(handle),
                            GetWindowBounds(handle)));
                    }

                    return true;
                },
                IntPtr.Zero);
            return windows.ToArray();
        }

        internal static TopLevelWindow[] FindAllTopLevelWindows()
        {
            var windows = new List<TopLevelWindow>();
            EnumWindows(
                (handle, _) =>
                {
                    windows.Add(new TopLevelWindow(
                        handle,
                        GetWindowText(handle),
                        GetClassName(handle),
                        IsWindowVisible(handle),
                        GetWindowBounds(handle)));
                    return true;
                },
                IntPtr.Zero);
            return windows.ToArray();
        }

        internal static void RightClick(System.Windows.Rect bounds)
        {
            SetCursorPos((int)bounds.X + (int)bounds.Width / 2, (int)bounds.Y + (int)bounds.Height / 2);
            mouse_event(MouseEventRightDown, 0, 0, 0, UIntPtr.Zero);
            mouse_event(MouseEventRightUp, 0, 0, 0, UIntPtr.Zero);
        }

        internal static void DoubleLeftClick(System.Windows.Rect bounds)
        {
            SetCursorPos((int)bounds.X + (int)bounds.Width / 2, (int)bounds.Y + (int)bounds.Height / 2);
            for (var click = 0; click < 2; click++)
            {
                mouse_event(MouseEventLeftDown, 0, 0, 0, UIntPtr.Zero);
                mouse_event(MouseEventLeftUp, 0, 0, 0, UIntPtr.Zero);
            }
        }

        internal static void PressEscape()
        {
            keybd_event(VirtualKeyEscape, 0, 0, UIntPtr.Zero);
            keybd_event(VirtualKeyEscape, 0, KeyEventKeyUp, UIntPtr.Zero);
        }

        [DllImport("user32.dll")]
        [return: MarshalAs(UnmanagedType.Bool)]
        private static extern bool EnumWindows(EnumWindowsProc callback, IntPtr lParam);

        [DllImport("user32.dll")]
        private static extern uint GetWindowThreadProcessId(IntPtr windowHandle, out int processId);

        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        private static extern int GetWindowText(IntPtr windowHandle, System.Text.StringBuilder text, int maxCount);

        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        private static extern int GetClassName(IntPtr windowHandle, System.Text.StringBuilder className, int maxCount);

        [DllImport("user32.dll")]
        [return: MarshalAs(UnmanagedType.Bool)]
        private static extern bool IsWindowVisible(IntPtr windowHandle);

        [DllImport("user32.dll")]
        [return: MarshalAs(UnmanagedType.Bool)]
        private static extern bool GetWindowRect(IntPtr windowHandle, out NativeRectangle rectangle);

        [DllImport("user32.dll")]
        [return: MarshalAs(UnmanagedType.Bool)]
        private static extern bool SetCursorPos(int x, int y);

        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        internal static extern IntPtr FindWindow(string? className, string? windowName);

        [DllImport("user32.dll")]
        private static extern void mouse_event(uint flags, uint dx, uint dy, uint data, UIntPtr extraInfo);

        [DllImport("user32.dll")]
        private static extern void keybd_event(byte virtualKey, byte scanCode, uint flags, UIntPtr extraInfo);

        private static string GetWindowText(IntPtr windowHandle)
        {
            var builder = new System.Text.StringBuilder(512);
            GetWindowText(windowHandle, builder, builder.Capacity);
            return builder.ToString();
        }

        private static string GetClassName(IntPtr windowHandle)
        {
            var builder = new System.Text.StringBuilder(512);
            GetClassName(windowHandle, builder, builder.Capacity);
            return builder.ToString();
        }

        private static Rectangle GetWindowBounds(IntPtr windowHandle)
        {
            if (!GetWindowRect(windowHandle, out var rectangle))
            {
                return Rectangle.Empty;
            }

            return Rectangle.FromLTRB(rectangle.Left, rectangle.Top, rectangle.Right, rectangle.Bottom);
        }

        private delegate bool EnumWindowsProc(IntPtr windowHandle, IntPtr lParam);

        [StructLayout(LayoutKind.Sequential)]
        private struct NativeRectangle
        {
            internal int Left;
            internal int Top;
            internal int Right;
            internal int Bottom;
        }
    }

    private sealed record TopLevelWindow(IntPtr Handle, string Title, string ClassName, bool Visible, Rectangle Bounds);
}
