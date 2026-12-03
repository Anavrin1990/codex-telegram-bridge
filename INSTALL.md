# Windows installation

[Инструкция по-русски](INSTALL.ru.md) · [Back to README](README.md)

## Set up the tray app

1. Install and sign in to Codex Desktop using the Windows account that will run the bridge.
2. Download ``CodexTelegramBridge-Setup-win-x64.exe`` from this fork’s GitHub Releases and run it. The installer supplies the bridge runtime. Node.js and .NET developer tools are for source builds.
3. Create your own Telegram bot with ``/newbot`` in the official [@BotFather](https://t.me/BotFather) chat. Keep its token on your computer. See [Telegram’s BotFather guide](https://core.telegram.org/bots/features#botfather).
4. From the tray icon, open **Configure Telegram…**. Select the local text file that contains the token and supply your numeric Telegram user ID. If you do not know the ID, use the lookup below.
5. Start the bridge. Send ``/start`` in the private chat with your bot. Select a project and a chat, then send a short message to verify the reply arrives. Use **Voice recognition…** if you want optional local transcription.

Right-click the tray icon and open **Language / Язык** to choose English or Russian. **Windows default** uses the display language (English for languages other than Russian). The change takes effect immediately and does not restart the bridge. In Telegram, use the bot’s own language setting.

## Configure from PowerShell or through a local agent

Save the BotFather token alone in a plain UTF-8 text file under your Windows profile, for example ``%LOCALAPPDATA%\CodexTelegramBridge\user-data\telegram-token.txt``. Use a local text editor with sync and sharing disabled for this file. Do not paste the token into this terminal, any command argument, or an agent chat. The setup command receives the file path and reads its contents locally.

```powershell
$install = Join-Path $env:LOCALAPPDATA 'Programs\CodexTelegramBridge\current'
$userData = Join-Path $env:LOCALAPPDATA 'CodexTelegramBridge\user-data'
$node = Join-Path $install 'runtime\node.exe'
$setup = Join-Path $install 'scripts\setup-bridge.mjs'
$tokenFile = Join-Path $userData 'telegram-token.txt'
```

If you need your numeric ID, stop the bridge and any other client polling your new bot. Generate a one-time message and send the **whole line** from your own Telegram account to your bot in a private chat.

```powershell
$challenge = [guid]::NewGuid().ToString('N')
"bridge-owner:$challenge"
```

With the same challenge from the same PowerShell session, run the lookup within ten minutes. The command prints the numeric sender ID only when a recent private message matches your challenge and identifies exactly one user. It leaves updates available to the bridge.

```powershell
& $node $setup owner-id --token-file $tokenFile --challenge $challenge
```

Pass that numeric ID to setup. The following ID is an example. You can also pass ``--projects-root 'C:\Projects'`` with an existing directory. By default, the bridge uses your Windows profile folder and finds saved local Codex projects.

```powershell
& $node $setup --token-file $tokenFile --user-id 123456789 --verify
& $node $setup status
```

``--verify`` checks the token with Telegram’s [getMe](https://core.telegram.org/bots/api#getme) before saving. It verifies the bot, while the numeric ID still comes from the owner lookup or a known account ID. ``status`` reports local configuration readiness without printing the token, token path, or user ID. Settings are written to ``%LOCALAPPDATA%\CodexTelegramBridge\user-data\.env``. The path you supply remains the token’s storage location. Keep the file there.

Setup refuses to overwrite existing configuration. Use ``--replace`` to update the token reference or owner. This preserves unrelated setting values and regenerates the configuration file. Stop and restart the bridge to use changes made from the terminal.

If a local agent does the setup, give it the installer location, the absolute token-file path, and your numeric user ID. The agent can run ``setup-bridge.mjs``, check ``status``, and launch the tray. You complete BotFather and the private challenge and save the secret locally. The agent should never read the token into its transcript or ask you to disclose it.

Desktop and CLI are independent. For Desktop chats, install and sign in to the Codex app; a separate CLI is not required. For explicit CLI chats, the bridge needs a usable local Codex CLI executable. It can use the Desktop-managed CLI or a native executable on PATH. If it cannot find one, set `CODEX_CLI_PATH` to your `codex.exe`; it does not install a runtime or silently change chat types. See `/status` for both checks.

## Optional Codex skill

In the tray, open **Codex skill** to install into Codex's standard user directory, choose a different skills directory, or open the bundled `SKILL.md` for manual copying. The bridge works without the skill. See the [skill guide](docs/agent-skill.en.md) for manual and CLI options and the [voice guide](docs/voice-pack.en.md) for CPU and NVIDIA options.

## Build from source

Use Windows x64 with Node.js 24 LTS and the .NET 10 SDK pinned in `global.json` for a tray build. PowerShell commands from the repository root:

```powershell
npm.cmd ci
npm.cmd test
npm.cmd run check
npm.cmd run build
dotnet publish BridgeTray\BridgeTray.csproj -c Release -r win-x64 --self-contained true -o tray-dist
```

To configure the standalone source build, run the same setup command with your installed ``node.exe`` and the repository’s ``scripts\setup-bridge.mjs``. To run the Node bridge without a tray, start it in the local user-data directory so it reads the same configuration. Stop other bridge instances before starting it.

```powershell
$runtime = (Resolve-Path .\dist\index.js).Path
$userData = Join-Path $env:LOCALAPPDATA 'CodexTelegramBridge\user-data'
Push-Location $userData
try {
  node $runtime --codex-telegram-bridge
} finally {
  Pop-Location
}
```

## Update and recover

The installed version is shown at the top of the tray menu and in the main window (double-click the tray icon). No network connection is needed to see it.

The tray checks for newer stable releases at startup and periodically. An amber dot indicates an available release. After a manual check, choose **Yes** to update now or **No** to leave **Update to…** in the tray menu. The progress window shows downloading and SHA-256 verification, followed by Setup's installation progress. The updater removes its download, restarts the tray and reports the installed version. Codex Desktop stays open, and your data and settings are preserved. Background checks never download or install a release.

If you are upgrading from version 1.1.5 or earlier, the old tray only downloads Setup. Exit the old tray and run the verified installer manually if prompted.

If GitHub limits anonymous API requests, the check uses the official release page and its published checksum instead. Checking never downloads or installs the installer.

Agents can use the same checker and downloader. The first command is read-only; the second must be run only after the owner approves the specific version. Neither command executes the installer.

```powershell
$tray = Join-Path $install 'BridgeTray.exe'
& $tray --check-updates
& $tray --download-update '1.1.7'  # example: use the version the owner approved
```

Autostart is available from the tray menu and control window, or via `--autostart-on` / `--autostart-off`. `--status-json` reports its state.

Local configuration, token files, and bot state stay in user-data. After installation, send ``/start`` and test one Codex reply. If Desktop forwarding fails after a Codex update, open the chat in the signed-in account and check ``/status``.

The bot token lives independently of the installer. If you rotate it in BotFather, replace the contents of the local token file and restart the bridge. If you also move the file, update its reference in the tray or rerun setup with ``--replace``.

For a legacy source installation, `scripts/migrate-state.mjs` accepts two absolute paths: the old source directory and a **not yet existing** installed user-data directory. Run it **before first launch of the new tray**. Add the verified numeric Telegram owner ID as a third argument if the old config used only a username. Stop the old tray first and keep all its files and system dependencies intact. The script copies its Telegram configuration and the owner's state, rebases local paths, and leaves models, Python and CUDA where they already are. Never run two versions with the same bot token. If migration fails, the old tray remains available.

Legacy source builds configured by username alone won't automatically restore old Telegram subscriptions. Send `/start` in the private bot chat or configure the numeric owner ID.
