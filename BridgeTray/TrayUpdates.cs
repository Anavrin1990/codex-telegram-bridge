namespace BridgeTray;

internal sealed class TrayUpdates(Func<Task<UpdateCheck>> check, Func<string, Task<InstallerDownload>> download)
{
    public AvailableUpdate? Available { get; private set; }

    public async Task<UpdateCheck> CheckAsync()
    {
        var result = await check();
        Available = result.Release;
        return result;
    }

    public async Task<PreparedUpdate?> PrepareAsync(Func<UpdateCheck, bool> approve)
    {
        var result = await CheckAsync();
        if (!approve(result) || result.Release is not { Download: { } verified } release)
            return null;

        var installer = await download(release.Version);
        return new(installer.InstallerPath, verified.Sha256);
    }
}

internal sealed record PreparedUpdate(string Path, string Sha256);
