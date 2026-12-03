namespace BridgeTray;

internal sealed class TrayUpdates(Func<Task<UpdateCheck>> check, Func<string, Task<InstallerDownload>> download)
{
    public AvailableUpdate? Available { get; private set; }

    internal static string Tooltip(UiLanguage language, string version, bool downloading) => downloading
        ? language.Text($"Codex Telegram Bridge: downloading {version}", $"Codex Telegram Bridge: скачивание {version}")
        : language.Text($"Codex Telegram Bridge: {version} available", $"Codex Telegram Bridge: доступна {version}");

    internal static string MenuLabel(UiLanguage language, string? version, bool checking, bool downloading)
    {
        if (downloading && version is not null)
            return language.Text($"Downloading {version}…", $"Скачивание {version}…");
        if (checking)
            return language.Text("Checking for updates…", "Проверяем обновления…");
        return version is null ? language.Text("Check for updates…", "Проверить обновления…")
            : language.Text($"Update to {version}…", $"Обновить до {version}…");
    }

    public async Task<UpdateCheck> CheckAsync()
    {
        var result = await check();
        Available = result.Release;
        return result;
    }

    public async Task<PreparedUpdate?> PrepareInteractiveAsync(Func<UpdateCheck, bool> authorize)
    {
        var result = await CheckAsync();
        if (!authorize(result) || result.Release is not { Download: { } verified } release)
            return null;

        var installer = await download(release.Version);
        return new(release.Version, installer.InstallerPath, verified.Sha256);
    }
}

internal sealed record PreparedUpdate(string Version, string Path, string Sha256);
