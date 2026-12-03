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

# Exercise the tray's handoff helper: it must wait for its caller, verify the downloaded
# file, let Setup replace the payload, and restart the tray using the installed path.
$packagePath = Join-Path $current 'package.json'
$fixturePackage = Get-Content -Raw -LiteralPath $packagePath | ConvertFrom-Json
$fixtureVersion = $fixturePackage.version
$fixtureDir = Join-Path $data "updates/bridge-$fixtureVersion-ci0001"
$verifiedSetup = Join-Path $fixtureDir 'CodexTelegramBridge-Setup-win-x64.exe'
$helperLog = Join-Path $data 'logs/update-install.log'
$trace = Join-Path $data 'logs/update-helper.log'
New-Item -ItemType Directory -Path $fixtureDir -Force | Out-Null
Copy-Item -LiteralPath $setup -Destination $verifiedSetup
$verifiedHash = (Get-FileHash -LiteralPath $setup -Algorithm SHA256).Hash
'helper must replace this runtime' | Set-Content -LiteralPath $oldOnly -Encoding Ascii
$fixturePackage.version = '0.0.0'
$fixturePackage | ConvertTo-Json -Depth 20 | Set-Content -LiteralPath $packagePath -Encoding utf8
# Move the synthetic, non-working token out temporarily so the restarted tray never polls Telegram.
$offlineConfig = Join-Path $data 'test-config-handoff.txt'
Move-Item -LiteralPath $trialConfig -Destination $offlineConfig
$helperTray = $null
try {
    dotnet run --project (Join-Path $PSScriptRoot '../BridgeTray.Tests') -- --update-helper-fixture $verifiedSetup $verifiedHash $current $data $fixtureVersion
    if ($LASTEXITCODE -ne 0) { throw 'Could not queue the tray update fixture.' }
    for ($i=0; $i -lt 80; $i++) {
        $helperTray = Get-CimInstance Win32_Process -Filter "Name='BridgeTray.exe'" |
            Where-Object ExecutablePath -eq $tray | Select-Object -First 1
        if ($helperTray -and (Test-Path -LiteralPath $helperLog) -and !(Test-Path -LiteralPath $oldOnly)) { break }
        Start-Sleep -Seconds 1
    }
    if (!$helperTray -or !(Test-Path -LiteralPath $helperLog) -or (Test-Path -LiteralPath $oldOnly)) {
        if (Test-Path -LiteralPath $helperLog) { Get-Content -LiteralPath $helperLog -Tail 40 }
        if (Test-Path -LiteralPath $trace) { Get-Content -LiteralPath $trace -Tail 20 }
        throw 'The update helper did not replace and restart the installed tray.'
    }
    if ((Test-Path -LiteralPath $fixtureDir) -or
        !(Select-String -LiteralPath $trace -SimpleMatch 'Verified installer removed.' -Quiet)) {
        throw 'The helper did not directly remove its verified installer before restarting the tray.'
    }
    $setupText = Get-Content -Raw -LiteralPath $helperLog
    if ($setupText -notmatch '(?i)\bSILENT\b' -or $setupText -match '(?i)\bVERYSILENT\b' -or
        $setupText -notmatch 'Bridge Setup phase: activation' -or $setupText -notmatch 'Bridge Setup phase: cleanup') {
        throw 'The helper did not use visible Setup progress with activation and cleanup stages.'
    }
    if ((Get-Content -Raw -LiteralPath $packagePath | ConvertFrom-Json).version -ne $fixtureVersion) {
        throw 'The helper did not replace the previous runtime version.'
    }
} finally {
    if ($helperTray) {
        Stop-Process -Id $helperTray.ProcessId -ErrorAction SilentlyContinue
        Wait-Process -Id $helperTray.ProcessId -Timeout 10 -ErrorAction SilentlyContinue
    }
    Move-Item -LiteralPath $offlineConfig -Destination $trialConfig
}
Assert-ConfigAndVersion

# A just-restarted tray can still have its short startup update check or cleanup
# running in bundled Node. The uninstaller deliberately blocks all running
# payload processes. Wait for those read-only jobs to finish before testing it.
$bundledNode = Join-Path $current 'runtime/node.exe'
for ($i=0; $i -lt 35; $i++) {
    $runningNode = Get-CimInstance Win32_Process -Filter "Name='node.exe'" |
        Where-Object ExecutablePath -eq $bundledNode | Select-Object -First 1
    if (!$runningNode) { break }
    Start-Sleep -Seconds 1
}
if ($runningNode) { throw 'The bundled startup check did not finish before uninstall.' }

$uninstaller = Get-ChildItem -LiteralPath $install -Filter 'unins*.exe' -File | Select-Object -First 1
if (!$uninstaller) { throw 'The app cannot be removed through Windows Settings.' }
Invoke-Setup -Executable $uninstaller.FullName -Case uninstall
if ((Test-Path -LiteralPath $tray) -or (Get-Autostart)) { throw 'Uninstall left Bridge executables or an autostart entry.' }
if ((Get-Content -Raw -LiteralPath $trialConfig).Trim() -ne $testConfig) {
    throw 'Uninstall removed or changed user data.'
}
Write-Host 'Fresh install, opt-in autostart, rollback, update, recovery, and user-data preservation verified.'
