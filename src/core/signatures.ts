import { Database } from "bun:sqlite";
import type { SessionMeta } from "./extract.ts";
import { tableColumnSet } from "./schema.ts";

const MASK64 = 0xffffffffffffffffn;
const MIX_ROWID = 0x9e3779b97f4a7c15n;
const MIX_ORD = 0xbf58476d1ce4e5b9n;
const MIX_UPD = 0x94d049bb133111ebn;
const MIX_CRT = 0xd6e8feb86659fd93n;
const MIX_KEY = 0xa0761d6478bd642fn;

export function loadAllV2Sessions(src: Database): Map<string, SessionMeta> {
  const rows = src
    .query("SELECT id, project_id, title, directory, time_created, time_updated FROM session_v2")
    .all() as Array<{
    id: string;
    project_id: string | null;
    title: string | null;
    directory: string | null;
    time_created: number | null;
    time_updated: number | null;
  }>;
  const map = new Map<string, SessionMeta>();
  for (const r of rows) {
    map.set(r.id, {
      id: r.id,
      projectId: r.project_id ?? "global",
      title: r.title ?? "",
      directory: r.directory ?? "",
      timeCreated: r.time_created ?? 0,
      timeUpdated: r.time_updated ?? r.time_created ?? 0,
    });
  }
  return map;
}

export function sessionMetaSig(s: SessionMeta): string {
  return `${s.projectId}\0${s.directory}\0${s.title}\0${s.timeCreated}\0${s.timeUpdated}`;
}

/**
 * Stream a V2 source table once (no GROUP BY sort) and compute a fast probabilistic content signature
 * per session (`count` + 64-bit sum + 64-bit xor of Wyhash row hashes) covering rowid, primary/parent ID
 * (`id` / `message_id`), ordinal, type, BOTH `time_created` and `time_updated`, and every byte of `data`.
 * Sum and xor are commutative and theoretically have non-zero collision probability, though negligible in practice.
 */
export function collectV2TableSignatures(
  src: Database,
  table: "session_message" | "session_part",
): Map<string, string> {
  const acc = new Map<string, { count: number; sum: bigint; xor: bigint }>();
  const sql =
    table === "session_message"
      ? `SELECT session_id, rowid, id AS k, type, COALESCE(time_created, 0) AS c, COALESCE(time_updated, 0) AS u, CAST(data AS BLOB) AS b FROM session_message`
      : `SELECT session_id, rowid, message_id AS k, ordinal, type, COALESCE(time_created, 0) AS c, COALESCE(time_updated, 0) AS u, CAST(data AS BLOB) AS b FROM session_part`;
  const stmt = src.prepare(sql);
  try {
    for (const r of stmt.iterate() as Iterable<{
      session_id: string;
      rowid: number;
      k: string | null;
      ordinal?: number;
      type: string | null;
      c: number;
      u: number;
      b: Uint8Array | null;
    }>) {
      const dataHash = r.b ? BigInt(Bun.hash(r.b)) : 0n;
      const typeHash = r.type ? BigInt(Bun.hash(r.type)) : 0n;
      const keyHash = r.k ? (BigInt(Bun.hash(r.k)) * MIX_KEY) & MASK64 : 0n;
      const rowHash =
        (dataHash ^
          keyHash ^
          ((BigInt(r.rowid) * MIX_ROWID) & MASK64) ^
          ((BigInt(r.ordinal ?? 0) * MIX_ORD) & MASK64) ^
          ((BigInt(r.c) * MIX_CRT) & MASK64) ^
          ((BigInt(r.u) * MIX_UPD) & MASK64) ^
          typeHash) &
        MASK64;
      const cur = acc.get(r.session_id);
      if (cur) {
        cur.count++;
        cur.sum = (cur.sum + rowHash) & MASK64;
        cur.xor = cur.xor ^ rowHash;
      } else {
        acc.set(r.session_id, { count: 1, sum: rowHash, xor: rowHash });
      }
    }
  } finally {
    stmt.finalize();
  }
  const out = new Map<string, string>();
  for (const [sid, v] of acc) {
    out.set(sid, `${v.count}:${v.sum.toString(16)}:${v.xor.toString(16)}`);
  }
  return out;
}

/**
 * Probabilistic content signature for V1 legacy databases (`session`, `message`, `part`),
 * using per-table `count` + 64-bit sum + 64-bit xor of Wyhash row hashes.
 * Collision probability is negligible in practice, though not mathematically zero.
 */
export function computeV1Signature(src: Database): string {
  const hashTable = (table: string, cols: string[]): string => {
    const exists =
      src
        .query("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
        .all(table).length > 0;
    if (!exists) return "absent";
    const colSet = tableColumnSet(src, table);
    const selectCols = cols.map((c) => {
      if (c === "rowid") return "rowid";
      if (!colSet.has(c)) return `NULL AS ${c}`;
      return c === "data" ? `CAST(${c} AS BLOB) AS ${c}` : c;
    });
    const stmt = src.prepare(`SELECT ${selectCols.join(", ")} FROM ${table}`);
    let count = 0;
    let sum = 0n;
    let xor = 0n;
    try {
      for (const r of stmt.iterate() as Iterable<Record<string, unknown>>) {
        count++;
        let h = (BigInt(Number(r.rowid ?? 0)) * MIX_ROWID) & MASK64;
        for (let i = 1; i < cols.length; i++) {
          const val = r[cols[i]];
          if (val == null) continue;
          const partHash =
            val instanceof Uint8Array ? BigInt(Bun.hash(val)) : BigInt(Bun.hash(String(val)));
          h = (h ^ ((partHash + BigInt(i) * MIX_ORD) & MASK64)) & MASK64;
        }
        sum = (sum + h) & MASK64;
        xor = xor ^ h;
      }
    } finally {
      stmt.finalize();
    }
    return `${count}:${sum.toString(16)}:${xor.toString(16)}`;
  };
  return [
    hashTable("session", ["rowid", "id", "project_id", "title", "directory", "time_created", "time_updated"]),
    hashTable("message", ["rowid", "id", "session_id", "time_created", "time_updated", "data"]),
    hashTable("part", ["rowid", "id", "message_id", "session_id", "time_created", "time_updated", "data"]),
  ].join("|");
}

/**
 * Iterate a table in rowid order in batches. The first page has no lower bound so rows with zero or
 * negative rowids are included; later pages continue strictly after the last rowid actually read.
 */
export function* pagedByRowid<T extends { rowid: number }>(
  src: Database,
  track: <S extends { finalize(): void }>(stmt: S) => S,
  selectFrom: string,
  extraWhere: string | null,
  batch: number,
): Generator<T[]> {
  const firstSql = `${selectFrom}${extraWhere ? ` WHERE ${extraWhere}` : ""} ORDER BY rowid ASC LIMIT ?`;
  const nextSql = `${selectFrom} WHERE rowid > ?${extraWhere ? ` AND ${extraWhere}` : ""} ORDER BY rowid ASC LIMIT ?`;
  const first = track(src.prepare(firstSql));
  const next = track(src.prepare(nextSql));
  let rows = first.all(batch) as T[];
  while (rows.length > 0) {
    yield rows;
    if (rows.length < batch) return;
    rows = next.all(rows[rows.length - 1].rowid, batch) as T[];
  }
}
