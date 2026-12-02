import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { DESKTOP_MODEL_ID } from "./types";

export interface DesktopModelOption {
  id: string;
  label: string;
  token: string;
}

export async function readDesktopModelOptions(codexHome: string): Promise<DesktopModelOption[]> {
  for (const fileName of ["models_cache.codex_work_desktop.json", "models_cache.json"]) {
    try {
      const file = path.join(codexHome, fileName);
      if ((await fs.stat(file)).size > 4 * 1024 * 1024) continue;
      const catalog = JSON.parse(await fs.readFile(file, "utf8"));
      if (!Array.isArray(catalog?.models)) continue;
      const options = new Map<string, DesktopModelOption & { priority: number }>();
      for (const model of catalog.models) {
        const id = model?.slug;
        if (model?.visibility !== "list" || typeof id !== "string" || !DESKTOP_MODEL_ID.test(id)
          || id.toLowerCase() === "default" || options.has(id)) continue;
        options.set(id, {
          id,
          label: typeof model.display_name === "string" ? model.display_name.trim() || id : id,
          // Telegram limits callback data to 64 bytes. An ID hash also keeps old buttons stable if the list is reordered.
          token: createHash("sha256").update(id).digest("hex").slice(0, 8),
          priority: Number.isFinite(model.priority) ? model.priority : Number.MAX_SAFE_INTEGER
        });
      }
      return [...options.values()].sort((a, b) => a.priority - b.priority).slice(0, 24);
    } catch {
      // Codex owns this cache. A missing or unreadable file must not prevent manual model selection.
    }
  }
  return [];
}
