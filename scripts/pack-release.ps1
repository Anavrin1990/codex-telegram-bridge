Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$packageJsonPath = Join-Path $repoRoot "package.json"
$packageJson = Get-Content -Path $packageJsonPath -Raw | ConvertFrom-Json
$version = [string]$packageJson.version
$artifactName = "codex-telegram-bridge-v$version-win-x64"
$releaseRoot = Join-Path $repoRoot "release"
$stagingRoot = Join-Path $releaseRoot "staging"
$stagingDir = Join-Path $stagingRoot $artifactName
$zipPath = Join-Path $releaseRoot "$artifactName.zip"

Write-Host "Building project..."
Push-Location $repoRoot
try {
  npm run build

  if (Test-Path $stagingDir) {
    Remove-Item -LiteralPath $stagingDir -Recurse -Force
  }

  if (Test-Path $zipPath) {
    Remove-Item -LiteralPath $zipPath -Force
  }

  New-Item -ItemType Directory -Path $stagingDir -Force | Out-Null

  $copyItems = @(
    ".env.example",
    "dist",
    "LICENSE",
    "package.json",
    "package-lock.json",
    "README.md",
    "start-runtime.cmd"
  )

  foreach ($item in $copyItems) {
    Copy-Item -LiteralPath (Join-Path $repoRoot $item) -Destination $stagingDir -Recurse -Force
  }

  Push-Location $stagingDir
  try {
    Write-Host "Installing runtime dependencies in staging..."
    npm install --omit=dev
  }
  finally {
    Pop-Location
  }

  Write-Host "Packing release archive..."
  Compress-Archive -Path (Join-Path $stagingDir "*") -DestinationPath $zipPath -CompressionLevel Optimal
  Write-Host "Created $zipPath"
}
finally {
  Pop-Location
}
