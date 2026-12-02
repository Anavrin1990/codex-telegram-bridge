# Windows installer build

On a Windows x64 build machine with the .NET 10 SDK (see `global.json`)
and Node.js 24 LTS:

```powershell
npm ci --ignore-scripts --no-audit --no-fund
./scripts/pack-release.ps1
```

The result is `release/CodexTelegramBridge-Setup-win-x64.exe` and its
`.exe.sha256` checksum. `-StageOnly` verifies the offline payload without
starting Inno Setup. The build uses a portable copy of Inno Setup, not a global
installation. Its pinned Inno version is licensed for non-commercial use;
commercial packagers must arrange an appropriate license and compiler.

To keep builds for consecutive GitHub releases side by side, use
`./scripts/pack-release.ps1 -VersionedOutput`. It uses the committed version
in `package.json` and `package-lock.json` and writes the same two asset names
under `release/v<version>`. A version-only bump does not require reinstalling
source dependencies if the dependency list has not changed.

Only the build needs network access. Setup includes Node.js with its license,
the WinForms runtime with licenses, and the locked production npm dependencies.
Codex Desktop and optional voice models/runtimes are not bundled. CI produces
artifacts only; it does not publish a GitHub release.

## Installation and updates

The installer writes per user to
`%LOCALAPPDATA%\Programs\CodexTelegramBridge`, with an executable at
`current\BridgeTray.exe`. It gives the user an autostart choice on first
installation. Subsequent installs leave the autostart setting unchanged.
Launch Bridge from the Start menu after Setup has exited.

Close Bridge from its tray menu before running Setup. Leave Codex Desktop
running. An unattended update uses
`/VERYSILENT /SUPPRESSMSGBOXES /NORESTART /SP- /LOG="C:\path\setup.log"`.
Exit code 0 means success; 20 means activation failed, and other nonzero codes
mean Setup did not finish successfully. Close a standalone Bridge process
before trying again. Data, settings, logs, and models live in
`%LOCALAPPDATA%\CodexTelegramBridge\user-data` and survive install, update,
and uninstall.

Setup unpacks a complete new runtime into `incoming` on the same volume.
Only then does it move the old `current` to `previous` and activate the new
runtime. If activation fails it moves the old runtime back. If interrupted
between those moves, rerun Setup: it first recovers `previous` when
`current` is missing. A successful update removes the superseded runtime.

The CI installer test deliberately forces an activation failure in a
separately compiled, non-distributable fixture. It runs on a disposable Windows
runner because real installer tests create Start menu and registry entries.

## Restricted or offline build machines

If npm prints `ENOTFOUND` or a generic exit-handler error, check DNS and access
to the registry before treating it as a dependency issue. Prewarm a dedicated
npm cache on a build host with network access and set
`npm_config_cache` to that directory and `npm_config_offline=true` when building
without network access. The packaging script never runs npm install in the
source directory; only the new staging copy receives production dependencies.

If the vendor downloads are blocked, preseed `release/tool-cache` with the
[official Node.js win-x64 ZIP](https://nodejs.org/dist/v24.23.0/node-v24.23.0-win-x64.zip)
and [Inno Setup compiler installer](https://github.com/jrsoftware/issrc/releases/download/is-6_7_3/innosetup-6.7.3.exe).
The script verifies the pinned SHA-256 hashes before extraction or execution.
When unpacking a portable .NET SDK for a build, set
`DOTNET_GENERATE_ASPNET_CERTIFICATE=false` before the first CLI invocation
to suppress the unrelated ASP.NET HTTPS development certificate setup. Even
a plain `dotnet restore` can otherwise create a localhost certificate in the
current user's personal certificate store by default.
