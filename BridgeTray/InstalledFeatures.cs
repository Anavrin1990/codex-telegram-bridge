using System.Diagnostics;
using System.Text;
using System.Text.Json;

namespace BridgeTray;

internal sealed class InstalledFeatures(string root, string dataDirectory)
{
    private static readonly JsonSerializerOptions CaseInsensitive = new() { PropertyNameCaseInsensitive = true };

    public Task<UpdateCheck> CheckAsync() => RunJsonAsync<UpdateCheck>("dist/release-updater.js", "check");
    public async Task CleanupUpdatesAsync() => _ = await RunJsonAsync<JsonElement>("dist/release-updater.js", "cleanup");
    public Task<InstallerDownload> DownloadAsync(string version) => RunJsonAsync<InstallerDownload>("dist/release-updater.js", "download", version);

    public async Task ConfigureTelegramAsync(string localTokenFile, string telegramUserId)
        => _ = await RunJsonAsync<JsonElement>("scripts/setup-bridge.mjs", "--token-file", localTokenFile, "--user-id", telegramUserId, "--verify");

    public string SkillFile => Path.Combine(root, "skills", "telegram-bridge", "SKILL.md");
    public Task<SkillSetupResult> SkillAsync(string command, string? folder)
        => RunJsonAsync<SkillSetupResult>("scripts/install-agent-skill.mjs",
            folder is null ? [command, "--client", "codex"] : [command, "--client", "codex", "--skills-dir", folder]);

    public Task<VoicePackResult> VoiceAsync(string command, string device, string modelPath, string pythonPath, string cudaDir, bool download = false)
    {
        var args = new List<string> { command, "--device", device };
        foreach (var item in new[] { ("--model-path", modelPath), ("--python-path", pythonPath), ("--cuda-dll-dir", cudaDir) })
        {
            var value = item.Item2.Trim();
            if (value.Length == 0) continue;
            if (!Path.IsPathFullyQualified(value)) throw new InvalidOperationException("Choose an absolute local path.");
            args.Add(item.Item1);
            args.Add(value);
        }
        if (download)
        {
            args.Add("--download-runtime");
            args.Add("--download-model");
            if (device == "nvidia") args.Add("--download-cuda");
        }
        return RunJsonAsync<VoicePackResult>("scripts/voice-pack.mjs", [.. args]);
    }

    public VoiceSettings? ReadVoice()
    {
        try { return JsonSerializer.Deserialize<VoiceSettings>(File.ReadAllText(Path.Combine(dataDirectory, "voice-settings.json")), CaseInsensitive); }
        catch (IOException) { return null; }
        catch (JsonException) { return null; }
    }

    public void SaveVoice(VoiceSettings settings)
    {
        Directory.CreateDirectory(dataDirectory);
        var destination = Path.Combine(dataDirectory, "voice-settings.json");
        var temporary = destination + "." + Guid.NewGuid().ToString("N") + ".tmp";
        try
        {
            File.WriteAllText(temporary, JsonSerializer.Serialize(settings, new JsonSerializerOptions(JsonSerializerDefaults.Web)));
            File.Move(temporary, destination, true);
        }
        finally { File.Delete(temporary); }
    }

    private async Task<T> RunJsonAsync<T>(string script, params string[] arguments)
    {
        var start = new ProcessStartInfo
        {
            FileName = Path.Combine(root, "runtime", "node.exe"),
            // Read-only commands (check, preview) must not pre-create user-data before a legacy migration.
            WorkingDirectory = Directory.Exists(dataDirectory) ? dataDirectory : root,
            CreateNoWindow = true,
            UseShellExecute = false,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            StandardOutputEncoding = Encoding.UTF8,
            StandardErrorEncoding = Encoding.UTF8
        };
        start.ArgumentList.Add(Path.Combine(root, script));
        foreach (var argument in arguments) start.ArgumentList.Add(argument);
        using var process = Process.Start(start) ?? throw new InvalidOperationException("Bundled Node.js did not start.");
        var stdout = process.StandardOutput.ReadToEndAsync();
        var stderr = process.StandardError.ReadToEndAsync();
        await process.WaitForExitAsync();
        var output = (await stdout).Trim();
        var error = (await stderr).Trim();
        if (output.Length > 0 && (process.ExitCode == 0 || typeof(T) == typeof(VoicePackResult) || typeof(T) == typeof(SkillSetupResult)))
        {
            return JsonSerializer.Deserialize<T>(output, CaseInsensitive)
                ?? throw new InvalidOperationException("The operation returned no result.");
        }
        var detail = error.Split('\n', 2)[0].Trim();
        throw new InvalidOperationException(detail.Length is > 0 and <= 200 ? detail : "The operation failed. See the installation guide.");
    }
}

internal sealed record UpdateCheck(string Version, AvailableUpdate? Release);
internal sealed record AvailableUpdate(string Version, string Page, VerifiedUpdateDownload? Download);
internal sealed record VerifiedUpdateDownload(long Size, string Sha256);
internal sealed record InstallerDownload(string InstallerPath);
internal sealed record VoicePackResult(bool Ok, string? Device, string? ModelPath, string? PythonPath, string? CudaDllDir, string? Error);
internal sealed record VoiceSettings(bool Enabled, string Device, string? ModelPath, string? PythonPath, string? CudaDllDir);
internal sealed record SkillSetupResult(bool Ok, string? Path, string Status, string? Error);
