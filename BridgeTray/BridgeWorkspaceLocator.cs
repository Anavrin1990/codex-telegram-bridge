using System.Text.Json;

namespace BridgeTray;

internal static class BridgeWorkspaceLocator
{
    public static string FindBridgeRoot(string baseDirectory)
    {
        var current = new DirectoryInfo(Path.GetFullPath(baseDirectory));

        while (current is not null)
        {
            var packageJsonPath = Path.Combine(current.FullName, "package.json");
            if (File.Exists(packageJsonPath))
            {
                using var package = JsonDocument.Parse(File.ReadAllText(packageJsonPath));
                if (package.RootElement.ValueKind == JsonValueKind.Object &&
                    package.RootElement.TryGetProperty("name", out var name) &&
                    name.ValueKind == JsonValueKind.String &&
                    name.GetString() == "codex-telegram-bridge")
                {
                    return current.FullName;
                }
            }

            current = current.Parent;
        }

        throw new DirectoryNotFoundException("Could not locate the codex-telegram-bridge workspace root.");
    }
}
