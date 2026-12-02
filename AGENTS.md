# Installing Codex Telegram Bridge for someone

Read [INSTALL.md](INSTALL.md) and [SECURITY.md](SECURITY.md) before running an installation or configuring a bot. This fork is for personal and non-commercial use under the upstream LICENSE.

1. On Windows x64, check for an existing installation and an already running bridge. Verify the official fork's release and SHA-256 before running any installer. Do not replace a working setup or install an update unless the owner asks. Never disable Windows security features.
2. While preparing the installer, ask the owner to use the official @BotFather chat, run `/newbot`, and save the token in a private local text file. Ask for only the **file path**, not its contents. The owner may supply their numeric Telegram ID or send the one-time message described in INSTALL.md to their own bot. Do not put credentials in the conversation, terminal arguments, diagnostics, commits, or release assets.
3. Run the documented setup command and its redacted `status`, start the tray, and ask the owner to test `/start` from the bot's private chat. The bridge uses the local signed-in Codex Desktop; don't log the owner out or close their chats.
4. Voice is optional. Probe existing models and local dependencies first; ask before spending network or disk on downloads. Do not install or remove system Python, GPU drivers, CUDA or other user packages. Save voice settings only after a real test on the chosen device.
5. To update, use the installed tray's `--check-updates` and then `--download-update <approved-version>` only with consent. Report which verified installer to run and preserve user-data. Stop the old bridge before starting a new one. Autostart may be set through the tray or its documented CLI.
