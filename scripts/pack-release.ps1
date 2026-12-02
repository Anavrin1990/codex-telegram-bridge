[CmdletBinding()]
param(
    [switch]$StageOnly,
    [switch]$BuildFailureFixture,
    [switch]$VersionedOutput
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$root = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$release = Join-Path $root 'release'
$cache = Join-Path $release 'tool-cache'
$work = Join-Path $release ("build-" + [Guid]::NewGuid().ToString('N'))
$stage = Join-Path $work 'payload'
$output = Join-Path $work 'out'
$asset = 'CodexTelegramBridge-Setup-win-x64.exe'
$nodeVersion = '24.23.0'
$nodeZipName = "node-v$nodeVersion-win-x64.zip"
$nodeZipSha256 = '7F8CB5585B380E593928948C25F94DEDEA987F5F5A8D51FBBF3B2A1511CC8772'
$innoVersion = '6.7.3'
$innoExeSha256 = '9C73C3BAE7ED48D44112A0F48E66742C00090BDB5BEF71D9D3C056C66E97B732'

function Invoke-Checked {
    param([string]$Exe, [string[]]$Arguments)
    & $Exe @Arguments
    if ($LASTEXITCODE -ne 0) { throw "$Exe failed (exit $LASTEXITCODE)." }
}

function Get-VerifiedDownload {
    param([string]$Url, [string]$Name, [string]$ExpectedSha256)
    $destination = Join-Path $cache $Name
    if (!(Test-Path -LiteralPath $destination -PathType Leaf)) {
        $partial = "$destination.$([Guid]::NewGuid().ToString('N')).part"
        try {
            Invoke-WebRequest -UseBasicParsing -Uri $Url -OutFile $partial
            if ((Get-FileHash -LiteralPath $partial -Algorithm SHA256).Hash -ne $ExpectedSha256) {
                throw "Unexpected SHA-256 for $Name."
            }
            Move-Item -LiteralPath $partial -Destination $destination
        }
        finally {
            if (Test-Path -LiteralPath $partial) { Remove-Item -LiteralPath $partial -Force }
        }
    }
    if ((Get-FileHash -LiteralPath $destination -Algorithm SHA256).Hash -ne $ExpectedSha256) {
        throw "Cached $Name does not match the pinned SHA-256. Delete that file and rebuild."
    }
    return $destination
}

function Copy-PayloadFile {
    param([string]$RelativePath)
    $destination = Join-Path $stage $RelativePath
    New-Item -ItemType Directory -Path (Split-Path -Parent $destination) -Force | Out-Null
    Copy-Item -LiteralPath (Join-Path $root $RelativePath) -Destination $destination
}

function Copy-DotNetLicenses {
    $runtimeConfig = Get-Content -Raw -LiteralPath (Join-Path $stage 'BridgeTray.runtimeconfig.json') | ConvertFrom-Json
    $packages = Get-Content -Raw -LiteralPath (Join-Path $root 'BridgeTray/obj/project.assets.json') | ConvertFrom-Json
    $packageFolders = $packages.packageFolders.PSObject.Properties.Name
    $licenseDir = Join-Path $stage 'licenses'
    New-Item -ItemType Directory -Path $licenseDir -Force | Out-Null
    foreach ($framework in $runtimeConfig.runtimeOptions.includedFrameworks) {
        $package = ($framework.name + '.Runtime.win-x64').ToLowerInvariant()
        $packageDir = $packageFolders | ForEach-Object { Join-Path $_ "$package/$($framework.version)" } |
            Where-Object { Test-Path -LiteralPath $_ -PathType Container } | Select-Object -First 1
        if (!$packageDir) { throw "Cannot find the restored .NET license for $package $($framework.version)." }
        if ($framework.name -eq 'Microsoft.NETCore.App') {
            Copy-Item -LiteralPath (Join-Path $packageDir 'LICENSE.TXT') -Destination (Join-Path $licenseDir 'dotnet-runtime-LICENSE.txt')
            Copy-Item -LiteralPath (Join-Path $packageDir 'THIRD-PARTY-NOTICES.TXT') -Destination (Join-Path $licenseDir 'dotnet-runtime-NOTICES.txt')
        }
        elseif ($framework.name -eq 'Microsoft.WindowsDesktop.App') {
            Copy-Item -LiteralPath (Join-Path $packageDir 'LICENSE') -Destination (Join-Path $licenseDir 'dotnet-windowsdesktop-LICENSE.txt')
        }
    }
}

if ([Environment]::OSVersion.Platform -ne [PlatformID]::Win32NT) { throw 'Build on Windows x64.' }
$version = (Get-Content -Raw -LiteralPath (Join-Path $root 'package.json') | ConvertFrom-Json).version
if ($version -notmatch '^\d+\.\d+\.\d+$') { throw 'Setup releases require a numeric major.minor.patch version.' }
# npm lockfiles use an empty string as the project root key, which Windows PowerShell cannot parse.
& node.exe -e 'const lock = require(process.argv[1]); const expected = process.argv[2]; if (lock.version !== expected || lock.packages?.[String()]?.version !== expected) process.exit(1)' (Join-Path $root 'package-lock.json') $version
if ($LASTEXITCODE -ne 0) { throw 'The package.json and package-lock.json release versions differ.' }
$artifactDirectory = if ($VersionedOutput) { Join-Path $release "v$version" } else { $release }
New-Item -ItemType Directory -Path $stage, $output, $cache -Force | Out-Null

Push-Location $root
$previousCertificateSetting = $env:DOTNET_GENERATE_ASPNET_CERTIFICATE
$env:DOTNET_GENERATE_ASPNET_CERTIFICATE = 'false'
try {
    $tsc = Join-Path $root 'node_modules/typescript/bin/tsc'
    if (!(Test-Path -LiteralPath $tsc -PathType Leaf)) { throw 'Run npm ci in the source directory first.' }
    $compiledDist = Join-Path $work 'compiled-dist'
    Invoke-Checked 'node.exe' @($tsc, '-p', 'tsconfig.json', '--outDir', $compiledDist)
    Invoke-Checked 'dotnet.exe' @('publish', 'BridgeTray/BridgeTray.csproj', '-c', 'Release',
        '-r', 'win-x64', '--self-contained', 'true', '-o', $stage, '-p:DebugType=None',
        '-p:DebugSymbols=false', "-p:Version=$version")
    Copy-DotNetLicenses

    foreach ($file in @('package.json', 'package-lock.json', 'LICENSE', 'README.md', '.env.example',
            'README.ru.md', 'INSTALL.md', 'INSTALL.ru.md', 'SECURITY.md', 'SECURITY.ru.md',
            'docs/voice-pack.md', 'docs/voice-pack.en.md', 'docs/agent-skill.en.md', 'installer/BUILD.md',
            'scripts/setup-bridge.mjs', 'scripts/migrate-state.mjs', 'scripts/transcribe-faster-whisper.py',
            'scripts/voice-pack.mjs', 'scripts/voice-pack-lock.json', 'scripts/voice-pack-helper.py')) {
        Copy-PayloadFile $file
    }
    # Optional voice tooling is small; neither its Python environment nor model weights are bundled.
    foreach ($file in @('THIRD_PARTY_NOTICES.md', 'PROVENANCE.md', 'docs/agent-skill.md')) {
        if (Test-Path -LiteralPath (Join-Path $root $file) -PathType Leaf) { Copy-PayloadFile $file }
    }
    $skillFiles = @('skills/telegram-bridge/SKILL.md', 'scripts/install-agent-skill.mjs')
    $presentSkillFiles = @($skillFiles | Where-Object {
        Test-Path -LiteralPath (Join-Path $root $_) -PathType Leaf
    })
    if ($presentSkillFiles.Count -gt 0 -and $presentSkillFiles.Count -ne $skillFiles.Count) {
        throw 'The optional agent skill payload is incomplete.'
    }
    foreach ($file in $presentSkillFiles) { Copy-PayloadFile $file }
    Copy-Item -LiteralPath $compiledDist -Destination (Join-Path $stage 'dist') -Recurse
    '{"schema":1}' | Set-Content -LiteralPath (Join-Path $stage 'installed-runtime.json') -Encoding Ascii

    Push-Location $stage
    try { Invoke-Checked 'npm.cmd' @('ci', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund') }
    finally { Pop-Location }

    $nodeZip = Get-VerifiedDownload "https://nodejs.org/dist/v$nodeVersion/$nodeZipName" $nodeZipName $nodeZipSha256
    $nodeUnpacked = Join-Path $work 'node-unpacked'
    Expand-Archive -LiteralPath $nodeZip -DestinationPath $nodeUnpacked
    $nodeSource = Join-Path $nodeUnpacked "node-v$nodeVersion-win-x64"
    $nodeTarget = Join-Path $stage 'runtime'
    New-Item -ItemType Directory -Path $nodeTarget -Force | Out-Null
    Copy-Item -LiteralPath (Join-Path $nodeSource 'node.exe') -Destination $nodeTarget
    Copy-Item -LiteralPath (Join-Path $nodeSource 'LICENSE') -Destination (Join-Path $nodeTarget 'LICENSE.txt')

    & (Join-Path $PSScriptRoot 'test-release-stage.ps1') -StagePath $stage
    Write-Host "Verified staging path: $stage"
    if ($StageOnly) { return }

    $innoExe = "innosetup-$innoVersion.exe"
    $innoInstaller = Get-VerifiedDownload "https://github.com/jrsoftware/issrc/releases/download/is-6_7_3/$innoExe" $innoExe $innoExeSha256
    # Use the verified tool in portable mode; no global compiler installation or associations.
    $innoPath = Join-Path $work 'inno'
    $compilerSetup = Start-Process -FilePath $innoInstaller -ArgumentList @('/PORTABLE=1', '/CURRENTUSER',
        '/VERYSILENT', '/SUPPRESSMSGBOXES', '/NORESTART', '/NOICONS', '/SP-', '/TASKS=', "/DIR=`"$innoPath`"") -WindowStyle Hidden -Wait -PassThru
    if ($compilerSetup.ExitCode -ne 0) { throw "Preparing the portable Inno Setup compiler failed (exit $($compilerSetup.ExitCode))." }
    $compiler = Join-Path $innoPath 'ISCC.exe'
    if (!(Test-Path -LiteralPath $compiler -PathType Leaf)) { throw 'Portable Inno Setup compiler not found.' }
    $installerScript = Join-Path $root 'installer/BridgeSetup.iss'
    $flags = @('/Q', "/DStageDir=$stage", "/DAppVersion=$version", "/O$output")
    Invoke-Checked $compiler ($flags + @($installerScript))
    if ($BuildFailureFixture) {
        Invoke-Checked $compiler ($flags + @('/DTestFailActivation=1', '/FCodexTelegramBridge-TestRollback', $installerScript))
    }

    $setup = Join-Path $output $asset
    $sha256 = (Get-FileHash -LiteralPath $setup -Algorithm SHA256).Hash.ToLowerInvariant()
    "$sha256  $asset" | Set-Content -LiteralPath "$setup.sha256" -Encoding Ascii
    New-Item -ItemType Directory -Path $artifactDirectory -Force | Out-Null
    Copy-Item -LiteralPath $setup, "$setup.sha256" -Destination $artifactDirectory -Force
    if ($BuildFailureFixture) {
        Copy-Item -LiteralPath (Join-Path $output 'CodexTelegramBridge-TestRollback.exe') -Destination $artifactDirectory -Force
    }
    Write-Host "Created $(Join-Path $artifactDirectory $asset)"
}
finally {
    $env:DOTNET_GENERATE_ASPNET_CERTIFICATE = $previousCertificateSetting
    Pop-Location
}
