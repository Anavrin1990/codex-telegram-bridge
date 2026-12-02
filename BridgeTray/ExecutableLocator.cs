namespace BridgeTray;

internal static class ExecutableLocator
{
    public static string GetPreferredExecutablePath()
    {
        foreach (var directory in CandidateDirectories())
        {
            var bundledExe = Path.Combine(directory, "BridgeTray.exe");
            if (File.Exists(bundledExe))
            {
                return bundledExe;
            }
        }

        return Application.ExecutablePath;
    }

    private static IEnumerable<string> CandidateDirectories()
    {
        yield return AppContext.BaseDirectory;

        var assemblyDirectory = Path.GetDirectoryName(typeof(ExecutableLocator).Assembly.Location);
        if (!string.IsNullOrWhiteSpace(assemblyDirectory))
        {
            yield return assemblyDirectory;
        }

        yield return Environment.CurrentDirectory;
    }
}
