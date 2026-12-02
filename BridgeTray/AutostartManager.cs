using Microsoft.Win32;

namespace BridgeTray;

internal sealed class AutostartManager
{
    private const string RunEntryName = "CodexTelegramBridgeTray";
    internal const string InstalledRunEntryName = "CodexTelegramBridgeInstalledTray";
    private const string RunKeyPath = @"Software\Microsoft\Windows\CurrentVersion\Run";
    private const string ApprovalKeyPath = @"Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run";
    private readonly string _runKeyPath;
    private readonly string _approvalKeyPath;
    private readonly string _runEntryName;

    public AutostartManager() : this(RunKeyPath, ApprovalKeyPath,
        File.Exists(Path.Combine(AppContext.BaseDirectory, "installed-runtime.json"))
            ? InstalledRunEntryName : RunEntryName) { }

    internal AutostartManager(string runKeyPath, string approvalKeyPath)
        : this(runKeyPath, approvalKeyPath, RunEntryName) { }

    private AutostartManager(string runKeyPath, string approvalKeyPath, string runEntryName)
    {
        _runKeyPath = runKeyPath;
        _approvalKeyPath = approvalKeyPath;
        _runEntryName = runEntryName;
    }

    public void Enable()
    {
        using var key = Registry.CurrentUser.CreateSubKey(_runKeyPath, true);
        key?.SetValue(_runEntryName, BuildCommand());
        using var approval = Registry.CurrentUser.CreateSubKey(_approvalKeyPath, true);
        if (!IsApproved(approval?.GetValue(_runEntryName) as byte[]))
        {
            var enabled = new byte[12];
            enabled[0] = 2;
            approval?.SetValue(_runEntryName, enabled, RegistryValueKind.Binary);
        }
    }

    public void Disable()
    {
        using var key = Registry.CurrentUser.CreateSubKey(_runKeyPath, true);
        key?.DeleteValue(_runEntryName, false);
    }

    public bool IsEnabled()
    {
        using var key = Registry.CurrentUser.OpenSubKey(_runKeyPath, false);
        var currentValue = key?.GetValue(_runEntryName) as string;
        using var approval = Registry.CurrentUser.OpenSubKey(_approvalKeyPath, false);
        return string.Equals(Normalize(currentValue), Normalize(BuildCommand()), StringComparison.OrdinalIgnoreCase)
            && IsApproved(approval?.GetValue(_runEntryName) as byte[]);
    }

    private static bool IsApproved(byte[]? value) => value is null || (value.Length > 0 && value[0] is 2 or 6);

    private static string BuildCommand()
    {
        var executablePath = ExecutableLocator.GetPreferredExecutablePath();
        return $"\"{executablePath}\"";
    }

    private static string Normalize(string? value)
    {
        return (value ?? string.Empty).Trim();
    }
}
