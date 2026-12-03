namespace BridgeTray;

internal enum UpdatePhase { Checking, Downloading, Installing }

internal sealed class UpdateProgressForm : Form
{
    private readonly UiLanguage _language;
    private readonly string _currentVersion;
    private readonly Label _version = new() { Dock = DockStyle.Fill };
    private readonly Label _step = new() { Dock = DockStyle.Fill };

    internal string VersionLine => _version.Text;
    internal string StepLine => _step.Text;

    public UpdateProgressForm(UiLanguage language, string currentVersion)
    {
        _language = language;
        _currentVersion = currentVersion;
        Text = language.Text("Codex Telegram Bridge update", "Обновление Codex Telegram Bridge");
        ClientSize = new Size(510, 220);
        FormBorderStyle = FormBorderStyle.FixedDialog;
        StartPosition = FormStartPosition.CenterScreen;
        ControlBox = false;
        ShowInTaskbar = true;
        AutoScaleMode = AutoScaleMode.Dpi;
        var layout = new TableLayoutPanel { Dock = DockStyle.Fill, Padding = new Padding(22), ColumnCount = 1, RowCount = 4 };
        layout.RowStyles.Add(new RowStyle(SizeType.Absolute, 24));
        layout.RowStyles.Add(new RowStyle(SizeType.Percent, 100));
        layout.RowStyles.Add(new RowStyle(SizeType.Absolute, 24));
        layout.RowStyles.Add(new RowStyle(SizeType.Absolute, 54));
        layout.Controls.Add(_version, 0, 0);
        layout.Controls.Add(_step, 0, 1);
        layout.Controls.Add(new ProgressBar { Dock = DockStyle.Fill, Style = ProgressBarStyle.Marquee, MarqueeAnimationSpeed = 24 }, 0, 2);
        layout.Controls.Add(new Label
        {
            Dock = DockStyle.Fill,
            Padding = new Padding(0, 10, 0, 0),
            UseMnemonic = false,
            Text = language.Text("The installer will show file progress. The tray will restart and remove its download. Codex stays open.",
                "Установщик покажет ход установки. Трей перезапустится, скачанный файл будет удалён. Codex останется открыт.")
        }, 0, 3);
        Controls.Add(layout);
        Report(UpdatePhase.Checking);
    }

    internal void Report(UpdatePhase phase, string? version = null)
    {
        _version.Text = version is null
            ? _language.Text($"Installed: {_currentVersion}", $"Установлена версия {_currentVersion}")
            : _language.Text($"Update: {_currentVersion} → {version}", $"Обновление: {_currentVersion} → {version}");
        _step.Text = phase switch
        {
            UpdatePhase.Checking => _language.Text("1 of 3. Checking for the latest release…", "1 из 3. Проверяем последний выпуск…"),
            UpdatePhase.Downloading => _language.Text("2 of 3. Downloading Setup and verifying its SHA-256…", "2 из 3. Скачиваем установщик и проверяем SHA-256…"),
            _ => _language.Text("3 of 3. Verification passed. Opening the installer…", "3 из 3. Проверка пройдена. Открываем установщик…")
        };
    }
}
