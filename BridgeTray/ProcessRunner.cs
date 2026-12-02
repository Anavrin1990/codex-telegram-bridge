using System.Diagnostics;
using System.Text;

namespace BridgeTray;

internal static class ProcessRunner
{
    public static async Task<string> RunCaptureAsync(string fileName, string arguments, string workingDirectory)
    {
        var result = await RunResultAsync(fileName, arguments, workingDirectory);
        if (result.ExitCode == 0)
        {
            return result.Output;
        }

        throw new InvalidOperationException(result.Output.Trim());
    }

    public static async Task<string> RunCaptureAsync(string fileName, IReadOnlyList<string> arguments, string workingDirectory)
    {
        var result = await RunResultAsync(fileName, arguments, workingDirectory);
        if (result.ExitCode == 0)
        {
            return result.Output;
        }

        throw new InvalidOperationException(result.Output.Trim());
    }

    public static async Task<ProcessRunResult> RunResultAsync(string fileName, string arguments, string workingDirectory)
    {
        var startInfo = new ProcessStartInfo
        {
            Arguments = arguments,
            CreateNoWindow = true,
            FileName = fileName,
            RedirectStandardError = true,
            RedirectStandardOutput = true,
            UseShellExecute = false,
            WorkingDirectory = workingDirectory
        };

        using var process = new Process { StartInfo = startInfo };
        if (!process.Start())
        {
            throw new InvalidOperationException($"Failed to start process: {fileName}");
        }

        var stdOutTask = process.StandardOutput.ReadToEndAsync();
        var stdErrTask = process.StandardError.ReadToEndAsync();

        await process.WaitForExitAsync();
        var stdOut = await stdOutTask;
        var stdErr = await stdErrTask;

        return new ProcessRunResult(process.ExitCode, JoinOutput(stdOut, stdErr));
    }

    public static async Task<ProcessRunResult> RunResultAsync(string fileName, IReadOnlyList<string> arguments, string workingDirectory)
    {
        var startInfo = new ProcessStartInfo
        {
            CreateNoWindow = true,
            FileName = fileName,
            RedirectStandardError = true,
            RedirectStandardOutput = true,
            UseShellExecute = false,
            WorkingDirectory = workingDirectory
        };

        foreach (var argument in arguments)
        {
            startInfo.ArgumentList.Add(argument);
        }

        using var process = new Process { StartInfo = startInfo };
        if (!process.Start())
        {
            throw new InvalidOperationException($"Failed to start process: {fileName}");
        }

        var stdOutTask = process.StandardOutput.ReadToEndAsync();
        var stdErrTask = process.StandardError.ReadToEndAsync();

        await process.WaitForExitAsync();
        var stdOut = await stdOutTask;
        var stdErr = await stdErrTask;

        return new ProcessRunResult(process.ExitCode, JoinOutput(stdOut, stdErr));
    }

    private static string JoinOutput(string stdOut, string stdErr)
    {
        var builder = new StringBuilder();
        if (!string.IsNullOrWhiteSpace(stdOut))
        {
            builder.AppendLine(stdOut.TrimEnd());
        }

        if (!string.IsNullOrWhiteSpace(stdErr))
        {
            builder.AppendLine(stdErr.TrimEnd());
        }

        return builder.ToString().Trim();
    }
}

internal sealed record ProcessRunResult(int ExitCode, string Output);
