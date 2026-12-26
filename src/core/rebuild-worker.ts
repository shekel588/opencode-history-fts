import { buildStagingIndex, publishStagingViaWal, type StagingExpectation } from "./staging.ts";
import type { HistoryFtsSettings, IndexSyncResult } from "./types.ts";

export type RebuildWorkerRequest =
  | {
      id: number;
      action: "build";
      sourceDbPath: string;
      stagingDbPath: string;
      settings: HistoryFtsSettings;
    }
  | {
      id: number;
      action: "publish-wal";
      stagingDbPath: string;
      indexDbPath: string;
      expected?: StagingExpectation;
    };

export type RebuildWorkerResponse =
  | { id: number; ok: true; result?: IndexSyncResult }
  | { id: number; ok: false; error: string };

declare const self: Worker;

self.onmessage = (event: MessageEvent<RebuildWorkerRequest>) => {
  const req = event.data;
  try {
    if (req.action === "build") {
      const result = buildStagingIndex({
        sourceDbPath: req.sourceDbPath,
        stagingDbPath: req.stagingDbPath,
        settings: req.settings,
      });
      self.postMessage({ id: req.id, ok: true, result } satisfies RebuildWorkerResponse);
    } else if (req.action === "publish-wal") {
      publishStagingViaWal(req.stagingDbPath, req.indexDbPath, req.expected);
      self.postMessage({ id: req.id, ok: true } satisfies RebuildWorkerResponse);
    } else {
      throw new Error(`Unknown worker action`);
    }
  } catch (err) {
    self.postMessage({
      id: req.id,
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    } satisfies RebuildWorkerResponse);
  }
};
