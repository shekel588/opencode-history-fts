/**
 * Platform primitives for replacing a user-editable file without silently discarding a concurrent
 * external save.
 *
 * - Windows: the file is held through a "guard" handle (`GENERIC_READ | DELETE`, share `READ` only)
 *   from the moment its content is read until the replacement is in place. While the guard is held,
 *   other processes can still read the file, but any attempt to write, delete, or rename over it fails
 *   with a sharing violation, so an editor gets an explicit save error instead of losing its edit.
 *   The guarded inode is moved aside by handle and the new content is moved in with no-replace
 *   semantics.
 * - Linux / macOS: an atomic exchange (`renameat2(RENAME_EXCHANGE)` / `renamex_np(RENAME_SWAP)`)
 *   captures exactly the bytes that were replaced; if they differ from what the plan was based on,
 *   the caller swaps them back and re-plans. Without exchange support a hard-link snapshot is used
 *   (best effort, a narrow window remains).
 */
import { dlopen, FFIType } from "bun:ffi";
import fs from "node:fs";
import path from "node:path";

const GENERIC_READ = 0x80000000;
const DELETE = 0x00010000;
const FILE_SHARE_READ = 0x1;
const OPEN_EXISTING = 3;
const FILE_ATTRIBUTE_NORMAL = 0x80;
const FILE_RENAME_INFO_CLASS = 3;
const ERROR_FILE_NOT_FOUND = 2;
const ERROR_PATH_NOT_FOUND = 3;
const ERROR_ACCESS_DENIED = 5;
const ERROR_SHARING_VIOLATION = 32;
const ERROR_LOCK_VIOLATION = 33;
const ERROR_FILE_EXISTS = 80;
const ERROR_ALREADY_EXISTS = 183;

interface Kernel32 {
  symbols: {
    CreateFileW(name: Buffer, access: number, share: number, sa: null, disp: number, flags: number, tmpl: null): number | bigint;
    CloseHandle(h: number): boolean;
    ReadFile(h: number, buf: Buffer, len: number, read: Uint32Array, ov: null): boolean;
    GetFileSizeEx(h: number, size: BigInt64Array): boolean;
    SetFileInformationByHandle(h: number, cls: number, info: Buffer, len: number): boolean;
    MoveFileExW(src: Buffer, dst: Buffer, flags: number): boolean;
    GetLastError(): number;
  };
}

let guardOverride: boolean | null = null;
let cachedK32: Kernel32 | null | undefined;

/** Test hook: force-disable (false) or re-enable (null = auto) the Windows guard path. */
export function setFileGuardEnabledForTests(enabled: boolean | null): void {
  guardOverride = enabled;
}

function kernel32(): Kernel32 | null {
  if (guardOverride === false) return null;
  if (cachedK32 !== undefined) return cachedK32;
  if (process.platform !== "win32") {
    cachedK32 = null;
    return null;
  }
  try {
    cachedK32 = dlopen("kernel32.dll", {
      CreateFileW: {
        args: [FFIType.ptr, FFIType.u32, FFIType.u32, FFIType.ptr, FFIType.u32, FFIType.u32, FFIType.ptr],
        returns: FFIType.i64,
      },
      CloseHandle: { args: [FFIType.i64], returns: FFIType.bool },
      ReadFile: { args: [FFIType.i64, FFIType.ptr, FFIType.u32, FFIType.ptr, FFIType.ptr], returns: FFIType.bool },
      GetFileSizeEx: { args: [FFIType.i64, FFIType.ptr], returns: FFIType.bool },
      SetFileInformationByHandle: {
        args: [FFIType.i64, FFIType.u32, FFIType.ptr, FFIType.u32],
        returns: FFIType.bool,
      },
      MoveFileExW: { args: [FFIType.ptr, FFIType.ptr, FFIType.u32], returns: FFIType.bool },
      GetLastError: { args: [], returns: FFIType.u32 },
    }) as unknown as Kernel32;
  } catch {
    cachedK32 = null;
  }
  return cachedK32;
}

/** True when exclusive guard handles are available (Windows with working FFI). */
export function fileGuardSupported(): boolean {
  return kernel32() !== null;
}

function wide(p: string): Buffer {
  let abs = path.resolve(p);
  if (abs.length >= 240 && !abs.startsWith("\\\\?\\")) abs = `\\\\?\\${abs}`;
  return Buffer.from(`${abs}\0`, "utf16le");
}

function winError(op: string, p: string, code: number): Error & { code?: string; winCode?: number } {
  const map: Record<number, string> = {
    [ERROR_FILE_NOT_FOUND]: "ENOENT",
    [ERROR_PATH_NOT_FOUND]: "ENOENT",
    [ERROR_ACCESS_DENIED]: "EACCES",
    [ERROR_SHARING_VIOLATION]: "EBUSY",
    [ERROR_LOCK_VIOLATION]: "EBUSY",
    [ERROR_FILE_EXISTS]: "EEXIST",
    [ERROR_ALREADY_EXISTS]: "EEXIST",
  };
  const err = new Error(`${op} failed for ${p} (Windows error ${code})`) as Error & {
    code?: string;
    winCode?: number;
  };
  err.code = map[code] ?? "EIO";
  err.winCode = code;
  return err;
}

/** An exclusive (write/delete/rename-denying) handle on an existing file. */
export interface FileGuard {
  readonly path: string;
  /** Exact UTF-8 content of the guarded inode at acquisition time (cannot change while held). */
  readonly raw: string;
  /** Rename the guarded inode itself to `dest` (no replace). After this, `path` is free. */
  moveAside(dest: string): void;
  close(): void;
}

/**
 * Open `filePath` with an exclusive guard. Returns `null` if the file does not exist.
 * Retries briefly on sharing violations (another process is mid-write).
 */
export function acquireFileGuard(filePath: string, waitMs = 1500): FileGuard | null {
  const k = kernel32();
  if (!k) throw new Error("File guard is not supported on this platform.");
  const name = wide(filePath);
  const deadline = Date.now() + waitMs;
  let handle = -1;
  for (;;) {
    handle = Number(
      k.symbols.CreateFileW(name, GENERIC_READ | DELETE, FILE_SHARE_READ, null, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, null),
    );
    if (handle !== -1 && handle !== 0) break;
    const code = k.symbols.GetLastError();
    if (code === ERROR_FILE_NOT_FOUND || code === ERROR_PATH_NOT_FOUND) return null;
    if ((code === ERROR_SHARING_VIOLATION || code === ERROR_LOCK_VIOLATION || code === ERROR_ACCESS_DENIED) && Date.now() < deadline) {
      Bun.sleepSync(5 + Math.floor(Math.random() * 10));
      continue;
    }
    throw winError("Opening (guard)", filePath, code);
  }

  let open = true;
  const h = handle;
  const close = () => {
    if (!open) return;
    open = false;
    k.symbols.CloseHandle(h);
  };

  let raw: string;
  try {
    const size = new BigInt64Array(1);
    if (!k.symbols.GetFileSizeEx(h, size)) throw winError("GetFileSizeEx", filePath, k.symbols.GetLastError());
    const total = Number(size[0]);
    const buf = Buffer.alloc(total);
    let offset = 0;
    const got = new Uint32Array(1);
    while (offset < total) {
      const chunk = buf.subarray(offset);
      if (!k.symbols.ReadFile(h, chunk, chunk.length, got, null)) {
        throw winError("ReadFile", filePath, k.symbols.GetLastError());
      }
      if (got[0] === 0) break;
      offset += got[0];
    }
    raw = buf.subarray(0, offset).toString("utf8");
  } catch (err) {
    close();
    throw err;
  }

  return {
    path: filePath,
    raw,
    moveAside(dest: string): void {
      if (!open) throw new Error("Guard already closed");
      let abs = path.resolve(dest);
      if (abs.length >= 240 && !abs.startsWith("\\\\?\\")) abs = `\\\\?\\${abs}`;
      const nameBytes = Buffer.from(abs, "utf16le");
      // FILE_RENAME_INFO (x64): DWORD Flags/ReplaceIfExists, pad, HANDLE RootDirectory, DWORD FileNameLength, WCHAR FileName[]
      const info = Buffer.alloc(20 + nameBytes.length + 2);
      info.writeUInt32LE(0, 0);
      info.writeBigUInt64LE(0n, 8);
      info.writeUInt32LE(nameBytes.length, 16);
      nameBytes.copy(info, 20);
      if (!k.symbols.SetFileInformationByHandle(h, FILE_RENAME_INFO_CLASS, info, info.length)) {
        throw winError("Rename by handle", filePath, k.symbols.GetLastError());
      }
    },
    close,
  };
}

/**
 * Move `src` to `dst` only if `dst` does not exist. Returns `false` if `dst` already exists.
 */
export function moveNoReplace(src: string, dst: string): boolean {
  const k = kernel32();
  if (k) {
    for (let attempt = 0; ; attempt++) {
      if (k.symbols.MoveFileExW(wide(src), wide(dst), 0)) return true;
      const code = k.symbols.GetLastError();
      if (code === ERROR_ALREADY_EXISTS || code === ERROR_FILE_EXISTS) return false;
      if ((code === ERROR_SHARING_VIOLATION || code === ERROR_ACCESS_DENIED) && attempt < 5) {
        Bun.sleepSync(10 * (attempt + 1));
        continue;
      }
      throw winError("MoveFileEx", dst, code);
    }
  }
  try {
    fs.linkSync(src, dst);
  } catch (err) {
    const code = (err as { code?: string } | null)?.code;
    if (code === "EEXIST") return false;
    // Hard links unavailable: last-resort check-then-rename (narrow window).
    if (fs.existsSync(dst)) return false;
    fs.renameSync(src, dst);
    return true;
  }
  try {
    fs.unlinkSync(src);
  } catch {
    // ignore
  }
  return true;
}

interface Exchanger {
  exchange(a: string, b: string): boolean;
}

let cachedExchanger: Exchanger | null | undefined;

function exchanger(): Exchanger | null {
  if (cachedExchanger !== undefined) return cachedExchanger;
  cachedExchanger = null;
  const c = (p: string) => Buffer.from(`${path.resolve(p)}\0`, "utf8");
  try {
    if (process.platform === "linux") {
      const libc = dlopen("libc.so.6", {
        renameat2: { args: [FFIType.i32, FFIType.ptr, FFIType.i32, FFIType.ptr, FFIType.u32], returns: FFIType.i32 },
      });
      const AT_FDCWD = -100;
      const RENAME_EXCHANGE = 2;
      cachedExchanger = {
        exchange: (a, b) => libc.symbols.renameat2(AT_FDCWD, c(a), AT_FDCWD, c(b), RENAME_EXCHANGE) === 0,
      };
    } else if (process.platform === "darwin") {
      const sys = dlopen("libSystem.B.dylib", {
        renamex_np: { args: [FFIType.ptr, FFIType.ptr, FFIType.u32], returns: FFIType.i32 },
      });
      const RENAME_SWAP = 0x2;
      cachedExchanger = { exchange: (a, b) => sys.symbols.renamex_np(c(a), c(b), RENAME_SWAP) === 0 };
    }
  } catch {
    cachedExchanger = null;
  }
  return cachedExchanger;
}

/**
 * Atomically swap two existing paths (POSIX only). Returns `false` if unsupported or the call failed,
 * in which case nothing was changed.
 */
export function exchangeFiles(a: string, b: string): boolean {
  if (process.platform === "win32") return false;
  const ex = exchanger();
  if (!ex) return false;
  try {
    return ex.exchange(a, b);
  } catch {
    return false;
  }
}
