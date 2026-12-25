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

/** Unwrap structured tool output (string, `{type:'text', text}[]`, or object) into clean searchable text. */
export function unwrapContentValue(val: unknown): string {
  if (val == null) return "";
  if (typeof val === "string") return val;
  if (Array.isArray(val)) {
    const parts: string[] = [];
    for (const item of val) {
      if (typeof item === "string") {
        parts.push(item);
      } else if (item && typeof item === "object") {
        const obj = item as Record<string, unknown>;
        if (typeof obj.text === "string") parts.push(obj.text);
        else if (typeof obj.content === "string") parts.push(obj.content);
        else {
          try {
            parts.push(JSON.stringify(obj));
          } catch {
            // ignore non-serializable
          }
        }
      }
    }
    return parts.join("\n");
  }
  if (typeof val === "object") {
    try {
      return JSON.stringify(val);
    } catch {
      return "";
    }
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
  // Keep full tool inputs/commands/paths while capping giant stdout/JSON dumps at 2 KB (unless user raised maxPartChars >= 32 KB).
  const inputCap = Math.min(maxChars, 4096);
  const outputCap = maxChars >= 32768 ? maxChars : Math.min(maxChars, 2048);
  if (state) {
    if (typeof state.title === "string" && state.title) chunks.push(state.title);
    if (state.input !== undefined) {
      const inp = typeof state.input === "string" ? state.input : unwrapContentValue(state.input);
      if (inp && inp !== "{}") chunks.push(truncatePart(inp, inputCap));
    }
    // V2.6 stores tool results in `state.content`; older V2 used `state.output`.
    const out = unwrapContentValue(state.content ?? state.output);
    if (out) chunks.push(truncatePart(out, outputCap));
    if (state.error) {
      const err =
        typeof state.error === "object" && typeof (state.error as { message?: unknown }).message === "string"
          ? (state.error as { message: string }).message
          : unwrapContentValue(state.error);
      if (err) chunks.push(`error: ${truncatePart(err, 1024)}`);
    }
  }
  return truncatePart(chunks.join("\n"), maxChars);
}

/** Extract searchable doc(s) from a `session_part` row (OpenCode V2.6+). */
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
): ExtractedDoc | null {
  if (row.type === "reasoning" && !settings.includeReasoning) return null;
  if ((row.type === "tool" || row.type === "patch") && !settings.includeTools) return null;

  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(row.data) as Record<string, unknown>;
  } catch {
    return null;
  }

  const base = {
    docKey: `part:${row.message_id}:${row.ordinal}`,
    sessionId: session.id,
    projectId: session.projectId,
    directory: session.directory,
    sessionTitle: session.title,
    messageId: row.message_id,
    role: "assistant" as RoleKind,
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
      parsed.state && typeof parsed.state === "object"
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

  if (row.type === "patch" && Array.isArray(parsed.files)) {
    const files = parsed.files.filter((f): f is string => typeof f === "string");
    if (!files.length) return null;
    return {
      ...base,
      partType: "patch",
      toolName: "patch",
      content: truncatePart(files.join("\n"), settings.maxPartChars),
    };
  }

  return null;
}

/** Extract searchable doc(s) from a `session_message` row (all V2 user messages + V2.0–2.5 inline assistant content). */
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

  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(row.data) as Record<string, unknown>;
  } catch {
    return [];
  }

  const ts = row.time_created || session.timeUpdated;

  if (row.type === "user" || row.type === "shell" || row.type === "synthetic") {
    const text =
      typeof parsed.text === "string"
        ? parsed.text
        : typeof parsed.command === "string"
          ? parsed.command
          : "";
    if (!text.trim()) return [];
    const cap = row.type === "synthetic" ? Math.min(settings.maxPartChars, 2048) : settings.maxPartChars;
    return [
      {
        docKey: `msg:${row.id}:${row.type}`,
        sessionId: session.id,
        projectId: session.projectId,
        directory: session.directory,
        sessionTitle: session.title,
        messageId: row.id,
        role: row.type === "synthetic" ? "assistant" : "user",
        partType: row.type === "user" ? "text" : "tool",
        toolName: row.type === "user" ? "" : row.type,
        ts,
        content: truncatePart(text, cap),
      },
    ];
  }

  // Assistant message: inline `content` array (present in OpenCode V2.0–V2.5; empty `[]` in V2.6+).
  const contentArr = Array.isArray(parsed.content) ? parsed.content : [];
  if (contentArr.length === 0) return [];

  const docs: ExtractedDoc[] = [];
  for (let i = 0; i < contentArr.length; i++) {
    const p = contentArr[i];
    if (!p || typeof p !== "object") continue;
    const part = p as Record<string, unknown>;
    const pType = typeof part.type === "string" ? part.type : "";

    if (pType === "reasoning" && !settings.includeReasoning) continue;
    if ((pType === "tool" || pType === "patch") && !settings.includeTools) continue;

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
        part.state && typeof part.state === "object"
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
    } else if (pType === "patch" && Array.isArray(part.files)) {
      const files = part.files.filter((f): f is string => typeof f === "string");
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
        toolName: "patch",
        ts,
        content: truncatePart(files.join("\n"), settings.maxPartChars),
      });
    }
  }
  return docs;
}
