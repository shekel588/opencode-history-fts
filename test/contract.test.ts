import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";

const ROOT = path.resolve(import.meta.dir, "..");

describe("Package & OpenCode 2.6+ manifest consistency", () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8")) as {
    name: string;
    version: string;
    exports: Record<string, string>;
    bin: Record<string, string>;
  };

  test("all declared package exports and bin targets exist on disk", () => {
    for (const [, target] of Object.entries(pkg.exports)) {
      expect(fs.existsSync(path.join(ROOT, target))).toBe(true);
    }
    for (const [, target] of Object.entries(pkg.bin)) {
      expect(fs.existsSync(path.join(ROOT, target))).toBe(true);
    }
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
});
