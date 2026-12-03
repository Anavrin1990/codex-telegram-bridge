[CmdletBinding()]
param([Parameter(Mandatory)][string]$StagePath)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$stage = (Resolve-Path -LiteralPath $StagePath).Path

$required = @(
    'BridgeTray.exe', 'BridgeTray.runtimeconfig.json', 'hostfxr.dll',
    'Assets/bridge-tray.ico', 'Assets/bridge-update.ico',
    'System.Windows.Forms.dll', 'installed-runtime.json', 'package.json',
    'runtime/node.exe', 'runtime/LICENSE.txt', 'dist/index.js',
    'scripts/setup-bridge.mjs', 'scripts/migrate-state.mjs',
    'scripts/voice-pack.mjs', 'scripts/voice-pack-lock.json', 'scripts/voice-pack-helper.py',
    'node_modules/dotenv/package.json', 'node_modules/dotenv/LICENSE',
    'licenses/dotnet-runtime-LICENSE.txt', 'licenses/dotnet-runtime-NOTICES.txt',
    'licenses/dotnet-windowsdesktop-LICENSE.txt', 'LICENSE', 'INSTALL.md', 'INSTALL.ru.md',
    'README.ru.md', 'SECURITY.md', 'SECURITY.ru.md', 'docs/voice-pack.md', 'docs/voice-pack.en.md', 'docs/agent-skill.en.md'
)
foreach ($item in $required) {
    if (!(Test-Path -LiteralPath (Join-Path $stage $item) -PathType Leaf)) {
        throw "Missing staged file: $item"
    }
}

$disallowed = Get-ChildItem -LiteralPath $stage -Recurse -Force | Where-Object {
    $_.Name -in '.env', '.secrets', '.git', '.tg-codex', 'auth.json', 'npm.cmd', 'src', 'tests', 'data', 'logs', 'uploads', 'models' -or
    $_.Extension -in '.pdb', '.bin', '.safetensors', '.onnx' -or
    ($_.Attributes -band [IO.FileAttributes]::ReparsePoint)
}
if ($disallowed) {
    throw "Unwanted release contents: $($disallowed.Name -join ', ')"
}
if (Test-Path -LiteralPath (Join-Path $stage 'node_modules/tsx')) {
    throw 'A development dependency was bundled.'
}
$skillManifest = Test-Path -LiteralPath (Join-Path $stage 'skills/telegram-bridge/SKILL.md') -PathType Leaf
$skillInstaller = Join-Path $stage 'scripts/install-agent-skill.mjs'
if ($skillManifest -ne (Test-Path -LiteralPath $skillInstaller -PathType Leaf)) {
    throw 'The optional agent skill must include both its skill and the installer script.'
}

$runtimeConfig = Get-Content -Raw -LiteralPath (Join-Path $stage 'BridgeTray.runtimeconfig.json') | ConvertFrom-Json
$frameworks = @($runtimeConfig.runtimeOptions.includedFrameworks)
if ($frameworks.Count -ne 2 -or @($frameworks | Where-Object {
        ([version]$_.version).Major -ne 10 -or ([version]$_.version) -lt [version]'10.0.15'
    }).Count -ne 0) {
    throw 'The tray must bundle the patched .NET 10 LTS Windows runtime.'
}

$node = Join-Path $stage 'runtime/node.exe'
$previousPath = $env:Path
$previousOptions = $env:NODE_OPTIONS
$previousNodePath = $env:NODE_PATH
try {
    $env:Path = "$env:SystemRoot\System32"
    $env:NODE_OPTIONS = $null
    $env:NODE_PATH = $null
    $platform = & $node -p "process.platform + '/' + process.arch"
    if ($LASTEXITCODE -ne 0 -or $platform -ne 'win32/x64') { throw "Unexpected Node target: $platform" }
    $version = & $node -p "process.versions.node"
    if ($LASTEXITCODE -ne 0 -or ([version]$version).Major -ne 24 -or ([version]$version) -lt [version]'24.23.0') {
        throw "The Bridge must bundle the patched Node.js 24 LTS runtime, found $version."
    }
    & $node --check (Join-Path $stage 'dist/index.js')
    if ($LASTEXITCODE -ne 0) { throw 'The staged bridge entry point does not parse.' }
    & $node -e "require(process.argv[1])" (Join-Path $stage 'node_modules/dotenv')
    if ($LASTEXITCODE -ne 0) { throw 'The staged production dependency is not importable.' }
    if ($skillManifest) {
        & $node --check $skillInstaller
        if ($LASTEXITCODE -ne 0) { throw 'The optional agent skill installer does not parse.' }
    }
}
finally {
    $env:Path = $previousPath
    $env:NODE_OPTIONS = $previousOptions
    $env:NODE_PATH = $previousNodePath
}
Write-Host 'Staged offline Windows x64 runtime verified.'
