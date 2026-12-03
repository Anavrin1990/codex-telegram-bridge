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
    private readonly ToolStripMenuItem _bridgeStatusItem = new() { Enabled = false };
    private readonly CodexDesktopManager _codex;
    private readonly Label _codexValue = new();
    private readonly ToolStripMenuItem _codexStatusItem = new() { Enabled = false };
    private readonly BridgeRuntimeManager _runtime;
    private readonly string _installedVersion;
    private readonly InstalledFeatures? _features;
    private readonly TrayUpdates? _updates;
    private readonly Icon _normalIcon = TrayIconFactory.CreateIcon();
    private readonly Icon _updateIcon = TrayIconFactory.CreateUpdateIcon();
    private ToolStripMenuItem? _updateItem;
    private readonly System.Windows.Forms.Timer _statusTimer;
    private readonly System.Windows.Forms.Timer _updateTimer = new() { Interval = (int)TimeSpan.FromHours(6).TotalMilliseconds };
    private bool _checkingUpdates;
    private bool _installingUpdate;
    private readonly NotifyIcon _trayIcon;
    private readonly ContextMenuStrip _trayMenu;
    private readonly ToolStripMenuItem _toggleAutostartItem = new();
    private readonly UiLanguage _language;
    private readonly List<Action> _localize = [];
    private readonly Dictionary<string, ToolStripMenuItem> _languageItems = [];
    private TrayStatusSnapshot? _snapshot;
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
        _installedVersion = ReadVersion(runtime.BridgeRoot);
        _language = new(runtime.DataDirectory, System.Globalization.CultureInfo.CurrentUICulture);
        _features = runtime.IsInstalled ? new(runtime.BridgeRoot, runtime.DataDirectory) : null;
        _updates = _features is null ? null : new(_features.CheckAsync, _features.DownloadAsync);
        _codex = codex;
        _autostart = autostart;

        Icon = _normalIcon;
        Text = "Codex Telegram Bridge";
        ClientSize = new Size(530, 290);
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
            Icon = _normalIcon,
            Text = "Codex Telegram Bridge",
            Visible = true,
            ContextMenuStrip = _trayMenu
        };
        _trayIcon.DoubleClick += (_, _) => ShowWindow();
        RefreshLanguage();

        _statusTimer = new System.Windows.Forms.Timer { Interval = 5000 };
        _statusTimer.Tick += async (_, _) => await SynchronizeAndRefreshStatusSafeAsync();
        _updateTimer.Tick += async (_, _) => await CheckForUpdatesAsync(false);

        Shown += async (_, _) => await OnShownAsync();
        FormClosing += OnFormClosing;
        FormClosed += (_, _) => OnFormClosed();
    }

    private static string ReadVersion(string root)
    {
        try
        {
            using var manifest = System.Text.Json.JsonDocument.Parse(File.ReadAllBytes(Path.Combine(root, "package.json")));
            if (manifest.RootElement.ValueKind == System.Text.Json.JsonValueKind.Object &&
                manifest.RootElement.TryGetProperty("version", out var value) &&
                value.ValueKind == System.Text.Json.JsonValueKind.String &&
                Version.TryParse(value.GetString(), out var parsed))
                return parsed.ToString();
        }
        catch (IOException) { }
        catch (UnauthorizedAccessException) { }
        catch (System.Text.Json.JsonException) { }
        return "—";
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
        _snapshot = snapshot;
        _bridgeValue.Text = snapshot.BridgeRunning
            ? T($"Running ({snapshot.BridgeProcessCount})", $"Работает ({snapshot.BridgeProcessCount})")
            : T("Stopped", "Остановлен");
        _codexValue.Text = snapshot.CodexRunning
            ? T($"Running ({snapshot.CodexUiProcessCount}/{snapshot.CodexAppServerProcessCount})", $"Работает ({snapshot.CodexUiProcessCount}/{snapshot.CodexAppServerProcessCount})")
            : T("Stopped", "Остановлен");
        _autostartValue.Text = snapshot.AutostartEnabled ? T("Enabled", "Включена") : T("Disabled", "Выключена");
        _toggleAutostartButton.Text = snapshot.AutostartEnabled ? T("Disable autostart", "Выключить автозапуск") : T("Enable autostart", "Включить автозапуск");
        _bridgeStatusItem.Text = snapshot.BridgeRunning
            ? T($"Bridge: running ({snapshot.BridgeProcessCount})", $"Бридж: работает ({snapshot.BridgeProcessCount})")
            : T("Bridge: stopped", "Бридж: остановлен");
        _codexStatusItem.Text = snapshot.CodexRunning
            ? T($"Codex: running ({snapshot.CodexUiProcessCount}/{snapshot.CodexAppServerProcessCount})", $"Codex: работает ({snapshot.CodexUiProcessCount}/{snapshot.CodexAppServerProcessCount})")
            : T("Codex: stopped", "Codex: остановлен");
        _toggleAutostartItem.Text = _toggleAutostartButton.Text;
        RefreshTrayTooltip();
    }

    private string T(string en, string ru) => _language.Text(en, ru);

    private static string WithDetail(string message, string? detail) => string.IsNullOrWhiteSpace(detail) ? message : message + "\n\n" + detail;

    private void ReportError(Exception error) => _trayIcon.ShowBalloonTip(3500, Text,
        WithDetail(T("The operation failed.", "Не удалось выполнить действие."), error.Message), ToolTipIcon.Error);

    private void Bind(Control control, string en, string ru) => _localize.Add(() => control.Text = T(en, ru));
    private void Bind(ToolStripItem item, string en, string ru) => _localize.Add(() => item.Text = T(en, ru));

    private Label UiLabel(string en, string ru)
    {
        var label = new Label { AutoSize = true, Anchor = AnchorStyles.Left };
        Bind(label, en, ru);
        return label;
    }

    private void RefreshLanguage()
    {
        foreach (var apply in _localize) apply();
        foreach (var choice in _languageItems) choice.Value.Checked = choice.Key == _language.Mode;
        if (_snapshot is { } snapshot) UpdateStatus(snapshot);
        else
        {
            _bridgeStatusItem.Text = T("Bridge: checking", "Бридж: проверка");
            _codexStatusItem.Text = T("Codex: checking", "Codex: проверка");
            _toggleAutostartItem.Text = T("Autostart: checking", "Автозагрузка: проверка");
        }
        RefreshUpdateIndicator();
    }

    private void RefreshTrayTooltip()
    {
        var title = _installedVersion == "—" ? Text : $"{Text} {_installedVersion}";
        _trayIcon.Text = _updates?.Available is { } update
            ? TrayUpdates.Tooltip(_language, update.Version, _installingUpdate)
            : _snapshot is null ? title
            : _snapshot.BridgeRunning ? T($"{title}: running", $"{title}: работает")
            : T($"{title}: stopped", $"{title}: остановлен");
    }

    private void RefreshUpdateIndicator()
    {
        if (_updateItem is null || _exiting || IsDisposed) return;
        var update = _updates?.Available;
        _updateItem.Text = update is null ? T("Check for updates…", "Проверить обновления…")
            : _installingUpdate ? T($"Downloading {update.Version}…", $"Скачивание {update.Version}…")
            : T($"Update to {update.Version}…", $"Обновить до {update.Version}…");
        _updateItem.Tag = update is null ? null : "update-available";
        _updateItem.Enabled = !_checkingUpdates;
        var nextIcon = update is null ? _normalIcon : _updateIcon;
        if (!ReferenceEquals(_trayIcon.Icon, nextIcon)) _trayIcon.Icon = nextIcon;
        RefreshTrayTooltip();
    }

    private void SelectLanguage(string mode)
    {
        try { _language.Select(mode); RefreshLanguage(); }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException)
        {
            MessageBox.Show(T("Could not save the language setting.", "Не удалось сохранить язык интерфейса.") + "\n\n" + error.Message, Text);
        }
    }

    private void BuildUi()
    {
        var layout = new TableLayoutPanel
        {
            Dock = DockStyle.Fill,
            Padding = new Padding(14),
            ColumnCount = 2,
            RowCount = 7
        };
        layout.ColumnStyles.Add(new ColumnStyle(SizeType.Absolute, 120));
        layout.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100));

        AddValueRow(layout, 0, UiLabel("Version", "Версия"), new Label { Text = _installedVersion });
        AddValueRow(layout, 1, UiLabel("Bridge", "Бридж"), _bridgeValue);
        AddValueRow(layout, 2, UiLabel("Codex", "Codex"), _codexValue);
        AddValueRow(layout, 3, UiLabel("Autostart", "Автозагрузка"), _autostartValue);

        layout.RowStyles.Add(new RowStyle(SizeType.Absolute, 44));
        var bridgeButtons = BuildButtonsPanel(_startBridgeButton, _stopBridgeButton);
        Bind(_startBridgeButton, "Start bridge", "Запустить бридж");
        Bind(_stopBridgeButton, "Stop bridge", "Остановить бридж");
        _startBridgeButton.Click += async (_, _) => await RunActionAsync(StartBridgeAsync);
        _stopBridgeButton.Click += async (_, _) => await RunActionAsync(StopBridgeAsync);
        layout.Controls.Add(UiLabel("Bridge", "Бридж"), 0, 4);
        layout.Controls.Add(bridgeButtons, 1, 4);

        layout.RowStyles.Add(new RowStyle(SizeType.Absolute, 44));
        var codexButtons = BuildButtonsPanel(_startCodexButton, _stopCodexButton);
        Bind(_startCodexButton, "Start Codex", "Запустить Codex");
        Bind(_stopCodexButton, "Stop Codex", "Остановить Codex");
        _startCodexButton.Click += async (_, _) => await RunActionAsync(StartCodexAsync);
        _stopCodexButton.Click += async (_, _) => await RunActionAsync(StopCodexAsync);
        layout.Controls.Add(UiLabel("Codex", "Codex"), 0, 5);
        layout.Controls.Add(codexButtons, 1, 5);

        layout.RowStyles.Add(new RowStyle(SizeType.Absolute, 44));
        var toolsButtons = BuildButtonsPanel(_toggleAutostartButton, _openLogsButton);
        Bind(_toggleAutostartButton, "Toggle autostart", "Переключить автозапуск");
        Bind(_openLogsButton, "Open logs", "Открыть журнал");
        _toggleAutostartButton.Click += async (_, _) => await RunActionAsync(ToggleAutostartAsync);
        _openLogsButton.Click += async (_, _) => await RunActionAsync(OpenLogsAsync);
        layout.Controls.Add(UiLabel("Tools", "Инструменты"), 0, 6);
        layout.Controls.Add(toolsButtons, 1, 6);

        Controls.Add(layout);
    }

    private ContextMenuStrip BuildTrayMenu()
    {
        var menu = new ContextMenuStrip();
        var version = new ToolStripMenuItem { Enabled = false };
        Bind(version, $"Version {_installedVersion}", $"Версия {_installedVersion}");
        menu.Items.Add(version);
        void Add(ToolStripItemCollection items, string en, string ru, EventHandler click) => Bind(items.Add("", null, click), en, ru);
        Add(menu.Items, "Show", "Открыть окно", (_, _) => ShowWindow());
        menu.Items.Add(new ToolStripSeparator());
        menu.Items.Add(_bridgeStatusItem);
        menu.Items.Add(_codexStatusItem);
        menu.Items.Add(_toggleAutostartItem);
        menu.Items.Add(new ToolStripSeparator());
        Add(menu.Items, "Start bridge", "Запустить бридж", async (_, _) => await RunActionAsync(StartBridgeAsync));
        Add(menu.Items, "Stop bridge", "Остановить бридж", async (_, _) => await RunActionAsync(StopBridgeAsync));
        Add(menu.Items, "Start Codex", "Запустить Codex", async (_, _) => await RunActionAsync(StartCodexAsync));
        Add(menu.Items, "Stop Codex", "Остановить Codex", async (_, _) => await RunActionAsync(StopCodexAsync));
        Add(menu.Items, "Open bridge logs", "Открыть журнал бриджа", async (_, _) => await RunActionAsync(OpenLogsAsync));
        if (_features is not null)
        {
            menu.Items.Add(new ToolStripSeparator());
            Add(menu.Items, "Configure Telegram…", "Настроить Telegram…", async (_, _) => await RunActionAsync(ConfigureTelegramAsync));
            Add(menu.Items, "Voice recognition…", "Распознавание речи…", async (_, _) => await RunActionAsync(ConfigureVoiceAsync));
            _updateItem = new ToolStripMenuItem();
            _updateItem.Click += async (_, _) => await CheckForUpdatesAsync(true);
            menu.Items.Add(_updateItem);
            if (File.Exists(_features.SkillFile))
            {
                var skill = new ToolStripMenuItem();
                Bind(skill, "Codex skill", "Навык для Codex");
                Add(skill.DropDownItems, "Install for Codex…", "Установить для Codex…", async (_, _) => await RunActionAsync(() => InstallSkillAsync(null)));
                Add(skill.DropDownItems, "Choose a skills folder…", "Выбрать папку навыков…", async (_, _) => await RunActionAsync(InstallSkillToFolderAsync));
                Add(skill.DropDownItems, "Open SKILL.md to copy manually", "Открыть SKILL.md для копирования", async (_, _) => await RunActionAsync(() =>
                {
                    System.Diagnostics.Process.Start(new System.Diagnostics.ProcessStartInfo(_features.SkillFile) { UseShellExecute = true });
                    return Task.CompletedTask;
                }));
                menu.Items.Add(skill);
            }
        }
        menu.Items.Add(new ToolStripSeparator());
        var languages = new ToolStripMenuItem();
        Bind(languages, "Language / Язык", "Язык / Language");
        foreach (var (mode, en, ru) in new[] { ("auto", "Windows default", "Как в Windows"), ("ru", "Русский", "Русский"), ("en", "English", "English") })
        {
            var item = new ToolStripMenuItem();
            Bind(item, en, ru);
            item.Click += (_, _) => SelectLanguage(mode);
            languages.DropDownItems.Add(item);
            _languageItems.Add(mode, item);
        }
        menu.Items.Add(languages);
        Add(menu.Items, "Exit", "Выйти", async (_, _) => await ExitAsync());
        FluentTrayMenu.Apply(menu);
        return menu;
    }

    private static void AddValueRow(TableLayoutPanel layout, int row, Label title, Label value)
    {
        layout.RowStyles.Add(new RowStyle(SizeType.Absolute, 30));
        layout.Controls.Add(title, 0, row);
        value.AutoSize = true;
        value.Anchor = AnchorStyles.Left;
        layout.Controls.Add(value, 1, row);
    }

    private static TableLayoutPanel BuildButtonsPanel(Button leftButton, Button rightButton)
    {
        leftButton.Width = 174;
        rightButton.Width = 174;
        leftButton.Height = 30;
        rightButton.Height = 30;

        var panel = new TableLayoutPanel
        {
            Dock = DockStyle.Fill,
            ColumnCount = 2,
            RowCount = 1
        };
        panel.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 50));
        panel.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 50));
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
            ReportError(error);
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
        _ = CheckForUpdatesAsync(false);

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
                _trayIcon.ShowBalloonTip(5000, Text, T("Right-click the tray icon and choose Configure Telegram to get started.",
                    "Щёлкните правой кнопкой по значку в трее и выберите «Настроить Telegram»."), ToolTipIcon.Info);
            if (!_exiting)
            {
                _statusTimer.Start();
                if (_features is not null) _updateTimer.Start();
            }
        }
        catch (Exception error)
        {
            ReportError(error);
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
        _normalIcon.Dispose();
        _updateIcon.Dispose();
        _trayMenu.Dispose();
        _statusTimer.Dispose();
        _updateTimer.Dispose();
        _runtime.Dispose();
    }

    private async Task ExitAsync(PreparedUpdate? update = null)
    {
        if (_exiting || (update is null && _installingUpdate))
        {
            return;
        }
        _exiting = true;
        _statusTimer.Stop();
        _updateTimer.Stop();
        SetButtonsEnabled(false);
        var restartBridge = update is not null && _snapshot?.BridgeRunning == true;
        try
        {
            // Let startup or an explicit command finish before stopping its process.
            while (_actionInProgress)
            {
                await Task.Delay(50);
            }
            await StopBridgeAsync();
            if (update is not null)
                UpdateInstaller.Queue(update, _runtime.BridgeRoot, _runtime.DataDirectory, _language);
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
            if (restartBridge) await RunActionAsync(StartBridgeAsync);
            ReportError(error);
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
            MessageBox.Show(T("Telegram is already configured. Stop the bridge and follow the guide if you need to change the token.",
                "Telegram уже настроен. Чтобы сменить токен, остановите бридж и следуйте инструкции."), Text);
            return;
        }
        if (MessageBox.Show(T("Create a private bot with @BotFather, save its token in a local text file, and have your numeric Telegram user ID ready. Never paste the token into a chat.",
            "Создайте бота через @BotFather, сохраните токен в локальный текстовый файл и подготовьте свой числовой ID в Telegram. Не отправляйте токен в чат."), Text,
            MessageBoxButtons.OKCancel, MessageBoxIcon.Information) != DialogResult.OK) return;
        using var dialog = new OpenFileDialog { Title = T("Choose your local Telegram bot token file", "Выберите локальный файл с токеном Telegram"),
            Filter = T("Text files|*.txt|All files|*.*", "Текстовые файлы|*.txt|Все файлы|*.*") };
        if (dialog.ShowDialog() != DialogResult.OK) return;
        var id = Microsoft.VisualBasic.Interaction.InputBox(T("Enter your numeric Telegram user ID (not your @username). See INSTALL.md if you don't know it.",
            "Введите числовой ID пользователя Telegram, а не @имя. Как узнать ID: INSTALL.ru.md."), Text).Trim();
        if (id.Length == 0) return;
        await _features.ConfigureTelegramAsync(dialog.FileName, id);
        await StartBridgeAsync();
    }

    private Task ConfigureVoiceAsync()
    {
        if (_features is not null)
        {
            using var form = new VoiceSetupForm(_features, _language);
            form.ShowDialog();
        }
        return Task.CompletedTask;
    }

    private async Task InstallSkillToFolderAsync()
    {
        using var dialog = new FolderBrowserDialog { Description = T("Choose your Codex skills folder (a telegram-bridge subfolder will be created).",
            "Выберите папку навыков Codex. В ней появится подпапка telegram-bridge.") };
        if (dialog.ShowDialog() == DialogResult.OK) await InstallSkillAsync(dialog.SelectedPath);
    }

    private async Task InstallSkillAsync(string? folder)
    {
        if (_features is null) return;
        var preview = await _features.SkillAsync("preview", folder);
        if (!preview.Ok || preview.Status == "conflict" || preview.Status == "already-installed")
        {
            var notice = preview.Status == "already-installed" ? T("This skill is already installed.", "Навык уже установлен.")
                : WithDetail(T("The existing skill was not changed.", "Существующий навык не изменён."), preview.Error);
            MessageBox.Show(notice + "\n" + preview.Path, Text);
            return;
        }
        if (MessageBox.Show(T($"Copy the optional Telegram Bridge skill to:\n{preview.Path}\n\nExisting skills will not be overwritten.",
            $"Скопировать навык Telegram Bridge в папку:\n{preview.Path}\n\nСуществующие навыки не будут перезаписаны."), Text,
            MessageBoxButtons.YesNo, MessageBoxIcon.Question) != DialogResult.Yes) return;
        var result = await _features.SkillAsync("install", folder);
        MessageBox.Show(result.Ok ? T($"Skill installed at {result.Path}. Start a new Codex chat if it does not appear.",
            $"Навык установлен: {result.Path}. Если он не появился, откройте новый чат Codex.") :
            WithDetail(T("The skill was not installed.", "Не удалось установить навык."), result.Error), Text);
    }

    private async Task CheckForUpdatesAsync(bool interactive)
    {
        if (_updates is null || _checkingUpdates || _exiting) return;
        // An explicit Update click is consent; a manual check may ask for it.
        // Startup and timer checks never enter the interactive path.
        var installRequested = interactive && _updates.Available is not null;
        _checkingUpdates = true;
        UpdateProgressForm? progress = null;
        void ShowProgress(UpdatePhase phase, string? version = null)
        {
            progress ??= new UpdateProgressForm(_language, _installedVersion);
            progress.Report(phase, version);
            if (progress.Visible) return;
            progress.Show();
            progress.Activate();
        }
        try
        {
            RefreshUpdateIndicator();
            if (!interactive)
            {
                await _updates.CheckAsync();
                return;
            }
            if (installRequested) ShowProgress(UpdatePhase.Checking);
            var prepared = await _updates.PrepareInteractiveAsync(result =>
            {
                if (!HandleUpdateCheck(result, installRequested)) return false;
                ShowProgress(UpdatePhase.Downloading, result.Release!.Version);
                return true;
            });
            if (prepared is not null && !_exiting && !IsDisposed)
            {
                progress?.Report(UpdatePhase.Installing, prepared.Version);
                await ExitAsync(prepared);
            }
        }
        catch (Exception error)
        {
            if (interactive && !_exiting && !IsDisposed)
                MessageBox.Show(WithDetail(T("Could not update the bridge.", "Не удалось обновить бридж."), error.Message), Text,
                    MessageBoxButtons.OK, MessageBoxIcon.Warning);
        }
        finally
        {
            progress?.Dispose();
            _checkingUpdates = false;
            _installingUpdate = false;
            RefreshUpdateIndicator();
        }
    }

    private bool HandleUpdateCheck(UpdateCheck result, bool installRequested)
    {
        if (_exiting || IsDisposed) return false;
        RefreshUpdateIndicator();
        if (result.Release is not { } release)
        {
            MessageBox.Show(T($"Installed version: {result.Version}. No newer stable release was found.",
                $"Установлена версия {result.Version}. Более свежего стабильного выпуска нет."), Text);
            return false;
        }
        if (release.Download is null)
        {
            if (MessageBox.Show(T($"Version {release.Version} is available, but no verifiable installer was found. Open its release notes?",
                $"Доступна версия {release.Version}, но проверить её установщик не удалось. Открыть страницу выпуска?"), Text,
                MessageBoxButtons.YesNo) == DialogResult.Yes)
                System.Diagnostics.Process.Start(new System.Diagnostics.ProcessStartInfo(release.Page) { UseShellExecute = true });
            return false;
        }
        if (!installRequested && MessageBox.Show(
            T($"Version {release.Version} is available. Download and install it now? Codex will stay open.",
              $"Доступна версия {release.Version}. Скачать и установить сейчас? Codex останется открыт."),
            Text, MessageBoxButtons.YesNo, MessageBoxIcon.Question, MessageBoxDefaultButton.Button2) != DialogResult.Yes)
            return false;
        _installingUpdate = true;
        RefreshUpdateIndicator();
        return true;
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
            ReportError(error);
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
