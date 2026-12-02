# Optional Codex skill

[По-русски](agent-skill.md) · [Bridge installation](../INSTALL.md)

The `telegram-bridge` skill tells Codex how to use the local bridge. The bridge works without it, and installing it does not grant access to the bot token. The tray’s **Codex skill** menu can install it, choose a custom skills folder or open `SKILL.md` for manual copying.

From the source or installed app directory, preview the destination and then install. If Node.js is not on `PATH`, use the bundled `runtime\node.exe`.

```powershell
node scripts/install-agent-skill.mjs preview --client codex
node scripts/install-agent-skill.mjs install --client codex
```

The default personal skills folder is `~/.agents/skills`. Pass `--skills-dir` with an absolute folder path to use another location, or copy the bundled `skills/telegram-bridge` folder there yourself.

`preview` does not write files. `install` copies only `SKILL.md`: an existing modified copy is reported as `conflict` and remains untouched. An identical copy is reported as `already-installed`. Start a new Codex chat if the skill does not appear. Removing the skill does not change bridge settings.
