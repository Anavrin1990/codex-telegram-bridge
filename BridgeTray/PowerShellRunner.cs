using System.Text.Json;

namespace BridgeTray;

internal static class PowerShellRunner
{
    public static async Task RunAsync(string script)
    {
        var result = await ProcessRunner.RunResultAsync("powershell.exe", BuildArguments(script), Environment.CurrentDirectory);
        if (result.ExitCode == 0)
        {
            return;
        }

        throw new InvalidOperationException(result.Output.Trim());
    }

    public static async Task<T?> RunJsonAsync<T>(string script)
    {
        var output = await RunRawAsync(script);
        var trimmed = output.Trim();

        if (string.IsNullOrWhiteSpace(trimmed) || string.Equals(trimmed, "null", StringComparison.OrdinalIgnoreCase))
        {
            return default;
        }

        return JsonSerializer.Deserialize<T>(trimmed, new JsonSerializerOptions
        {
            PropertyNameCaseInsensitive = true
        });
    }

    public static Task<string> RunRawAsync(string script)
    {
        return ProcessRunner.RunCaptureAsync("powershell.exe", BuildArguments(script), Environment.CurrentDirectory);
    }

    private static IReadOnlyList<string> BuildArguments(string script)
    {
        return new[]
        {
            "-NoProfile",
            "-NonInteractive",
            "-ExecutionPolicy",
            "Bypass",
            "-Command",
            script
        };
    }
}
