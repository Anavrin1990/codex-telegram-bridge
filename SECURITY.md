# Security

[По-русски](SECURITY.ru.md)

The bridge gives one Telegram account access to a local Codex installation. Use your own bot, a numeric Telegram user ID, and a private chat. Enable two-step verification in Telegram and protect the Windows user profile that runs the bridge.

Keep the BotFather token in a private local file outside your source checkout. The tray and setup CLI accept its file path, not the secret as a command argument. Never paste the token into an agent chat, terminal command, issue, screenshot, or workflow variable. Avoid syncing the secret file to a shared folder.

The bridge sends prompts and attachments through Telegram, saves uploads in the selected workspace, and runs requests under the local Codex approval and sandbox settings. Telegram and Codex may have copies of data sent to them. Local configuration, bot state, logs, attachments, model packs, and chat history do not belong in source archives or release artifacts. Review diagnostics before sharing them.

If a token is exposed, stop the bridge, revoke the token in [BotFather](https://t.me/BotFather), replace the local secret, and start the bridge again. Review Telegram sessions and recent Codex activity if you suspect unauthorized access.

Report security problems privately to the fork maintainer if a private reporting channel is available. Share only the release version, affected component, and a minimal reproduction with synthetic data. Omit credentials, personal chat IDs, real prompts, personal paths, and session files.
