[CmdletBinding()]
param([Parameter(Mandatory)][string]$ReleasePath)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
if ($env:CI -ne 'true' -or $env:GITHUB_ACTIONS -ne 'true') {
    throw 'Run only on a disposable GitHub Actions Windows runner. This test installs and uninstalls Bridge.'
}

$release = (Resolve-Path -LiteralPath $ReleasePath).Path
$setup = Join-Path $release 'CodexTelegramBridge-Setup-win-x64.exe'
$failureFixture = Join-Path $release 'CodexTelegramBridge-TestRollback.exe'
$install = Join-Path $env:LOCALAPPDATA 'Programs/CodexTelegramBridge'
$current = Join-Path $install 'current'
$data = Join-Path $env:LOCALAPPDATA 'CodexTelegramBridge/user-data'
$tray = Join-Path $current 'BridgeTray.exe'
$runKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run'
$runName = 'CodexTelegramBridgeInstalledTray'
$trialConfig = Join-Path $data '.env'
$testConfig = 'BOT_TOKEN=fixture-not-a-real-token'
$oldOnly = Join-Path $current 'old-version-sentinel.txt'

function Invoke-Setup {
    param([string]$Executable, [string]$Case, [int]$ExpectedExit = 0, [string[]]$Extra = @())
    $log = Join-Path $release "$Case.log"
    $args = @('/VERYSILENT', '/SUPPRESSMSGBOXES', '/NORESTART', '/SP-', "/LOG=`"$log`"") + $Extra
    $process = Start-Process -FilePath $Executable -ArgumentList $args -WindowStyle Hidden -Wait -PassThru
    if ($process.ExitCode -ne $ExpectedExit) {
        if (Test-Path -LiteralPath $log) { Get-Content -LiteralPath $log -Tail 60 }
        throw "$Case exit code $($process.ExitCode), expected $ExpectedExit."
    }
}

function Get-Autostart {
    $key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Software\Microsoft\Windows\CurrentVersion\Run')
    if ($null -eq $key) { return $null }
    try { $key.GetValue($runName) } finally { $key.Dispose() }
}

function Assert-ConfigAndVersion {
    if ((Get-Content -Raw -LiteralPath $trialConfig).Trim() -ne $testConfig) { throw 'User configuration changed.' }
    if ((Get-FileHash -LiteralPath $tray -Algorithm SHA256).Hash -ne $script:initialExeHash) {
        throw 'The installed app differs from the verified release payload.'
    }
}

if ((Test-Path -LiteralPath $install) -or (Test-Path -LiteralPath $data) -or (Get-Autostart)) {
    throw 'The runner is not clean; refusing to overwrite an existing Bridge installation.'
}

Invoke-Setup -Executable $setup -Case install -Extra '/TASKS=autostart','/LANG=russian'
if (!(Select-String -LiteralPath (Join-Path $release 'install.log') -SimpleMatch 'Bridge Setup language: russian' -Quiet)) {
    throw 'The installer did not select Russian as requested.'
}
& (Join-Path $PSScriptRoot 'test-release-stage.ps1') -StagePath $current
$initialExeHash = (Get-FileHash -LiteralPath $tray -Algorithm SHA256).Hash
if ((Get-Autostart) -ne "`"$tray`"") { throw 'Opt-in autostart was not registered.' }
if (Test-Path -LiteralPath $data) { throw 'Setup pre-created user data and prevented first-run migration.' }
$help = Start-Process -FilePath $tray -ArgumentList '--help' -WindowStyle Hidden -Wait -PassThru
if ($help.ExitCode -ne 0) { throw 'The self-contained tray CLI did not launch.' }

New-Item -ItemType Directory -Path $data | Out-Null
$testConfig | Set-Content -LiteralPath $trialConfig -Encoding Ascii
'old runtime' | Set-Content -LiteralPath $oldOnly -Encoding Ascii
Invoke-Setup -Executable $failureFixture -Case forced-rollback -ExpectedExit 20
Assert-ConfigAndVersion
if (!(Test-Path -LiteralPath $oldOnly -PathType Leaf)) { throw 'A failed update did not restore the entire old runtime.' }

# Turn off autostart as a user could after the original install; Setup must preserve the actual setting.
Remove-ItemProperty -LiteralPath $runKey -Name $runName
Invoke-Setup -Executable $setup -Case upgrade -Extra '/LANG=english'
if (!(Select-String -LiteralPath (Join-Path $release 'upgrade.log') -SimpleMatch 'Bridge Setup language: english' -Quiet)) {
    throw 'The installer did not select English as requested.'
}
Assert-ConfigAndVersion
if (Get-Autostart) { throw 'Setup re-enabled autostart after it had been disabled.' }
if ((Test-Path -LiteralPath $oldOnly) -or
    (Test-Path -LiteralPath (Join-Path $install 'incoming')) -or
    (Test-Path -LiteralPath (Join-Path $install 'previous'))) {
    throw 'An update left old version files or staging folders behind.'
}

# Emulate interruption between the two same-volume directory renames.
Move-Item -LiteralPath $current -Destination (Join-Path $install 'previous')
Invoke-Setup -Executable $setup -Case recovery
Assert-ConfigAndVersion

$uninstaller = Get-ChildItem -LiteralPath $install -Filter 'unins*.exe' -File | Select-Object -First 1
if (!$uninstaller) { throw 'The app cannot be removed through Windows Settings.' }
Invoke-Setup -Executable $uninstaller.FullName -Case uninstall
if ((Test-Path -LiteralPath $tray) -or (Get-Autostart)) { throw 'Uninstall left Bridge executables or an autostart entry.' }
if ((Get-Content -Raw -LiteralPath $trialConfig).Trim() -ne $testConfig) {
    throw 'Uninstall removed or changed user data.'
}
Write-Host 'Fresh install, opt-in autostart, rollback, update, recovery, and user-data preservation verified.'
