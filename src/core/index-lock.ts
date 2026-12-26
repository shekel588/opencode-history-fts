import fs from "node:fs";
import path from "node:path";
import { isPidAlive } from "./file-lock.ts";
import { ensureSecureDir, secureChmod } from "./settings.ts";

/**
 * Cross-process lockfile with `{ pid, token, startedAt }`, PID liveness + TTL protection
 * against Windows PID reuse, and atomic `renameSync` before `unlink` to prevent TOCTOU races.
 */
export class IndexLock {
  private token: string | null = null;

  constructor(
    readonly path: string,
    private readonly ttlMs: number,
  ) {}

  get hasLock(): boolean {
    return this.token !== null;
  }

  acquire(): boolean {
    const lp = this.path;
    ensureSecureDir(path.dirname(lp));
    for (let attempt = 0; attempt < 3; attempt++) {
      const token = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
      try {
        const fd = fs.openSync(lp, "wx", 0o600);
        fs.writeSync(fd, JSON.stringify({ pid: process.pid, token, startedAt: Date.now() }));
        fs.closeSync(fd);
        secureChmod(lp, 0o600);
        this.token = token;
        return true;
      } catch {
        try {
          const rawFull = fs.readFileSync(lp, "utf8");
          const raw = rawFull.trim();
          const st = fs.statSync(lp);
          const now = Date.now();
          let isStale = false;

          if (!raw) {
            if (now - st.mtimeMs < 2000) return false;
            isStale = true;
          } else {
            let ownerPid = NaN;
            let startedAt = 0;
            let parseFailed = false;
            if (raw.startsWith("{")) {
              try {
                const parsed = JSON.parse(raw) as { pid?: number; startedAt?: number };
                ownerPid = Number(parsed.pid);
                startedAt = Number(parsed.startedAt ?? 0);
              } catch {
                parseFailed = true;
              }
            } else {
              ownerPid = Number(raw.split(/\r?\n/)[0]);
              if (!Number.isFinite(ownerPid)) parseFailed = true;
            }

            if (parseFailed) {
              if (now - st.mtimeMs < 2000) return false;
              isStale = true;
            } else if (Number.isFinite(ownerPid) && !isPidAlive(ownerPid)) {
              isStale = true;
            } else {
              const lastActive = Math.max(st.mtimeMs, Number.isFinite(startedAt) ? startedAt : 0);
              if (lastActive > 0 && now - lastActive > this.ttlMs) {
                isStale = true;
              }
            }
          }

          if (isStale) {
            const claimPath = `${lp}.stale-${token}`;
            try {
              fs.renameSync(lp, claimPath);
              let verifiedSame = true;
              try {
                verifiedSame = fs.readFileSync(claimPath, "utf8") === rawFull;
              } catch {
                verifiedSame = true;
              }
              if (!verifiedSame && !fs.existsSync(lp)) {
                try {
                  fs.renameSync(claimPath, lp);
                } catch {
                  // ignore
                }
                return false;
              }
              try {
                fs.unlinkSync(claimPath);
              } catch {
                // ignore
              }
              continue;
            } catch {
              if (!fs.existsSync(lp)) continue;
            }
          }
        } catch {
          if (!fs.existsSync(lp)) continue;
        }
        return false;
      }
    }
    return false;
  }

  touch(): void {
    const myToken = this.token;
    if (!myToken) return;
    const lp = this.path;
    try {
      const raw = fs.readFileSync(lp, "utf8").trim();
      if (raw.startsWith("{")) {
        const parsed = JSON.parse(raw) as { token?: string };
        if (parsed.token && parsed.token !== myToken) return;
      }
      const now = new Date();
      fs.utimesSync(lp, now, now);
    } catch {
      // ignore
    }
  }

  release(): void {
    const myToken = this.token;
    this.token = null;
    if (!myToken) return;
    const lp = this.path;
    try {
      const raw = fs.readFileSync(lp, "utf8").trim();
      if (raw.startsWith("{")) {
        const parsed = JSON.parse(raw) as { token?: string };
        if (parsed.token && parsed.token !== myToken) return;
      }
      const retiring = `${lp}.rel-${myToken}`;
      try {
        fs.renameSync(lp, retiring);
        fs.unlinkSync(retiring);
      } catch {
        fs.unlinkSync(lp);
      }
    } catch {
      // ignore
    }
  }
}
