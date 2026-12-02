using System.Runtime.InteropServices;
using System.Text;

namespace BridgeTray;

internal static class NativeConsole
{
    private const int AttachParentProcess = -1;

    public static void AttachToParentConsoleIfNeeded()
    {
        if (!AttachConsole(AttachParentProcess))
        {
            return;
        }

        var standardOutput = Console.OpenStandardOutput();
        var standardError = Console.OpenStandardError();
        Console.SetOut(CreateWriter(standardOutput));
        Console.SetError(CreateWriter(standardError));
    }

    internal static StreamWriter CreateWriter(Stream output) => new(output, new UTF8Encoding(false)) { AutoFlush = true };

    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool AttachConsole(int processId);
}
