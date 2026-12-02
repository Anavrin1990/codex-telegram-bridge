namespace BridgeTray;

internal sealed class VoiceSetupForm : Form
{
    private readonly InstalledFeatures _features;
    private readonly ComboBox _device = new() { DropDownStyle = ComboBoxStyle.DropDownList, Dock = DockStyle.Fill };
    private readonly TextBox _model = new() { Dock = DockStyle.Fill };
    private readonly TextBox _python = new() { Dock = DockStyle.Fill };
    private readonly TextBox _cuda = new() { Dock = DockStyle.Fill };
    private readonly Label _status = new() { Dock = DockStyle.Fill, AutoEllipsis = true };
    private readonly FlowLayoutPanel _actions = new() { Dock = DockStyle.Fill };
    private bool _busy;

    public VoiceSetupForm(InstalledFeatures features)
    {
        _features = features;
        Text = "Voice recognition";
        StartPosition = FormStartPosition.CenterParent;
        ClientSize = new Size(720, 285);
        MinimumSize = new Size(640, 320);
        _device.Items.AddRange(["CPU", "NVIDIA (CUDA)"]);
        var existing = features.ReadVoice();
        _device.SelectedIndex = existing?.Device == "nvidia" ? 1 : 0;
        _model.Text = existing?.ModelPath ?? "";
        _python.Text = existing?.PythonPath ?? "";
        _cuda.Text = existing?.CudaDllDir ?? "";
        _status.Text = "Leave paths empty to search standard cache and runtime locations.";
        var layout = new TableLayoutPanel { ColumnCount = 3, RowCount = 7, Dock = DockStyle.Fill, Padding = new Padding(12) };
        layout.ColumnStyles.Add(new ColumnStyle(SizeType.Absolute, 125));
        layout.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100));
        layout.ColumnStyles.Add(new ColumnStyle(SizeType.Absolute, 82));
        for (var row = 0; row < 4; row++) layout.RowStyles.Add(new RowStyle(SizeType.Absolute, 34));
        layout.RowStyles.Add(new RowStyle(SizeType.Percent, 100));
        layout.RowStyles.Add(new RowStyle(SizeType.Absolute, 42));
        layout.Controls.Add(new Label { Text = "Device", AutoSize = true }, 0, 0);
        layout.Controls.Add(_device, 1, 0);
        AddPathRow(layout, 1, "Model folder", _model, true);
        AddPathRow(layout, 2, "Python", _python, false);
        AddPathRow(layout, 3, "CUDA DLL folder", _cuda, true);
        layout.Controls.Add(_status, 0, 4);
        layout.SetColumnSpan(_status, 3);
        layout.Controls.Add(_actions, 0, 5);
        layout.SetColumnSpan(_actions, 3);
        AddAction("Find installed", async () => await ProbeAsync("probe"));
        AddAction("Download missing…", async () =>
        {
            var size = _device.SelectedIndex == 1 ? "The optional NVIDIA libraries can take several GB." : "The optional model and CPU runtime need additional disk space.";
            if (MessageBox.Show(this, $"{size}\n\nDownload only the missing components into this app's user-data? No drivers or system packages are changed.",
                "Download voice components", MessageBoxButtons.YesNo, MessageBoxIcon.Question) == DialogResult.Yes)
                await ProbeAsync("prepare", true);
        });
        AddAction("Test and save", async () =>
        {
            var result = await ProbeAsync("smoke");
            if (!result.Ok || result.ModelPath is null || result.PythonPath is null) return;
            _features.SaveVoice(new(true, Device, result.ModelPath, result.PythonPath, result.CudaDllDir));
            MessageBox.Show(this, "Voice settings saved. Restart the bridge to use them.", Text);
        });
        AddAction("Disable voice", () =>
        {
            _features.SaveVoice(new(false, Device, null, null, null));
            _status.Text = "Voice disabled. No files deleted. Restart the bridge to apply.";
            return Task.CompletedTask;
        });
        Controls.Add(layout);
        FormClosing += (_, e) => { if (_busy) e.Cancel = true; };
    }

    private string Device => _device.SelectedIndex == 1 ? "nvidia" : "cpu";

    private void AddAction(string text, Func<Task> action)
    {
        var button = new Button { Text = text, AutoSize = true };
        button.Click += async (_, _) =>
        {
            if (_busy) return;
            _busy = true;
            _actions.Enabled = _device.Enabled = _model.Enabled = _python.Enabled = _cuda.Enabled = false;
            try { await action(); }
            catch (Exception error) { _status.Text = error.Message; }
            finally { _busy = false; _actions.Enabled = _device.Enabled = _model.Enabled = _python.Enabled = _cuda.Enabled = true; }
        };
        _actions.Controls.Add(button);
    }

    private static void AddPathRow(TableLayoutPanel layout, int row, string name, TextBox field, bool folder)
    {
        layout.Controls.Add(new Label { Text = name, AutoSize = true }, 0, row);
        layout.Controls.Add(field, 1, row);
        var button = new Button { Text = "Browse…", AutoSize = true };
        button.Click += (_, _) =>
        {
            if (folder)
            {
                using var dialog = new FolderBrowserDialog();
                if (dialog.ShowDialog() == DialogResult.OK) field.Text = dialog.SelectedPath;
            }
            else
            {
                using var dialog = new OpenFileDialog { Filter = "Python executable|python.exe|All files|*.*" };
                if (dialog.ShowDialog() == DialogResult.OK) field.Text = dialog.FileName;
            }
        };
        layout.Controls.Add(button, 2, row);
    }

    private async Task<VoicePackResult> ProbeAsync(string command, bool download = false)
    {
        _status.Text = download ? "Preparing voice components. This can take several minutes…" : "Checking voice components…";
        var result = await _features.VoiceAsync(command, Device, _model.Text, _python.Text, _cuda.Text, download);
        if (result.ModelPath is not null) _model.Text = result.ModelPath;
        if (result.PythonPath is not null) _python.Text = result.PythonPath;
        if (result.CudaDllDir is not null) _cuda.Text = result.CudaDllDir;
        _status.Text = result.Ok
            ? (command == "smoke" ? "The voice device passed the transcription test." : "Components found. Use Test and save to verify them.")
            : result.Error ?? "Components missing. Choose an existing folder or install the missing components.";
        return result;
    }
}
