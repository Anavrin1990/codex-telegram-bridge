import { loadConfig } from "./config";
import { acquireBridgeInstanceLock } from "./single-instance";
import { TelegramCodexBridge } from "./telegram-bot";

async function main(): Promise<void> {
  const instanceLock = await acquireBridgeInstanceLock();

  try {
    const config = loadConfig();
    const bridge = new TelegramCodexBridge(config);
    await bridge.start();
  } catch (error) {
    await instanceLock.release();
    throw error;
  }

  process.stdout.write("Telegram Codex bridge is running.\n");
}

void main().catch((error) => {
  const message = error instanceof Error ? error.stack || error.message : String(error);
  process.stderr.write(`${message}\n`);
  process.exitCode = 1;
});
