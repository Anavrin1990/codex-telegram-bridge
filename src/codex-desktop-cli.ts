import { getCodexDesktopStatus, startCodexDesktop, stopCodexDesktop } from "./codex-desktop";

async function main(): Promise<void> {
  const command = (process.argv[2] || "").toLowerCase();

  switch (command) {
    case "start":
      await printJson(await startCodexDesktop());
      return;
    case "status":
      await printJson(await getCodexDesktopStatus());
      return;
    case "stop":
      await printJson(await stopCodexDesktop());
      return;
    default:
      process.stderr.write("Usage: node dist/codex-desktop-cli.js <status|start|stop>\n");
      process.exitCode = 1;
  }
}

async function printJson(value: unknown): Promise<void> {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

void main().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
