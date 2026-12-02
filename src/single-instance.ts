import net from "node:net";
import os from "node:os";
import path from "node:path";

export interface BridgeInstanceLock {
  release(): Promise<void>;
}

export async function acquireBridgeInstanceLock(
  name = "codex-telegram-bridge"
): Promise<BridgeInstanceLock> {
  const endpoint = buildEndpoint(name);
  const server = net.createServer();

  await new Promise<void>((resolve, reject) => {
    const handleError = (error: NodeJS.ErrnoException): void => {
      server.removeListener("listening", handleListening);
      reject(
        error.code === "EADDRINUSE"
          ? new Error("Another Telegram Codex bridge instance is already running.")
          : error
      );
    };
    const handleListening = (): void => {
      server.removeListener("error", handleError);
      resolve();
    };

    server.once("error", handleError);
    server.once("listening", handleListening);
    server.listen(endpoint);
  });

  let released = false;
  return {
    async release(): Promise<void> {
      if (released) {
        return;
      }

      released = true;
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    }
  };
}

function buildEndpoint(name: string): string {
  const safeName = name.replace(/[^a-zA-Z0-9._-]/g, "-");
  return process.platform === "win32"
    ? `\\\\.\\pipe\\${safeName}`
    : path.join(os.tmpdir(), `${safeName}.sock`);
}
