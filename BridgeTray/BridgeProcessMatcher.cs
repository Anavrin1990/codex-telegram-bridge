using System.Runtime.InteropServices;

namespace BridgeTray;

internal static class BridgeProcessMatcher
{
    public const string Marker = "--codex-telegram-bridge";

    public static bool Matches(string? processName, string? commandLine, string entryPoint)
    {
        if (!string.Equals(processName, "node", StringComparison.OrdinalIgnoreCase) &&
            !string.Equals(processName, "node.exe", StringComparison.OrdinalIgnoreCase))
        {
            return false;
        }

        if (string.IsNullOrWhiteSpace(commandLine))
        {
            return false;
        }

        var arguments = CommandLineToArgvW(commandLine, out var count);
        if (arguments == IntPtr.Zero)
        {
            return false;
        }

        try
        {
            if (count < 2)
            {
                return false;
            }

            var script = Marshal.PtrToStringUni(Marshal.ReadIntPtr(arguments, IntPtr.Size));
            // The shared marker is diagnostic only: it is identical in every Bridge copy.
            // Relative arguments cannot identify an installation without the process's cwd.
            return script is not null &&
                Path.IsPathFullyQualified(script) &&
                string.Equals(Path.GetFullPath(script), Path.GetFullPath(entryPoint), StringComparison.OrdinalIgnoreCase);
        }
        catch (Exception error) when (error is ArgumentException or IOException or NotSupportedException)
        {
            return false;
        }
        finally
        {
            _ = LocalFree(arguments);
        }
    }

    [DllImport("shell32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    private static extern IntPtr CommandLineToArgvW(string commandLine, out int count);

    [DllImport("kernel32.dll", ExactSpelling = true)]
    private static extern IntPtr LocalFree(IntPtr memory);
}
