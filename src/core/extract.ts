import type { HistoryFtsSettings, PartKind, RoleKind } from "./types.ts";

export interface ExtractedDoc {
  docKey: string;
  sessionId: string;
  projectId: string;
  directory: string;
  sessionTitle: string;
  messageId: string;
  role: RoleKind;
  partType: PartKind;
  toolName: string;
  ts: number;
  content: string;
}

export interface SessionMeta {
  id: string;
  projectId: string;
  title: string;
  directory: string;
  timeCreated: number;
  timeUpdated: number;
}

/** Cap a part's text length cleanly so multi-megabyte tool dumps don't bloat FTS5. */
export function truncatePart(text: string, maxChars: number): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) return trimmed;
  return `${trimmed.slice(0, maxChars)}\n…[truncated ${trimmed.length - maxChars} chars]`;
}

/** Parse JSON strictly as a plain object; returns null for invalid JSON, null, primitives, or arrays. */
export function parseJsonObject(raw: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

/**
 * Recursively extract unescaped string values from structured tool inputs/outputs
 * so Windows paths (`C:\work\file.ts`), nested `output.output`, and `{type:'text', text}` arrays
 * are indexed verbatim without JSON backslash double-escaping.
 */
export function unwrapContentValue(val: unknown, depth = 0): string {
  if (val == null || depth > 8) return "";
  if (typeof val === "string") return val;
  if (typeof val === "number" || typeof val === "boolean") return String(val);
  if (Array.isArray(val)) {
    const parts: string[] = [];
    for (const item of val) {
      const s = unwrapContentValue(item, depth + 1);
      if (s) parts.push(s);
    }
    return parts.join("\n");
  }
  if (typeof val === "object") {
    const obj = val as Record<string, unknown>;
    // Fast-path common text wrappers
    if (typeof obj.text === "string" && Object.keys(obj).length <= 3) return obj.text;
    const parts: string[] = [];
    for (const [k, v] of Object.entries(obj)) {
      if (v == null || v === "") continue;
      if (typeof v === "string") {
        // Keep raw unescaped value (preserves Windows paths like C:\work\file.ts)
        parts.push(k === "text" || k === "output" || k === "content" ? v : `${k}: ${v}`);
      } else {
        const nested = unwrapContentValue(v, depth + 1);
        if (nested) parts.push(nested);
      }
    }
    return parts.join("\n");
  }
  return String(val);
}

/** Build searchable text from a tool invocation part (V2.6 `session_part` or V2.0 inline). */
export function buildToolText(
  toolName: string,
  state: Record<string, unknown> | undefined,
  maxChars: number,
): string {
  const chunks: string[] = [];
  if (toolName) chunks.push(`[tool:${toolName}]`);
  const inputCap = Math.min(maxChars, 4096);
  const outputCap = maxChars >= 32768 ? maxChars : Math.min(maxChars, 2048);
  if (state) {
    if (typeof state.title === "string" && state.title) chunks.push(state.title);
    if (state.input !== undefined) {
      const inp = unwrapContentValue(state.input);
      if (inp) chunks.push(truncatePart(inp, inputCap));
    }
    // V2.6 stores tool results in `state.content`; older V2 / shell uses `state.output` (or `state.output.output`).
    const out = unwrapContentValue(state.content ?? state.output);
    if (out) chunks.push(truncatePart(out, outputCap));
    if (state.error) {
      const err =
        typeof state.error === "object" &&
        state.error !== null &&
        typeof (state.error as { message?: unknown }).message === "string"
          ? (state.error as { message: string }).message
          : unwrapContentValue(state.error);
      if (err) chunks.push(`error: ${truncatePart(err, 1024)}`);
    }
  }
  return truncatePart(chunks.join("\n"), maxChars);
}

/** Extract searchable doc from a `session_part` (OpenCode V2.6+) or V1 `part` row. */
export function extractFromSessionPart(
  row: {
    message_id: string;
    session_id: string;
    ordinal: number;
    type: string;
    time_created: number;
    data: string;
  },
  session: SessionMeta,
  settings: HistoryFtsSettings,
  roleOverride: RoleKind = "assistant",
): ExtractedDoc | null {
  if (row.type === "reasoning" && !settings.includeReasoning) return null;
  if ((row.type === "tool" || row.type === "patch" || row.type === "snapshot") && !settings.includeTools) {
    return null;
  }

  const parsed = parseJsonObject(row.data);
  if (!parsed) return null;

  const base = {
    docKey: `part:${row.message_id}:${row.ordinal}`,
    sessionId: session.id,
    projectId: session.projectId,
    directory: session.directory,
    sessionTitle: session.title,
    messageId: row.message_id,
    role: roleOverride,
    ts: row.time_created || session.timeUpdated,
  };

  if (row.type === "text" || row.type === "reasoning") {
    const text = typeof parsed.text === "string" ? parsed.text : "";
    if (!text.trim()) return null;
    return {
      ...base,
      partType: row.type === "reasoning" ? "reasoning" : "text",
      toolName: "",
      content: truncatePart(text, settings.maxPartChars),
    };
  }

  if (row.type === "tool") {
    const toolName =
      typeof parsed.name === "string"
        ? parsed.name
        : typeof parsed.tool === "string"
          ? parsed.tool
          : "";
    const state =
      parsed.state && typeof parsed.state === "object" && !Array.isArray(parsed.state)
        ? (parsed.state as Record<string, unknown>)
        : undefined;
    const content = buildToolText(toolName, state, settings.maxPartChars);
    if (!content) return null;
    return {
      ...base,
      partType: "tool",
      toolName,
      content,
    };
  }

  if (row.type === "patch" || row.type === "snapshot") {
    const filesRaw = Array.isArray(parsed.files)
      ? parsed.files
      : parsed.snapshot && typeof parsed.snapshot === "object" && Array.isArray((parsed.snapshot as { files?: unknown }).files)
        ? ((parsed.snapshot as { files: unknown[] }).files)
        : [];
    const files = filesRaw.filter((f): f is string => typeof f === "string" && f.trim().length > 0);
    if (!files.length) return null;
    return {
      ...base,
      partType: "patch",
      toolName: row.type,
      content: truncatePart(files.join("\n"), settings.maxPartChars),
    };
  }

  return null;
}

/** Extract searchable doc(s) from a `session_message` row (all V2 user/shell/synthetic + V2.0–2.5 inline assistant content). */
export function extractFromSessionMessage(
  row: {
    id: string;
    session_id: string;
    type: string;
    time_created: number;
    data: string;
  },
  session: SessionMeta,
  settings: HistoryFtsSettings,
): ExtractedDoc[] {
  if (
    row.type !== "user" &&
    row.type !== "assistant" &&
    row.type !== "shell" &&
    row.type !== "synthetic"
  ) {
    return [];
  }
  if ((row.type === "shell" || row.type === "synthetic") && !settings.includeTools) return [];

  const parsed = parseJsonObject(row.data);
  if (!parsed) return [];

  const ts = row.time_created || session.timeUpdated;

  if (row.type === "user") {
    const chunks: string[] = [];
    if (typeof parsed.text === "string" && parsed.text.trim()) chunks.push(parsed.text);
    if (Array.isArray(parsed.files)) {
      const f = unwrapContentValue(parsed.files);
      if (f) chunks.push(f);
    }
    const content = truncatePart(chunks.join("\n"), settings.maxPartChars);
    if (!content) return [];
    return [
      {
        docKey: `msg:${row.id}:user`,
        sessionId: session.id,
        projectId: session.projectId,
        directory: session.directory,
        sessionTitle: session.title,
        messageId: row.id,
        role: "user",
        partType: "text",
        toolName: "",
        ts,
        content,
      },
    ];
  }

  if (row.type === "shell" || row.type === "synthetic") {
    const chunks: string[] = [];
    if (typeof parsed.command === "string" && parsed.command.trim()) chunks.push(parsed.command);
    if (typeof parsed.text === "string" && parsed.text.trim()) chunks.push(parsed.text);
    if (parsed.output !== undefined) {
      const out = unwrapContentValue(parsed.output);
      if (out) chunks.push(out);
    }
    const cap = row.type === "synthetic" ? Math.min(settings.maxPartChars, 2048) : settings.maxPartChars;
    const content = truncatePart(chunks.join("\n"), cap);
    if (!content) return [];
    return [
      {
        docKey: `msg:${row.id}:${row.type}`,
        sessionId: session.id,
        projectId: session.projectId,
        directory: session.directory,
        sessionTitle: session.title,
        messageId: row.id,
        role: row.type === "synthetic" ? "assistant" : "user",
        partType: "tool",
        toolName: row.type,
        ts,
        content,
      },
    ];
  }

  // Assistant message: inline `content` array (V2.0–V2.5) + optional `snapshot.files`.
  const docs: ExtractedDoc[] = [];

  if (
    settings.includeTools &&
    parsed.snapshot &&
    typeof parsed.snapshot === "object" &&
    Array.isArray((parsed.snapshot as { files?: unknown }).files)
  ) {
    const snapFiles = (parsed.snapshot as { files: unknown[] }).files.filter(
      (f): f is string => typeof f === "string" && f.trim().length > 0,
    );
    if (snapFiles.length > 0) {
      docs.push({
        docKey: `msg:${row.id}:snapshot`,
        sessionId: session.id,
        projectId: session.projectId,
        directory: session.directory,
        sessionTitle: session.title,
        messageId: row.id,
        role: "assistant",
        partType: "patch",
        toolName: "snapshot",
        ts,
        content: truncatePart(snapFiles.join("\n"), settings.maxPartChars),
      });
    }
  }

  const contentArr = Array.isArray(parsed.content) ? parsed.content : [];
  for (let i = 0; i < contentArr.length; i++) {
    const p = contentArr[i];
    if (!p || typeof p !== "object" || Array.isArray(p)) continue;
    const part = p as Record<string, unknown>;
    const pType = typeof part.type === "string" ? part.type : "";

    if (pType === "reasoning" && !settings.includeReasoning) continue;
    if ((pType === "tool" || pType === "patch" || pType === "snapshot") && !settings.includeTools) continue;

    if (pType === "text" || pType === "reasoning") {
      const text = typeof part.text === "string" ? part.text : "";
      if (!text.trim()) continue;
      docs.push({
        docKey: `msg:${row.id}:inline:${i}`,
        sessionId: session.id,
        projectId: session.projectId,
        directory: session.directory,
        sessionTitle: session.title,
        messageId: row.id,
        role: "assistant",
        partType: pType === "reasoning" ? "reasoning" : "text",
        toolName: "",
        ts,
        content: truncatePart(text, settings.maxPartChars),
      });
    } else if (pType === "tool") {
      const toolName =
        typeof part.name === "string"
          ? part.name
          : typeof part.tool === "string"
            ? part.tool
            : "";
      const state =
        part.state && typeof part.state === "object" && !Array.isArray(part.state)
          ? (part.state as Record<string, unknown>)
          : undefined;
      const content = buildToolText(toolName, state, settings.maxPartChars);
      if (!content) continue;
      docs.push({
        docKey: `msg:${row.id}:inline:${i}`,
        sessionId: session.id,
        projectId: session.projectId,
        directory: session.directory,
        sessionTitle: session.title,
        messageId: row.id,
        role: "assistant",
        partType: "tool",
        toolName,
        ts,
        content,
      });
    } else if ((pType === "patch" || pType === "snapshot") && Array.isArray(part.files)) {
      const files = part.files.filter((f): f is string => typeof f === "string" && f.trim().length > 0);
      if (!files.length) continue;
      docs.push({
        docKey: `msg:${row.id}:inline:${i}`,
        sessionId: session.id,
        projectId: session.projectId,
        directory: session.directory,
        sessionTitle: session.title,
        messageId: row.id,
        role: "assistant",
        partType: "patch",
        toolName: pType,
        ts,
        content: truncatePart(files.join("\n"), settings.maxPartChars),
      });
    }
  }
  return docs;
}
