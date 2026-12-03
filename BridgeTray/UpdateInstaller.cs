using System.Diagnostics;
using System.Text;
using System.Text.Json;

namespace BridgeTray;

internal static class UpdateInstaller
{
    private const string SetupName = "CodexTelegramBridge-Setup-win-x64.exe";

    public static void Queue(PreparedUpdate prepared, string root, string data, string failureTitle, string failureMessage)
    {
        using var tray = Process.GetCurrentProcess();
        var setupPath = Path.GetFullPath(prepared.Path);
        var downloads = Path.Combine(Path.GetFullPath(data), "updates");
        var relative = Path.GetRelativePath(downloads, setupPath).Split(Path.DirectorySeparatorChar);
        if (relative.Length != 2 || !relative[0].StartsWith("bridge-", StringComparison.Ordinal)
            || relative[1] != SetupName || !File.Exists(setupPath)
            || prepared.Sha256 is not { Length: 64 } digest || !digest.All(Uri.IsHexDigit))
            throw new InvalidOperationException("The downloaded installer could not be verified.");

        var args = Convert.ToBase64String(JsonSerializer.SerializeToUtf8Bytes(new
        {
            Setup = setupPath, Sha256 = digest,
            Tray = Path.Combine(Path.GetFullPath(root), "BridgeTray.exe"),
            Log = Path.Combine(Path.GetFullPath(data), "logs", "update-install.log"),
            Parent = tray.Id, Start = tray.StartTime.ToUniversalTime().Ticks.ToString(),
            Title = failureTitle, Message = failureMessage
        }));
        var script = "$data = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('" + args + "')) | ConvertFrom-Json\n" + ApplyScript;
        var start = new ProcessStartInfo
        {
            FileName = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.System),
                "WindowsPowerShell", "v1.0", "powershell.exe"),
            WorkingDirectory = Environment.GetFolderPath(Environment.SpecialFolder.Windows),
            CreateNoWindow = true,
            UseShellExecute = false
        };
        foreach (var arg in new[] { "-NoProfile", "-NonInteractive", "-EncodedCommand",
            Convert.ToBase64String(Encoding.Unicode.GetBytes(script)) })
            start.ArgumentList.Add(arg);
        // A PowerShell 7 parent can give Windows PowerShell an incompatible module path.
        start.Environment.Remove("PSModulePath");

        using var helper = Process.Start(start) ?? throw new InvalidOperationException("Could not start the update helper.");
    }

    private const string ApplyScript = """
        $ErrorActionPreference = 'Stop'
        $exited = $false
        $failure = $null
        $helperLog = [IO.Path]::Combine([IO.Path]::GetDirectoryName($data.Log), 'update-helper.log')
        function Trace([string]$message) {
            try { [IO.File]::AppendAllText($helperLog, $message + [Environment]::NewLine) } catch { }
        }
        try {
            [void][IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($data.Log))
            try { [IO.File]::WriteAllText($helperLog, '') } catch { }
            Trace 'Waiting for tray shutdown.'
            $parent = Get-Process -Id $data.Parent -ErrorAction SilentlyContinue
            if ($parent) {
                $same = $false
                try { $same = $parent.StartTime.ToUniversalTime().Ticks -eq [long]$data.Start }
                catch { if (!$parent.HasExited) { throw } }
                if ($same -and !$parent.WaitForExit(30000)) { throw 'Timed out waiting for the tray to exit.' }
            }
            $exited = $true
            # Hold a read handle through launch so the file cannot be replaced after hashing.
            $stream = [IO.File]::Open($data.Setup, 'Open', 'Read', 'Read')
            try {
                $sha = [Security.Cryptography.SHA256]::Create()
                try { $digest = [BitConverter]::ToString($sha.ComputeHash($stream)).Replace('-', '') }
                finally { $sha.Dispose() }
                if ($digest -ne $data.Sha256) {
                    throw 'Setup digest changed.'
                }
                Trace 'The installer digest matches. Starting Setup.'
                $logArgument = '/LOG="' + $data.Log + '"'
                $setup = Start-Process -FilePath $data.Setup -ArgumentList '/VERYSILENT','/SUPPRESSMSGBOXES','/NORESTART','/SP-',$logArgument -PassThru
            } finally { $stream.Dispose() }
            $setup.WaitForExit()
            if ($setup.ExitCode -ne 0) { throw "Setup exit code: $($setup.ExitCode)." }
            Trace 'Setup completed.'
        } catch {
            $failure = $_.Exception.Message
            Trace $failure
        } finally {
            if ($exited -and (Test-Path -LiteralPath $data.Tray -PathType Leaf)) {
                try {
                    Start-Process -FilePath $data.Tray -WorkingDirectory (Split-Path -LiteralPath $data.Tray) -WindowStyle Hidden
                    Trace 'Tray restart requested.'
                } catch {
                    $failure = $_.Exception.Message
                    Trace $failure
                }
            }
        }
        if ($failure -and [Environment]::UserInteractive -and $env:GITHUB_ACTIONS -ne 'true') {
            Add-Type -AssemblyName System.Windows.Forms
            [void][Windows.Forms.MessageBox]::Show($data.Message, $data.Title)
        }
        """;
}
