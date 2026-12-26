import fs from "node:fs";
import path from "node:path";

function secureChmod(targetPath: string, mode: number): void {
  if (process.platform === "win32") return;
  try {
    fs.chmodSync(targetPath, mode);
  } catch {
    // ignore
  }
}

function ensureSecureDir(dirPath: string): void {
  fs.mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  secureChmod(dirPath, 0o700);
}

/** True if `pid` refers to a live process (EPERM means it exists but belongs to another user). */
export function isPidAlive(pid: number): boolean {
  if (!Number.isFinite(pid) || pid <= 0) return false;
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as { code?: string } | null)?.code === "EPERM";
  }
}

export interface FileLockOptions {
  /** Maximum total time to wait for the lock (including transient creation failures). */
  waitMs?: number;
  /** A lock whose owner is alive but older than this is considered abandoned. */
  ttlMs?: number;
  /** Human-readable label used in error messages. */
  label?: string;
}

function sleepWithin(deadline: number): void {
  const remaining = deadline - Date.now();
  if (remaining <= 0) return;
  Bun.sleepSync(Math.max(1, Math.min(remaining, 10 + Math.floor(Math.random() * 20))));
}

function readLockOwner(raw: string): { pid: number; startedAt: number; token?: string } | null {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("{")) return null;
  try {
    const parsed = JSON.parse(trimmed) as { pid?: unknown; startedAt?: unknown; token?: unknown };
    const pid = Number(parsed.pid);
    if (!Number.isFinite(pid)) return null;
    return {
      pid,
      startedAt: Number(parsed.startedAt ?? 0) || 0,
      token: typeof parsed.token === "string" ? parsed.token : undefined,
    };
  } catch {
    return null;
  }
}

/** True if `lockPath` exists and its owner is gone (or it is an unreadable leftover older than 2 s). */
export function isAbandonedLock(lockPath: string): boolean {
  try {
    const raw = fs.readFileSync(lockPath, "utf8");
    const owner = readLockOwner(raw);
    if (!owner) return Date.now() - fs.statSync(lockPath).mtimeMs >= 2000;
    return !isPidAlive(owner.pid);
  } catch {
    return false;
  }
}

/** Try to reclaim a stale lock file atomically. Returns true if the lock path was freed. */
function tryReclaimStale(lockPath: string, ttlMs: number, token: string): boolean {
  let rawFull: string;
  let st: fs.Stats;
  try {
    rawFull = fs.readFileSync(lockPath, "utf8");
    st = fs.statSync(lockPath);
  } catch (err) {
    return (err as { code?: string } | null)?.code === "ENOENT";
  }
  const now = Date.now();
  const owner = readLockOwner(rawFull);
  let stale: boolean;
  if (!owner) {
    // Empty or partially written lock: give the writer 2 s to finish before treating it as abandoned.
    stale = now - st.mtimeMs >= 2000;
  } else if (!isPidAlive(owner.pid)) {
    stale = true;
  } else {
    const lastActive = Math.max(st.mtimeMs, owner.startedAt);
    stale = lastActive > 0 && now - lastActive > ttlMs;
  }
  if (!stale) return false;

  const claimPath = `${lockPath}.stale-${token}`;
  try {
    fs.renameSync(lockPath, claimPath);
  } catch {
    return !fs.existsSync(lockPath);
  }
  let same = true;
  try {
    same = fs.readFileSync(claimPath, "utf8") === rawFull;
  } catch {
    same = true;
  }
  if (!same && !fs.existsSync(lockPath)) {
    // Another contender replaced the lock right before our rename: give it back.
    try {
      fs.renameSync(claimPath, lockPath);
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
  return true;
}

/**
 * Cross-process exclusive lock built on an `O_EXCL` lock file containing `{ pid, token, startedAt }`.
 * Every retry (busy owner, transient creation failure, or stale reclaim) honours the `waitMs` deadline.
 * The lock file is removed only if it still carries our token.
 */
export function withFileLock<T>(lockPath: string, fn: () => T, options: FileLockOptions = {}): T {
  const waitMs = options.waitMs ?? 5000;
  const ttlMs = options.ttlMs ?? 60_000;
  const label = options.label ?? lockPath;
  ensureSecureDir(path.dirname(lockPath));
  const deadline = Date.now() + waitMs;
  let myToken: string | null = null;
  let lastCode = "";

  while (myToken === null) {
    const token = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
    let fd: number | null = null;
    try {
      fd = fs.openSync(lockPath, "wx", 0o600);
    } catch (err) {
      lastCode = (err as { code?: string } | null)?.code ?? "UNKNOWN";
    }
    if (fd !== null) {
      try {
        fs.writeSync(fd, JSON.stringify({ pid: process.pid, token, startedAt: Date.now() }));
      } finally {
        fs.closeSync(fd);
      }
      secureChmod(lockPath, 0o600);
      myToken = token;
      break;
    }
    if (lastCode === "EEXIST" && tryReclaimStale(lockPath, ttlMs, token)) {
      if (Date.now() >= deadline) break;
      continue;
    }
    if (Date.now() >= deadline) break;
    sleepWithin(deadline);
  }

  if (myToken === null) {
    if (lastCode === "EEXIST") {
      throw new Error(
        `Could not acquire ${label} within ${waitMs} ms: another install/uninstall or settings update holds it (concurrent conflict); please re-run the command.`,
      );
    }
    const err = new Error(
      `Could not create lock file ${lockPath} within ${waitMs} ms (${lastCode}); check folder permissions and free disk space.`,
    ) as Error & { code?: string };
    err.code = lastCode;
    throw err;
  }

  try {
    return fn();
  } finally {
    try {
      const owner = readLockOwner(fs.readFileSync(lockPath, "utf8"));
      if (owner?.token === myToken) {
        const retiring = `${lockPath}.rel-${myToken}`;
        try {
          fs.renameSync(lockPath, retiring);
          fs.unlinkSync(retiring);
        } catch {
          fs.unlinkSync(lockPath);
        }
      }
    } catch {
      // ignore
    }
  }
}
