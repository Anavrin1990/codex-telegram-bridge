# Codex Telegram Bridge

Turn your local Codex Desktop session into a private Telegram bot that only you control.

This project runs on your own Windows machine, talks to your local Codex installation, and lets you:

- browse local projects
- select existing Codex chats
- create new chats from Telegram
- send messages from Telegram into Codex
- mirror Codex replies back into Telegram
- send files, images, and voice messages from Telegram into the selected project
- send Codex-created local files, images, and OGG/Opus voice files back to Telegram
- view recent chats, favorites, settings, language, and usage windows

This is designed for personal self-hosting. Every user should create their own Telegram bot with `@BotFather`, use their own token, and configure their own Telegram username or numeric user ID.

## How It Works

The bridge runs locally on the same Windows machine where Codex Desktop is installed.

- Telegram messages come into this local bridge.
- The bridge checks that the sender matches your configured Telegram account.
- For active desktop-owned conversations, the bridge sends prompts through Codex Desktop IPC.
- For new chats or chats that are not currently owned by an open Codex window, the bridge uses local `codex exec` / `codex exec resume`.
- New Codex messages are mirrored back into Telegram by reading local session files.

Nothing here is a hosted SaaS. Your machine is the server.

## Features

- Project browser for local workspaces on `D:\` or any configured root
- Existing chat picker grouped by project
- New chat creation from Telegram
- Telegram-to-Codex message forwarding
- Codex-to-Telegram reply mirroring
- Recents and favorites
- Bot UI language switch: Russian / English
- Usage screen for current local 5-hour and weekly Codex windows
- File, photo, and voice uploads into the selected project
- Local Telegram voice transcription through FFmpeg + whisper.cpp models
- Codex-to-Telegram media mirroring for local file paths or markdown file links inside the selected project
- Notification modes: all replies / final only / mute
- Local persistent bot state
- Restart-friendly launcher with logging

## Requirements

- Windows
- [Node.js](https://nodejs.org/) 20+ recommended
- Codex Desktop installed and working locally
- A Telegram account
- A Telegram bot created via `@BotFather`

## Installation

### 1. Download the project

Use one of these:

- clone the repository
- download the source ZIP from GitHub
- download the release ZIP from GitHub Releases

### 2. Create your Telegram bot

In Telegram:

1. Open `@BotFather`
2. Run `/newbot`
3. Choose a bot name
4. Choose a bot username ending in `bot`
5. Copy the bot token

### 3. Configure the environment

Copy `.env.example` to `.env`.

Fill at least these values:

- `BOT_TOKEN`
- `ALLOWED_TELEGRAM_USERNAME`
  Example: if your Telegram handle is `@example_user`, set `ALLOWED_TELEGRAM_USERNAME=example_user`

You can also lock the bot to your numeric Telegram user ID:

- `ALLOWED_TELEGRAM_USER_ID`

Recommended behavior:

- set `ALLOWED_TELEGRAM_USERNAME`
- optionally also set `ALLOWED_TELEGRAM_USER_ID` for stricter access control

Important notes:

- never commit `.env`
- never share your bot token
- each person should use their own bot token and their own Telegram account values

### 4. Install dependencies

If you downloaded the source project:

```powershell
npm install
```

### 5. Start the bot

Source version:

```powershell
start-bot.cmd
```

The script will:

- install dependencies if needed
- build the project
- start the bridge
- restart it automatically if it crashes

Release package:

```powershell
start-runtime.cmd
```

This launcher uses the prebuilt `dist/` output from the release ZIP and installs runtime dependencies if they are not present yet.

### 6. Open the bot in Telegram

Open your bot and send:

```text
/start
```

## Release ZIP Usage

If you use the GitHub release ZIP:

- extract the archive
- copy `.env.example` to `.env`
- fill your own values
- run the included launcher

Depending on the release package contents, you may still need Node.js installed locally.

To build a fresh GitHub release ZIP from source, run:

```powershell
npm run pack:release
```

## Bot Commands

- `/start` opens the main menu
- `/projects` shows projects
- `/chats` shows chats for the selected project
- `/last` shows the last assistant reply
- `/status` shows the current local bridge status
- `/where` shows the selected project/chat/thread
- `/usage` shows local Codex usage windows
- `/refresh` refreshes project/chat lists
- `/panic` clears the selected project/chat and pending state
- `/search <text>` searches local projects and chats
- `/new <text>` creates a new chat in the selected project

## Main Buttons

- `Projects`
- `Chats`
- `New chat`
- `Recents`
- `Favorites`
- `Search`
- `Settings`
- `Usage`
- `Status`
- `Where`
- `Interrupt`
- `Panic`

## Important Environment Variables

- `BOT_TOKEN`
  Your Telegram bot token from `@BotFather`

- `ALLOWED_TELEGRAM_USERNAME`
  Your Telegram username without `@`

- `ALLOWED_TELEGRAM_USER_ID`
  Optional numeric Telegram user ID for stronger access locking

- `PROJECTS_ROOT`
  Root folder that contains your local projects

- `CODEX_HOME`
  Optional override for the local Codex home directory

- `CODEX_CLI_PATH`
  Optional override for the local Codex CLI executable

- `DATA_DIR`
  Directory for bot-side persistent state

- `UPLOADS_RELATIVE_DIR`
  Relative folder inside each selected project where Telegram uploads are saved

- `VOICE_TRANSCRIPTION_ENABLED`
  Enables local transcription for Telegram voice messages. Defaults to `true`.

- `VOICE_TRANSCRIPTION_FFMPEG_PATH`
  FFmpeg executable used for local voice transcription. Defaults to `ffmpeg`.

- `VOICE_TRANSCRIPTION_MODEL_PATH`
  Local whisper.cpp model path. Defaults to `.\data\models\ggml-small-q5_1.bin`.

- `VOICE_TRANSCRIPTION_LANGUAGE`
  Voice transcription language. Defaults to `ru`; use `auto` for auto-detect.

- `VOICE_TRANSCRIPTION_TIMEOUT_MS`
  Maximum time allowed for one local voice transcription run.

- `VOICE_TRANSCRIPTION_USE_GPU`
  Enables FFmpeg whisper GPU acceleration when available. Defaults to `true`.

## Files Created by the Bridge

- `data/telegram-state.json`
  Stores bot-side local state such as selected project/chat, favorites, language, and settings

- `logs/bot.log`
  Runtime log file

- `<project>/.tg-codex/uploads/...`
  Saved Telegram files, images, and voice messages

## Media Transfer Notes

Telegram-to-Codex:

- photos are saved locally and passed to Codex as image inputs when the local CLI transport is used
- image files sent as documents are also treated as image inputs when possible
- regular documents are saved locally and forwarded to Codex as local file paths
- voice messages are saved locally, transcribed with local FFmpeg + whisper.cpp, and forwarded to Codex with both the transcript and local audio path
- when an open Codex Desktop IPC chat receives an image, the bridge resumes that chat through the local Codex CLI so Codex receives the image content, not only the path

Voice transcription setup:

- install an FFmpeg build that includes the `whisper` filter
- download a local whisper.cpp model, for example:

```powershell
mkdir .\data\models -Force
curl.exe -L -o .\data\models\ggml-small-q5_1.bin https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-small-q5_1.bin
```

- `ggml-small-q5_1.bin` is the default compromise used here: still local and free, materially more accurate than `tiny`/`base` on short Russian voice commands, and much smaller than the full `small` model
- for maximum speed, set `VOICE_TRANSCRIPTION_MODEL_PATH=.\data\models\ggml-tiny.bin` or `.\data\models\ggml-base.bin`; for higher accuracy, use a larger whisper.cpp model
- on machines with a supported GPU, keep `VOICE_TRANSCRIPTION_USE_GPU=true`; on this Windows setup it reduced an 11.7-second Telegram voice transcription from about 27 seconds to about 10 seconds with `ggml-small-q5_1.bin`

Codex-to-Telegram:

- if Codex replies with a local file path on its own line, the bridge uploads that file back to Telegram
- markdown image links such as `![preview](D:\project\image.png)` are uploaded as photos
- markdown file links such as `[report](D:\project\report.pdf)` are uploaded as documents
- explicit lines such as `telegram-file: D:\project\report.pdf`, `telegram-image: D:\project\image.png`, or `telegram-voice: D:\project\voice.ogg` are supported
- outgoing files are only uploaded when they are inside the currently selected project

## Security, Privacy, and Risk

This project interacts with your local Codex environment and can indirectly cause local file edits or shell actions depending on your Codex settings and the prompts that reach it.

Understand these risks before using it:

- anyone who gains access to your bot token may be able to send requests to your machine
- anyone who can pass your Telegram identity checks may be able to use the bot
- Codex may read, modify, or create files in selected workspaces depending on your local approvals and sandbox settings
- Telegram messages and files sent through the bot may expose source code, secrets, logs, or local file paths
- uploaded files are stored on disk inside the selected project unless you remove them
- this project is not a security boundary
- local machine compromise, bad prompts, weak bot configuration, or leaked tokens can lead to data loss or unintended actions

Recommended safety practices:

- use your own private bot, never a shared one
- restrict the bot with both username and numeric Telegram user ID when possible
- rotate your token immediately if it was ever exposed
- keep Codex approval/sandbox settings at a level you trust
- use the bridge only on machines and workspaces you control
- do not point the bot at projects containing secrets unless you accept that risk

## Disclaimer

This project is provided as-is, without warranties or guarantees of safety, availability, correctness, fitness for a particular purpose, or non-infringement.

The authors, maintainers, and contributors are not responsible for:

- data loss
- security incidents
- leaked credentials
- machine damage
- unintended code changes
- command execution side effects
- business interruption
- misuse by third parties

Use it entirely at your own risk.

This project is not affiliated with Telegram, GitHub, or OpenAI.

## License

This repository is free for personal and other non-commercial use only.

Commercial use is not allowed under the default license.

If you want to use this project in a commercial product, internal business workflow, paid service, client work, or any other commercial setting, contact the repository owner through the GitHub profile or repository issues to discuss a separate commercial license.

See [LICENSE](LICENSE) for the full license text.
