import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { formatBytes, formatHitTag, formatTimestamp } from "../src/core/format.ts";
import { DEFAULT_SETTINGS, type SearchHit } from "../src/core/types.ts";
import { HistoryFtsRpc } from "../src/rpc/contract.ts";

const ROOT = path.resolve(import.meta.dir, "..");

describe("Package & OpenCode 2.6+ manifest consistency", () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8")) as {
    name: string;
    version: string;
    exports: Record<string, string>;
    bin: Record<string, string>;
    peerDependencies: Record<string, string>;
  };

  test("all declared package exports, bin targets, and peer dependencies are consistent", () => {
    for (const [, target] of Object.entries(pkg.exports)) {
      expect(fs.existsSync(path.join(ROOT, target))).toBe(true);
    }
    for (const [, target] of Object.entries(pkg.bin)) {
      expect(fs.existsSync(path.join(ROOT, target))).toBe(true);
    }
    expect(pkg.peerDependencies["@opencode/plugin"]).toBeDefined();
    expect(pkg.peerDependencies.effect).toBeDefined();
  });

  test("gui/plugin.toml matches package.json version and valid Psychoscript contract", () => {
    const toml = fs.readFileSync(path.join(ROOT, "gui", "plugin.toml"), "utf8");
    const verMatch = toml.match(/^version\s*=\s*"([^"]+)"/m);
    const idMatch = toml.match(/^id\s*=\s*"([^"]+)"/m);
    const contractMatch = toml.match(/^contract\s*=\s*"([^"]+)"/m);
    const entryMatch = toml.match(/^entry\s*=\s*"([^"]+)"/m);

    expect(verMatch?.[1]).toBe(pkg.version);
    expect(idMatch?.[1]).toBe("history-fts");
    expect(contractMatch?.[1]).toMatch(/^1\.\d+$/);
    expect(fs.existsSync(path.join(ROOT, "gui", entryMatch?.[1] ?? "init.js"))).toBe(true);
  });

  test("HistoryFtsRpc exposes Standard Schema validation and live lifecycle events", async () => {
    expect(Object.keys(HistoryFtsRpc.events).sort()).toEqual([
      "indexUpdated",
      "rebuildFinished",
      "settingsChanged",
    ]);

    const searchValidator = HistoryFtsRpc.methods.search.input["~standard"].validate;
    expect((await searchValidator({ query: "hello", limit: 25 })).issues).toBeUndefined();
    expect((await searchValidator({ limit: 999 })).issues?.length).toBeGreaterThan(0);

    const updateValidator = HistoryFtsRpc.methods.updateSettings.input["~standard"].validate;
    expect((await updateValidator({ patch: { defaultLimit: 50 }, rebuildNow: true })).issues).toBeUndefined();
    expect((await updateValidator({ patch: { defaultLimit: 2 } })).issues?.length).toBeGreaterThan(0);

    const evValidator = HistoryFtsRpc.events.settingsChanged.schema["~standard"].validate;
    expect((await evValidator({ settings: DEFAULT_SETTINGS, requiresRebuild: false })).issues).toBeUndefined();
    expect((await evValidator({ settings: {}, requiresRebuild: false })).issues?.length).toBeGreaterThan(0);
  });

  test("gui/init.js format helpers stay in parity with src/core/format.ts", () => {
    const guiSrc = fs.readFileSync(path.join(ROOT, "gui", "init.js"), "utf8");
    const fmtBytesMatch = guiSrc.match(/function fmtBytes\([\s\S]*?\n\}/);
    const fmtTimeMatch = guiSrc.match(/function fmtTime\([\s\S]*?\n\}/);
    const hitTagMatch = guiSrc.match(/function hitTag\([\s\S]*?\n\}/);
    expect(fmtBytesMatch).not.toBeNull();
    expect(fmtTimeMatch).not.toBeNull();
    expect(hitTagMatch).not.toBeNull();

    const ctx = vm.createContext({ Date, String });
    const guiHelpers = vm.runInContext(
      `${fmtBytesMatch![0]}\n${fmtTimeMatch![0]}\n${hitTagMatch![0]}\n({ fmtBytes, fmtTime, hitTag })`,
      ctx,
    ) as {
      fmtBytes: (n: number) => string;
      fmtTime: (n: number) => string;
      hitTag: (h: Partial<SearchHit>) => string;
    };

    for (const bytes of [0, 512, 1024, 1536, 1024 * 1024, 2.5 * 1024 * 1024, 3 * 1024 * 1024 * 1024]) {
      expect(guiHelpers.fmtBytes(bytes)).toBe(formatBytes(bytes));
    }

    for (const ts of [1700000000000, new Date(2026, 11, 26, 9, 5).getTime()]) {
      expect(guiHelpers.fmtTime(ts)).toBe(formatTimestamp(ts));
    }

    const hits: Array<Partial<SearchHit>> = [
      { partType: "title", role: "title" },
      { partType: "tool", role: "assistant", toolName: "shell" },
      { partType: "tool", role: "assistant", toolName: "" },
      { partType: "patch", role: "assistant" },
      { partType: "reasoning", role: "assistant" },
      { partType: "text", role: "user" },
      { partType: "text", role: "assistant" },
    ];
    for (const hit of hits) {
      expect(guiHelpers.hitTag(hit)).toBe(formatHitTag(hit as SearchHit));
    }
  });
});
