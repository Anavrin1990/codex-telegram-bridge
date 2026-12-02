namespace BridgeTray;

internal sealed class VoiceSetupForm : Form
{
    private readonly InstalledFeatures _features;
    private readonly UiLanguage _language;
    private readonly ComboBox _device = new() { DropDownStyle = ComboBoxStyle.DropDownList, Dock = DockStyle.Fill };
    private readonly TextBox _model = new() { Dock = DockStyle.Fill };
    private readonly TextBox _python = new() { Dock = DockStyle.Fill };
    private readonly TextBox _cuda = new() { Dock = DockStyle.Fill };
    private readonly Label _status = new() { Dock = DockStyle.Fill, AutoEllipsis = true };
    private readonly FlowLayoutPanel _actions = new() { Dock = DockStyle.Fill };
    private bool _busy;

    public VoiceSetupForm(InstalledFeatures features, UiLanguage language)
    {
        _features = features;
        _language = language;
        Text = T("Voice recognition", "Распознавание речи");
        StartPosition = FormStartPosition.CenterParent;
        ClientSize = new Size(720, 285);
        MinimumSize = new Size(640, 320);
        _device.Items.AddRange(["CPU", "NVIDIA (CUDA)"]);
        var existing = features.ReadVoice();
        _device.SelectedIndex = existing?.Device == "nvidia" ? 1 : 0;
        _model.Text = existing?.ModelPath ?? "";
        _python.Text = existing?.PythonPath ?? "";
        _cuda.Text = existing?.CudaDllDir ?? "";
        _status.Text = T("Leave paths empty to search standard cache and runtime locations.",
            "Оставьте поля пустыми, чтобы искать модель и библиотеки в стандартных папках.");
        var layout = new TableLayoutPanel { ColumnCount = 3, RowCount = 7, Dock = DockStyle.Fill, Padding = new Padding(12) };
        layout.ColumnStyles.Add(new ColumnStyle(SizeType.Absolute, 150));
        layout.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100));
        layout.ColumnStyles.Add(new ColumnStyle(SizeType.Absolute, 94));
        for (var row = 0; row < 4; row++) layout.RowStyles.Add(new RowStyle(SizeType.Absolute, 34));
        layout.RowStyles.Add(new RowStyle(SizeType.Percent, 100));
        layout.RowStyles.Add(new RowStyle(SizeType.Absolute, 70));
        layout.Controls.Add(new Label { Text = T("Device", "Устройство"), AutoSize = true }, 0, 0);
        layout.Controls.Add(_device, 1, 0);
        AddPathRow(layout, 1, T("Model folder", "Папка модели"), _model, true);
        AddPathRow(layout, 2, "Python", _python, false);
        AddPathRow(layout, 3, T("CUDA DLL folder", "Папка DLL для CUDA"), _cuda, true);
        layout.Controls.Add(_status, 0, 4);
        layout.SetColumnSpan(_status, 3);
        layout.Controls.Add(_actions, 0, 5);
        layout.SetColumnSpan(_actions, 3);
        AddAction(T("Find installed", "Найти файлы"), async () => await ProbeAsync("probe"));
        AddAction(T("Download missing…", "Скачать недостающее…"), async () =>
        {
            var size = _device.SelectedIndex == 1 ? T("The optional NVIDIA libraries can take several GB.", "Библиотеки NVIDIA могут занять несколько ГБ.")
                : T("The optional model and CPU runtime need additional disk space.", "Для модели и компонентов CPU потребуется место на диске.");
            if (MessageBox.Show(this, size + "\n\n" + T("Download only the missing components into this app's user-data? No drivers or system packages are changed.",
                "Скачать недостающие компоненты в папку приложения? Драйверы и системные пакеты не изменятся."),
                T("Download voice components", "Загрузка компонентов распознавания"), MessageBoxButtons.YesNo, MessageBoxIcon.Question) == DialogResult.Yes)
                await ProbeAsync("prepare", true);
        });
        AddAction(T("Test and save", "Проверить и сохранить"), async () =>
        {
            var result = await ProbeAsync("smoke");
            if (!result.Ok || result.ModelPath is null || result.PythonPath is null) return;
            _features.SaveVoice(new(true, Device, result.ModelPath, result.PythonPath, result.CudaDllDir));
            MessageBox.Show(this, T("Voice settings saved. Restart the bridge to use them.", "Настройки сохранены. Перезапустите бридж, чтобы их применить."), Text);
        });
        AddAction(T("Disable voice", "Отключить распознавание"), () =>
        {
            _features.SaveVoice(new(false, Device, null, null, null));
            _status.Text = T("Voice disabled. No files deleted. Restart the bridge to apply.",
                "Распознавание отключено. Файлы не удалены. Перезапустите бридж, чтобы применить настройку.");
            return Task.CompletedTask;
        });
        Controls.Add(layout);
        FormClosing += (_, e) => { if (_busy) e.Cancel = true; };
    }

    private string Device => _device.SelectedIndex == 1 ? "nvidia" : "cpu";
    private string T(string en, string ru) => _language.Text(en, ru);

    private void AddAction(string text, Func<Task> action)
    {
        var button = new Button { Text = text, AutoSize = true };
        button.Click += async (_, _) =>
        {
            if (_busy) return;
            _busy = true;
            _actions.Enabled = _device.Enabled = _model.Enabled = _python.Enabled = _cuda.Enabled = false;
            try { await action(); }
            catch (Exception error) { _status.Text = T("The voice operation failed.", "Не удалось выполнить действие.") + "\n" + error.Message; }
            finally { _busy = false; _actions.Enabled = _device.Enabled = _model.Enabled = _python.Enabled = _cuda.Enabled = true; }
        };
        _actions.Controls.Add(button);
    }

    private void AddPathRow(TableLayoutPanel layout, int row, string name, TextBox field, bool folder)
    {
        layout.Controls.Add(new Label { Text = name, AutoSize = true }, 0, row);
        layout.Controls.Add(field, 1, row);
        var button = new Button { Text = T("Browse…", "Обзор…"), AutoSize = true };
        button.Click += (_, _) =>
        {
            if (folder)
            {
                using var dialog = new FolderBrowserDialog();
                if (dialog.ShowDialog() == DialogResult.OK) field.Text = dialog.SelectedPath;
            }
            else
            {
                using var dialog = new OpenFileDialog { Filter = T("Python executable|python.exe|All files|*.*", "Программа Python|python.exe|Все файлы|*.*") };
                if (dialog.ShowDialog() == DialogResult.OK) field.Text = dialog.FileName;
            }
        };
        layout.Controls.Add(button, 2, row);
    }

    private async Task<VoicePackResult> ProbeAsync(string command, bool download = false)
    {
        _status.Text = download ? T("Preparing voice components. This can take several minutes…", "Подготавливаем компоненты. Это может занять несколько минут…")
            : T("Checking voice components…", "Проверяем компоненты распознавания…");
        var result = await _features.VoiceAsync(command, Device, _model.Text, _python.Text, _cuda.Text, download);
        if (result.ModelPath is not null) _model.Text = result.ModelPath;
        if (result.PythonPath is not null) _python.Text = result.PythonPath;
        if (result.CudaDllDir is not null) _cuda.Text = result.CudaDllDir;
        _status.Text = result.Ok
            ? (command == "smoke" ? T("The voice device passed the transcription test.", "Распознавание на выбранном устройстве работает.")
                : T("Components found. Use Test and save to verify them.", "Компоненты найдены. Нажмите «Проверить и сохранить»."))
            : T("Components missing. Choose an existing folder or install the missing components.",
                "Компоненты не найдены. Укажите существующую папку или скачайте недостающее.")
                + (result.Error is null ? "" : "\n" + result.Error);
        return result;
    }
}
