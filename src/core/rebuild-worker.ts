import { buildStagingIndex } from "./staging.ts";
import type { HistoryFtsSettings, IndexSyncResult } from "./types.ts";

export interface RebuildWorkerRequest {
  sourceDbPath: string;
  stagingDbPath: string;
  settings: HistoryFtsSettings;
}

export type RebuildWorkerResponse =
  | { ok: true; result: IndexSyncResult }
  | { ok: false; error: string };

declare const self: Worker;

self.onmessage = (event: MessageEvent<RebuildWorkerRequest>) => {
  try {
    const result = buildStagingIndex(event.data);
    self.postMessage({ ok: true, result } satisfies RebuildWorkerResponse);
  } catch (err) {
    self.postMessage({
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    } satisfies RebuildWorkerResponse);
  }
};
