namespace BridgeTray;

internal sealed class BridgeControlForm : Form
{
    private bool _allowClose;
    private bool _exiting;
    private bool _actionInProgress;
    private bool _synchronizationInProgress;
    private readonly AutostartManager _autostart;
    private readonly Label _autostartValue = new();
    private readonly Label _bridgeValue = new();
    private readonly ToolStripMenuItem _bridgeStatusItem = new("Bridge: checking") { Enabled = false };
    private readonly CodexDesktopManager _codex;
    private readonly Label _codexValue = new();
    private readonly ToolStripMenuItem _codexStatusItem = new("Codex: checking") { Enabled = false };
    private readonly BridgeRuntimeManager _runtime;
    private readonly InstalledFeatures? _features;
    private readonly System.Windows.Forms.Timer _statusTimer;
    private readonly System.Windows.Forms.Timer _updateTimer = new() { Interval = 60_000 };
    private bool _checkingUpdates;
    private readonly NotifyIcon _trayIcon;
    private readonly ContextMenuStrip _trayMenu;
    private readonly ToolStripMenuItem _toggleAutostartItem = new("Autostart: checking");
    private readonly Button _openLogsButton = new();
    private readonly Button _startBridgeButton = new();
    private readonly Button _startCodexButton = new();
    private readonly Button _stopBridgeButton = new();
    private readonly Button _stopCodexButton = new();
    private readonly Button _toggleAutostartButton = new();

    public BridgeControlForm(
        BridgeRuntimeManager runtime,
        CodexDesktopManager codex,
        AutostartManager autostart)
    {
        _runtime = runtime;
        _features = runtime.IsInstalled ? new(runtime.BridgeRoot, runtime.DataDirectory) : null;
        _codex = codex;
        _autostart = autostart;

        Icon = TrayIconFactory.CreateIcon();
        Text = "Codex Telegram Bridge";
        ClientSize = new Size(480, 260);
        FormBorderStyle = FormBorderStyle.FixedDialog;
        MaximizeBox = false;
        MinimizeBox = false;
        ShowInTaskbar = true;
        StartPosition = FormStartPosition.CenterScreen;

        BuildUi();

        _toggleAutostartItem.Click += async (_, _) => await RunActionAsync(ToggleAutostartAsync);
        _trayMenu = BuildTrayMenu();
        _trayIcon = new NotifyIcon
        {
            Icon = TrayIconFactory.CreateIcon(),
            Text = "Codex Telegram Bridge",
            Visible = true,
            ContextMenuStrip = _trayMenu
        };
        _trayIcon.DoubleClick += (_, _) => ShowWindow();

        _statusTimer = new System.Windows.Forms.Timer { Interval = 5000 };
        _statusTimer.Tick += async (_, _) => await SynchronizeAndRefreshStatusSafeAsync();
        _updateTimer.Tick += async (_, _) =>
        {
            _updateTimer.Interval = (int)TimeSpan.FromHours(6).TotalMilliseconds;
            await CheckForUpdatesAsync(false);
        };

        Shown += async (_, _) => await OnShownAsync();
        FormClosing += OnFormClosing;
        FormClosed += (_, _) => OnFormClosed();
    }

    public void ShowWindow()
    {
        Show();
        WindowState = FormWindowState.Normal;
        BringToFront();
        Activate();
    }

    public void UpdateStatus(TrayStatusSnapshot snapshot)
    {
        _bridgeValue.Text = snapshot.BridgeRunning
            ? $"Running ({snapshot.BridgeProcessCount})"
            : "Stopped";
        _codexValue.Text = snapshot.CodexRunning
            ? $"Running ({snapshot.CodexUiProcessCount}/{snapshot.CodexAppServerProcessCount})"
            : "Stopped";
        _autostartValue.Text = snapshot.AutostartEnabled ? "Enabled" : "Disabled";
        _toggleAutostartButton.Text = snapshot.AutostartEnabled ? "Disable autostart" : "Enable autostart";
        _bridgeStatusItem.Text = snapshot.BridgeRunning
            ? $"Bridge: running ({snapshot.BridgeProcessCount})"
            : "Bridge: stopped";
        _codexStatusItem.Text = snapshot.CodexRunning
            ? $"Codex: running ({snapshot.CodexUiProcessCount}/{snapshot.CodexAppServerProcessCount})"
            : "Codex: stopped";
        _toggleAutostartItem.Text = snapshot.AutostartEnabled ? "Disable autostart" : "Enable autostart";
        _trayIcon.Text = snapshot.BridgeRunning ? "Codex Telegram Bridge: running" : "Codex Telegram Bridge: stopped";
    }

    private void BuildUi()
    {
        var layout = new TableLayoutPanel
        {
            Dock = DockStyle.Fill,
            Padding = new Padding(14),
            ColumnCount = 2,
            RowCount = 6
        };
        layout.ColumnStyles.Add(new ColumnStyle(SizeType.Absolute, 120));
        layout.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100));

        AddValueRow(layout, 0, "Bridge", _bridgeValue);
        AddValueRow(layout, 1, "Codex", _codexValue);
        AddValueRow(layout, 2, "Autostart", _autostartValue);

        layout.RowStyles.Add(new RowStyle(SizeType.Absolute, 44));
        var bridgeButtons = BuildButtonsPanel(_startBridgeButton, _stopBridgeButton);
        _startBridgeButton.Text = "Start bridge";
        _stopBridgeButton.Text = "Stop bridge";
        _startBridgeButton.Click += async (_, _) => await RunActionAsync(StartBridgeAsync);
        _stopBridgeButton.Click += async (_, _) => await RunActionAsync(StopBridgeAsync);
        layout.Controls.Add(new Label { Text = "Bridge", AutoSize = true, Anchor = AnchorStyles.Left }, 0, 3);
        layout.Controls.Add(bridgeButtons, 1, 3);

        layout.RowStyles.Add(new RowStyle(SizeType.Absolute, 44));
        var codexButtons = BuildButtonsPanel(_startCodexButton, _stopCodexButton);
        _startCodexButton.Text = "Start Codex";
        _stopCodexButton.Text = "Stop Codex";
        _startCodexButton.Click += async (_, _) => await RunActionAsync(StartCodexAsync);
        _stopCodexButton.Click += async (_, _) => await RunActionAsync(StopCodexAsync);
        layout.Controls.Add(new Label { Text = "Codex", AutoSize = true, Anchor = AnchorStyles.Left }, 0, 4);
        layout.Controls.Add(codexButtons, 1, 4);

        layout.RowStyles.Add(new RowStyle(SizeType.Absolute, 44));
        var toolsButtons = BuildButtonsPanel(_toggleAutostartButton, _openLogsButton);
        _toggleAutostartButton.Text = "Toggle autostart";
        _openLogsButton.Text = "Open logs";
        _toggleAutostartButton.Click += async (_, _) => await RunActionAsync(ToggleAutostartAsync);
        _openLogsButton.Click += async (_, _) => await RunActionAsync(OpenLogsAsync);
        layout.Controls.Add(new Label { Text = "Tools", AutoSize = true, Anchor = AnchorStyles.Left }, 0, 5);
        layout.Controls.Add(toolsButtons, 1, 5);

        Controls.Add(layout);
    }

    private ContextMenuStrip BuildTrayMenu()
    {
        var menu = new ContextMenuStrip();
        menu.Items.Add("Show", null, (_, _) => ShowWindow());
        menu.Items.Add(new ToolStripSeparator());
        menu.Items.Add(_bridgeStatusItem);
        menu.Items.Add(_codexStatusItem);
        menu.Items.Add(_toggleAutostartItem);
        menu.Items.Add(new ToolStripSeparator());
        menu.Items.Add("Start bridge", null, async (_, _) => await RunActionAsync(StartBridgeAsync));
        menu.Items.Add("Stop bridge", null, async (_, _) => await RunActionAsync(StopBridgeAsync));
        menu.Items.Add("Start Codex", null, async (_, _) => await RunActionAsync(StartCodexAsync));
        menu.Items.Add("Stop Codex", null, async (_, _) => await RunActionAsync(StopCodexAsync));
        menu.Items.Add("Open bridge logs", null, async (_, _) => await RunActionAsync(OpenLogsAsync));
        if (_features is not null)
        {
            menu.Items.Add(new ToolStripSeparator());
            menu.Items.Add("Configure Telegram…", null, async (_, _) => await RunActionAsync(ConfigureTelegramAsync));
            menu.Items.Add("Voice recognition…", null, async (_, _) => await RunActionAsync(ConfigureVoiceAsync));
            menu.Items.Add("Check for updates…", null, async (_, _) => await CheckForUpdatesAsync(true));
            if (File.Exists(_features.SkillFile))
            {
                var skill = new ToolStripMenuItem("Codex skill");
                skill.DropDownItems.Add("Install for Codex…", null, async (_, _) => await RunActionAsync(() => InstallSkillAsync(null)));
                skill.DropDownItems.Add("Choose a skills folder…", null, async (_, _) => await RunActionAsync(InstallSkillToFolderAsync));
                skill.DropDownItems.Add("Open SKILL.md to copy manually", null, async (_, _) => await RunActionAsync(() =>
                {
                    System.Diagnostics.Process.Start(new System.Diagnostics.ProcessStartInfo(_features.SkillFile) { UseShellExecute = true });
                    return Task.CompletedTask;
                }));
                menu.Items.Add(skill);
            }
        }
        menu.Items.Add(new ToolStripSeparator());
        menu.Items.Add("Exit", null, async (_, _) => await ExitAsync());
        return menu;
    }

    private static void AddValueRow(TableLayoutPanel layout, int row, string title, Label value)
    {
        layout.RowStyles.Add(new RowStyle(SizeType.Absolute, 30));
        layout.Controls.Add(new Label { Text = title, AutoSize = true, Anchor = AnchorStyles.Left }, 0, row);
        value.AutoSize = true;
        value.Anchor = AnchorStyles.Left;
        layout.Controls.Add(value, 1, row);
    }

    private static TableLayoutPanel BuildButtonsPanel(Button leftButton, Button rightButton)
    {
        leftButton.Width = 140;
        rightButton.Width = 140;
        leftButton.Height = 30;
        rightButton.Height = 30;

        var panel = new TableLayoutPanel
        {
            Dock = DockStyle.Fill,
            ColumnCount = 2,
            RowCount = 1
        };
        panel.ColumnStyles.Add(new ColumnStyle(SizeType.Absolute, 150));
        panel.ColumnStyles.Add(new ColumnStyle(SizeType.Absolute, 150));
        panel.Controls.Add(leftButton, 0, 0);
        panel.Controls.Add(rightButton, 1, 0);
        return panel;
    }

    private async Task RunActionAsync(Func<Task> action)
    {
        if (_actionInProgress || _exiting)
        {
            return;
        }

        _actionInProgress = true;
        SetButtonsEnabled(false);
        try
        {
            await action();
            await SynchronizeAndRefreshStatusAsync();
        }
        catch (Exception error)
        {
            _trayIcon.ShowBalloonTip(3500, "Codex Telegram Bridge", error.Message, ToolTipIcon.Error);
        }
        finally
        {
            SetButtonsEnabled(true);
            _actionInProgress = false;
        }
    }

    private async Task OnShownAsync()
    {
        Hide();

        try
        {
            if (_features is not null)
            {
                try { await _features.CleanupUpdatesAsync(); }
                catch (Exception error) { System.Diagnostics.Debug.WriteLine(error.Message); }
            }
            if (_features is null || File.Exists(_runtime.EnvironmentFilePath))
                await RunActionAsync(StartBridgeAsync);
            else
                _trayIcon.ShowBalloonTip(5000, "Codex Telegram Bridge", "Right-click the tray icon and choose Configure Telegram to get started.", ToolTipIcon.Info);
            if (!_exiting)
            {
                _statusTimer.Start();
                if (_features is not null) _updateTimer.Start();
            }
        }
        catch (Exception error)
        {
            _trayIcon.ShowBalloonTip(3500, "Codex Telegram Bridge", error.Message, ToolTipIcon.Error);
        }
    }

    private void OnFormClosing(object? sender, FormClosingEventArgs eventArgs)
    {
        if (_allowClose)
        {
            return;
        }

        eventArgs.Cancel = true;
        Hide();
    }

    private void OnFormClosed()
    {
        _trayIcon.Visible = false;
        _trayIcon.Dispose();
        _trayMenu.Dispose();
        _statusTimer.Dispose();
        _updateTimer.Dispose();
        _runtime.Dispose();
    }

    private async Task ExitAsync()
    {
        if (_exiting)
        {
            return;
        }
        _exiting = true;
        _statusTimer.Stop();
        _updateTimer.Stop();
        SetButtonsEnabled(false);
        try
        {
            // Let startup or an explicit command finish before stopping its process.
            while (_actionInProgress)
            {
                await Task.Delay(50);
            }
            await StopBridgeAsync();
            _allowClose = true;
            Close();
        }
        catch (Exception error)
        {
            _allowClose = false;
            _exiting = false;
            SetButtonsEnabled(true);
            _statusTimer.Start();
            if (_features is not null) _updateTimer.Start();
            _trayIcon.ShowBalloonTip(3500, "Codex Telegram Bridge", error.Message, ToolTipIcon.Error);
        }
    }

    private Task OpenLogsAsync()
    {
        _runtime.OpenLogs();
        return Task.CompletedTask;
    }

    private async Task ConfigureTelegramAsync()
    {
        if (_features is null) return;
        if (File.Exists(_runtime.EnvironmentFilePath))
        {
            MessageBox.Show("Telegram is already configured. Stop the bridge and follow the guide if you need to change the token.", Text);
            return;
        }
        if (MessageBox.Show("Create a private bot with @BotFather, save its token in a local text file, and have your numeric Telegram user ID ready. Never paste the token into a chat.", Text,
            MessageBoxButtons.OKCancel, MessageBoxIcon.Information) != DialogResult.OK) return;
        using var dialog = new OpenFileDialog { Title = "Choose your local Telegram bot token file", Filter = "Text files|*.txt|All files|*.*" };
        if (dialog.ShowDialog() != DialogResult.OK) return;
        var id = Microsoft.VisualBasic.Interaction.InputBox("Enter your numeric Telegram user ID (not your @username). See INSTALL.md if you don't know it.", Text).Trim();
        if (id.Length == 0) return;
        await _features.ConfigureTelegramAsync(dialog.FileName, id);
        await StartBridgeAsync();
    }

    private Task ConfigureVoiceAsync()
    {
        if (_features is not null)
        {
            using var form = new VoiceSetupForm(_features);
            form.ShowDialog();
        }
        return Task.CompletedTask;
    }

    private async Task InstallSkillToFolderAsync()
    {
        using var dialog = new FolderBrowserDialog { Description = "Choose your Codex skills folder (a telegram-bridge subfolder will be created)." };
        if (dialog.ShowDialog() == DialogResult.OK) await InstallSkillAsync(dialog.SelectedPath);
    }

    private async Task InstallSkillAsync(string? folder)
    {
        if (_features is null) return;
        var preview = await _features.SkillAsync("preview", folder);
        if (!preview.Ok || preview.Status == "conflict" || preview.Status == "already-installed")
        {
            var notice = preview.Error ?? (preview.Status == "already-installed" ? "This skill is already installed." : "The existing skill was not changed.");
            MessageBox.Show(notice + "\n" + preview.Path, Text);
            return;
        }
        if (MessageBox.Show($"Copy the optional Telegram Bridge skill to:\n{preview.Path}\n\nExisting skills will not be overwritten.", Text,
            MessageBoxButtons.YesNo, MessageBoxIcon.Question) != DialogResult.Yes) return;
        var result = await _features.SkillAsync("install", folder);
        MessageBox.Show(result.Ok ? $"Skill installed at {result.Path}. Start a new Codex chat if it does not appear." :
            result.Error ?? "The skill was not installed.", Text);
    }

    private async Task CheckForUpdatesAsync(bool interactive)
    {
        if (_features is null || _checkingUpdates || _exiting) return;
        _checkingUpdates = true;
        try
        {
            var result = await _features.CheckAsync();
            if (_exiting || IsDisposed) return;
            if (result.Release is not { } release)
            {
                if (interactive) MessageBox.Show($"Installed version: {result.Version}. No newer stable release was found.", Text);
                return;
            }
            if (!interactive)
            {
                _trayIcon.ShowBalloonTip(5000, Text, $"Version {release.Version} is available. Right-click and choose Check for updates.", ToolTipIcon.Info);
                return;
            }
            if (release.Download is null)
            {
                if (MessageBox.Show($"Version {release.Version} is available, but no verifiable installer was found. Open its release notes?", Text,
                    MessageBoxButtons.YesNo) == DialogResult.Yes)
                    System.Diagnostics.Process.Start(new System.Diagnostics.ProcessStartInfo(release.Page) { UseShellExecute = true });
                return;
            }
            var size = (release.Download.Size / (1024.0 * 1024)).ToString("0");
            if (MessageBox.Show($"Version {release.Version} is available ({size} MiB). Download the installer? It will not run automatically.", Text,
                MessageBoxButtons.YesNo, MessageBoxIcon.Question) != DialogResult.Yes) return;
            var download = await _features.DownloadAsync(release.Version);
            if (_exiting || IsDisposed) return;
            if (MessageBox.Show("Installer downloaded and verified against the release checksum. To install, exit the tray, then run the installer yourself. Open its folder now?",
                Text, MessageBoxButtons.YesNo, MessageBoxIcon.Information) == DialogResult.Yes)
                System.Diagnostics.Process.Start(new System.Diagnostics.ProcessStartInfo(Path.GetDirectoryName(download.InstallerPath)!) { UseShellExecute = true });
        }
        catch (Exception error)
        {
            if (interactive && !_exiting && !IsDisposed)
                MessageBox.Show(error.Message, "Update check failed", MessageBoxButtons.OK, MessageBoxIcon.Warning);
        }
        finally { _checkingUpdates = false; }
    }

    private async Task SynchronizeAndRefreshStatusAsync()
    {
        var codexStatus = await _codex.GetStatusAsync();
        var bridgeStatus = await _runtime.GetStatusFastAsync();
        if (_allowClose || IsDisposed)
        {
            return;
        }
        UpdateStatus(new TrayStatusSnapshot(
            _autostart.IsEnabled(),
            bridgeStatus.Running,
            bridgeStatus.ProcessCount,
            codexStatus.Running,
            codexStatus.UiProcessCount,
            codexStatus.AppServerProcessCount));
    }

    private async Task SynchronizeAndRefreshStatusSafeAsync()
    {
        if (_synchronizationInProgress || _actionInProgress || _exiting)
        {
            return;
        }

        _synchronizationInProgress = true;
        try
        {
            await SynchronizeAndRefreshStatusAsync();
        }
        catch (Exception error)
        {
            _trayIcon.ShowBalloonTip(3500, "Codex Telegram Bridge", error.Message, ToolTipIcon.Error);
        }
        finally
        {
            _synchronizationInProgress = false;
        }
    }

    private Task ToggleAutostartAsync()
    {
        if (_autostart.IsEnabled())
        {
            _autostart.Disable();
        }
        else
        {
            _autostart.Enable();
        }

        return Task.CompletedTask;
    }

    private async Task StartBridgeAsync()
    {
        await _runtime.StartBridgeAsync();
    }

    private async Task StopBridgeAsync()
    {
        await _runtime.StopBridgeAsync();
    }

    private async Task StartCodexAsync()
    {
        await _codex.StartAsync();
    }

    private async Task StopCodexAsync()
    {
        await _codex.StopAsync();
    }

    private void SetButtonsEnabled(bool enabled)
    {
        _startBridgeButton.Enabled = enabled;
        _stopBridgeButton.Enabled = enabled;
        _startCodexButton.Enabled = enabled;
        _stopCodexButton.Enabled = enabled;
        _toggleAutostartButton.Enabled = enabled;
        _openLogsButton.Enabled = enabled;
    }
}
