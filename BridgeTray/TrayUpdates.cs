namespace BridgeTray;

internal sealed class TrayUpdates(Func<Task<UpdateCheck>> check, Func<string, Task<InstallerDownload>> download)
{
    public AvailableUpdate? Available { get; private set; }

    internal static string Tooltip(UiLanguage language, string version, bool downloading) => downloading
        ? language.Text($"Codex Telegram Bridge: downloading {version}", $"Codex Telegram Bridge: скачивание {version}")
        : language.Text($"Codex Telegram Bridge: {version} available", $"Codex Telegram Bridge: доступна {version}");

    public async Task<UpdateCheck> CheckAsync()
    {
        var result = await check();
        Available = result.Release;
        return result;
    }

    public async Task<PreparedUpdate?> PrepareAsync(bool installRequested, Func<UpdateCheck, bool> onChecked)
    {
        var result = await CheckAsync();
        if (!onChecked(result) || !installRequested || result.Release is not { Download: { } verified } release)
            return null;

        var installer = await download(release.Version);
        return new(release.Version, installer.InstallerPath, verified.Sha256);
    }
}

internal sealed record PreparedUpdate(string Version, string Path, string Sha256);
