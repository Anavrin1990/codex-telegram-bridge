# Codex Telegram Bridge

[Русский](README.ru.md) · [Install in English](INSTALL.md) · [Установка по-русски](INSTALL.ru.md)

Turn your local Codex Desktop session into a private Telegram bot that only you control.

This project runs on your own Windows machine, talks to your local Codex installation, and lets you:

- browse local projects
- select existing Codex chats
- create new chats from Telegram
- send messages from Telegram into Codex
- mirror Codex replies back into Telegram
- send files and images from Telegram into the selected project, and forward voice transcripts to Codex
- send Codex-created local files, images, and OGG/Opus voice files back to Telegram
- view recent chats, favorites, settings, language, and usage windows
- run the bridge from a lightweight Windows tray app with autostart and status controls

Create your own bot with `@BotFather` and restrict it to your numeric Telegram user ID. This fork is for personal and other non-commercial use under the [original license](LICENSE).

## How It Works

The bridge runs locally on the same Windows machine where Codex Desktop is installed.

- Telegram messages come into this local bridge.
- The bridge checks that the sender matches your configured Telegram account.
- For Desktop chats, the bridge uses Codex app tools or the legacy Desktop IPC channel.
- The two new-chat buttons explicitly select Desktop or local CLI. Existing CLI chats use local `codex exec resume`.
- New Codex messages are mirrored back into Telegram by reading local session files.

Nothing here is a hosted SaaS. Your machine is the server.

## Features

- Project browser for Codex workspaces and a configurable local root
- Existing chat picker grouped by project
- New chat creation from Telegram
- Telegram-to-Codex message forwarding
- Codex-to-Telegram reply mirroring
- Recents and favorites
- Russian and English in the Windows tray, installer, and Telegram bot
- Update checks at tray startup and a visible badge; the Update command downloads, installs, and removes its verified Setup file
- Usage screen for current local 5-hour and weekly Codex windows
- File, photo, and voice uploads into the selected project
- Optional local voice transcription with faster-whisper on CPU or NVIDIA; see the [voice guide](docs/voice-pack.en.md)
- Codex-to-Telegram media mirroring for local file paths or markdown file links inside the selected project
- Notification modes: all replies / final only / mute
- Local persistent bot state
- Restart-friendly launcher with logging

## Install on Windows

Download `CodexTelegramBridge-Setup-win-x64.exe` from this fork’s GitHub Releases page. You also need a working Codex Desktop installation, a Telegram account, and your own bot from [@BotFather](https://t.me/BotFather).

Setup already includes Node.js 24 LTS and the .NET 10 desktop runtime. For a source build, see the [Windows build instructions](installer/BUILD.md).

Use the tray’s **Configure Telegram…** dialog or the bundled setup command. Both use local settings that survive application updates. See [installation, agent setup, and updates](INSTALL.md).

The tray follows the Windows display language (Russian or English). Right-click the icon and use **Language / Язык** to override it. The bot’s language is set separately in Telegram.

Desktop routing uses the local app-tools or legacy IPC interface exposed by your Codex build. These interfaces are version-dependent. Codex must be running and signed in, and the active account must be able to open the selected project or chat. The CLI option is available from its own chat button.

See [SECURITY.md](SECURITY.md) before connecting Telegram to a workspace.


## Bot Commands

- `/start` opens the main menu
- `/projects` shows projects
- `/chats` shows chats for the selected project
- `/last` shows the last assistant reply
- `/status` shows the current local bridge status
- `/where` shows the selected project/chat/thread
- `/usage` shows local Codex usage windows
- `/refresh` refreshes project/chat lists
- `/codex_status` shows Codex Desktop status
- `/codex_start` starts Codex Desktop
- `/codex_stop` stops Codex Desktop
- `/interrupt` requests a stop without unlinking the chat. CLI and legacy Desktop IPC support a direct interrupt. On Desktop builds without that channel, the bridge checks the selected chat, sends one stop instruction to the active turn and checks its status. This is cooperative: a running tool may take time to finish. If the stop is not confirmed, use Stop in Codex.
- `/unlink` detaches the selected Codex chat and clears the Telegram selection; the old `/panic` command still works as an alias
- `/model` shows buttons from the local Codex model catalog, and `/reasoning` shows reasoning buttons. `/model <model-id>` and `/reasoning <level>` also work without the menus. The choices apply to subsequent messages from Telegram for the selected Desktop chat; use `default` to stop overriding that setting. If the model cache is unavailable, open Codex Desktop to refresh it or enter a model ID manually. The bridge does not start another App Server or modify the global Codex config. If Desktop rejects a model or effort, correct the pair or use `default`.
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
- `Unlink`

## Important Environment Variables

- `BOT_TOKEN_FILE`
  Absolute path to a private local text file containing the bot token. The setup command records this path in `.env`.

- `ALLOWED_TELEGRAM_USERNAME`
  Your Telegram username without `@`

- `ALLOWED_TELEGRAM_USERNAME_FILE`
  Optional path to a local text file containing your Telegram username without `@`

- `ALLOWED_TELEGRAM_USER_ID`
  Numeric Telegram user ID of the bot owner. The setup command requires it.

- `ALLOWED_TELEGRAM_USER_ID_FILE`
  Optional path to a local text file containing your numeric Telegram user ID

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

- `%LOCALAPPDATA%\CodexTelegramBridge\user-data\.env`
  Local configuration with a reference to the secret file

- `data/telegram-state.json`
  Location relative to user-data for selections, favorites, language, and settings

- `logs/bot.log`
  Runtime log file

- `<project>/.tg-codex/uploads/...`
  Saved Telegram files and images

## Desktop connection troubleshooting

`ENOENT` for `codex-ipc` can mean the installed Desktop version only provides a `codex-app-tools-*` pipe. The bridge discovers that pipe at request time and verifies a recent Desktop context with a read-only project lookup. A cached chat can still appear in Telegram after a sign-in change. Desktop determines whether the active account can open it. Use `/status` to check Desktop app tools separately from legacy IPC.

If a message fails in `NativeAppToolsClient.connect` with “Не удалось подключиться к текущей сессии Codex Desktop”, delivery never reached `send_message_to_thread`. The bridge rediscovers the channels and chat context once before showing that error. Look for `[codex desktop]` records in `logs/bridge-stdout.log` and `logs/bridge-stderr.log`. `preflight` records include the attempted stages, system or RPC error codes, and elapsed time. `delivery` records distinguish Desktop acceptance from a write failure. These records omit message bodies and raw RPC replies. Telegram polling errors such as `getUpdates HTTP 502` are logged separately.

Telegram project buttons can outlive the bridge process. On a cache miss, recover their project key from the saved selection or the current project list. Acknowledge Telegram callbacks before loading sessions so slow scans do not turn into expired-query errors.

## Media Transfer Notes

Telegram-to-Codex:

- replying to a Telegram message forwards its text or caption, the selected quote, and its message ID as context for the new request. For voice, the bridge looks up the ID-tagged transcript in the selected Codex chat's local history first, without a separate cache. The lookup accepts regular user input and the Desktop app's delegated input. Voice messages sent before tagging, another chat's messages, or messages outside the bounded history scan fall back to in-memory recognition via Telegram's file ID. If that audio is unavailable, the bridge still forwards the new request and marks the transcript unavailable.
- photos are saved locally and passed to Codex as image inputs when the local CLI transport is used
- image files sent as documents are also treated as image inputs when possible
- regular documents are saved locally and forwarded to Codex as local file paths
- voice messages are transcribed in memory. The bridge retries once if recognition fails and forwards only the transcript. Both the commentary draft and the final Telegram reply start with the recognized text, using native Telegram text formatting.
- each new Telegram input starts a fresh commentary message, even if Desktop continues the same Codex turn. Subsequent progress updates edit that message until the next input or turn boundary.
- if Telegram input continues an already running turn, the turn's start is older than the typing indicator. Stop the indicator on its final reply, completion, or abort by matching the continued turn, including when replies are muted.
- Desktop IPC supports `localImage` inputs. Codex app tools receive local image paths in the prompt.

Voice transcription setup:

- To reuse a local faster-whisper model, set `VOICE_TRANSCRIPTION_PYTHON_PATH` to a Python executable with `faster-whisper==1.2.1` installed and `VOICE_TRANSCRIPTION_MODEL_PATH` to the model directory. The model stays local. For CPU-only inference, set `VOICE_TRANSCRIPTION_USE_GPU=false`.
- On Windows, CUDA device detection can succeed even when recognition fails with `cublas64_12.dll is not found`. With `VOICE_TRANSCRIPTION_USE_GPU=true`, set `VOICE_TRANSCRIPTION_CUDA_DLL_DIR` to a trusted local directory containing matching CUDA and cuDNN DLLs. If GPU recognition fails, the second attempt uses CPU.
- A faster-whisper directory with `model.bin` is a CTranslate2 model. The FFmpeg filter expects a whisper.cpp GGML model file. Select the Python backend for the CTranslate2 model.
- Set `VOICE_TRANSCRIPTION_ENABLED=true` to enable either backend.

For the FFmpeg backend:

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

## Local testing

Run `npm test` from the bridge directory. If Windows IPC tests report `connect/socket-error` inside a sandbox, rerun from a local terminal or authorize access to the test named pipes.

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

This is a public fork of [Username-Andrey-is-available/codex-telegram-bridge](https://github.com/Username-Andrey-is-available/codex-telegram-bridge). Upstream authorship and copyright are preserved in the source history and [LICENSE](LICENSE).

The original Personal and Non-Commercial Use License permits redistribution for non-commercial use under its terms. Commercial use requires permission from the copyright holder or an authorized licensor.
