using System.Diagnostics;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;

namespace BridgeTray;

internal static class UpdateInstaller
{
    private const string SetupName = "CodexTelegramBridge-Setup-win-x64.exe";

    public static void Queue(PreparedUpdate prepared, string root, string data, UiLanguage language)
    {
        using var tray = Process.GetCurrentProcess();
        var setupPath = Path.GetFullPath(prepared.Path);
        var downloads = Path.Combine(Path.GetFullPath(data), "updates");
        var relative = Path.GetRelativePath(downloads, setupPath).Split(Path.DirectorySeparatorChar);
        if (!Regex.IsMatch(prepared.Version, @"\A[0-9]{1,8}\.[0-9]{1,8}\.[0-9]{1,8}\z")
            || relative.Length != 2 || !Regex.IsMatch(relative[0], @"\Abridge-" + Regex.Escape(prepared.Version) + "-[A-Za-z0-9]{6}\\z")
            || relative[1] != SetupName || !File.Exists(setupPath)
            || prepared.Sha256 is not { Length: 64 } digest || !digest.All(Uri.IsHexDigit))
            throw new InvalidOperationException("The downloaded installer could not be verified.");
        if (new[] { downloads, Path.GetDirectoryName(setupPath)!, setupPath }
            .Any(entry => File.GetAttributes(entry).HasFlag(FileAttributes.ReparsePoint)))
            throw new InvalidOperationException("The installer location cannot contain links.");

        var args = Convert.ToBase64String(JsonSerializer.SerializeToUtf8Bytes(new
        {
            Setup = setupPath, Sha256 = digest,
            Version = prepared.Version,
            Tray = Path.Combine(Path.GetFullPath(root), "BridgeTray.exe"),
            Log = Path.Combine(Path.GetFullPath(data), "logs", "update-install.log"),
            Parent = tray.Id, Start = tray.StartTime.ToUniversalTime().Ticks.ToString(),
            Language = language.Text("english", "russian"),
            Title = language.Text("Codex Telegram Bridge update", "Обновление Codex Telegram Bridge"),
            Failure = language.Text("The update could not be installed. See update-helper.log in the bridge logs.",
                "Не удалось установить обновление. Подробности в update-helper.log, в журнале бриджа."),
            Success = language.Text($"Version {prepared.Version} installed. The tray is restarting; Codex stays open.",
                $"Установлена версия {prepared.Version}. Трей перезапускается, Codex остаётся открыт."),
            Cleaned = language.Text("The downloaded installer was deleted.", "Скачанный установщик удалён."),
            CleanupPending = language.Text("The tray will retry removing the downloaded installer.", "Трей попробует удалить скачанный установщик при запуске.")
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
        $removeDownload = $false
        $downloadRemoved = $false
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
                Trace 'The installer digest matches. Starting visible Setup.'
                $logArgument = '/LOG="' + $data.Log + '"'
                $languageArgument = '/LANG=' + $data.Language
                $setup = Start-Process -FilePath $data.Setup -ArgumentList '/SILENT','/SUPPRESSMSGBOXES','/NORESTART','/SP-',$languageArgument,$logArgument -WindowStyle Normal -PassThru
                $setup.WaitForExit()
                $removeDownload = $true
                if ($setup.ExitCode -ne 0) { throw "Setup exit code: $($setup.ExitCode)." }
            } finally { $stream.Dispose() }
            $package = [IO.Path]::Combine([IO.Path]::GetDirectoryName($data.Tray), 'package.json')
            $installed = [IO.File]::ReadAllText($package) | ConvertFrom-Json
            if ($installed.version -ne $data.Version) { throw 'Setup did not install the expected version.' }
            Trace 'Setup completed.'
        } catch {
            $failure = $_.Exception.Message
            Trace $failure
        } finally {
            if ($removeDownload) {
                try {
                    [IO.File]::Delete($data.Setup)
                    $downloadFolder = [IO.Path]::GetDirectoryName($data.Setup)
                    if ([IO.Directory]::GetFileSystemEntries($downloadFolder).Length -eq 0) {
                        [IO.Directory]::Delete($downloadFolder)
                    }
                    $downloadRemoved = $true
                    Trace 'Verified installer removed.'
                } catch { Trace 'Downloaded installer cleanup will be retried by the tray.' }
            }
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
        if ([Environment]::UserInteractive -and $env:GITHUB_ACTIONS -ne 'true') {
            Add-Type -AssemblyName System.Windows.Forms
            if ($failure) {
                [void][Windows.Forms.MessageBox]::Show($data.Failure, $data.Title, 'OK', 'Warning')
            } else {
                $cleanup = if ($downloadRemoved) { $data.Cleaned } else { $data.CleanupPending }
                [void][Windows.Forms.MessageBox]::Show($data.Success + "`n`n" + $cleanup, $data.Title, 'OK', 'Information')
            }
        }
        """;
}
