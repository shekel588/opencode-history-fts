import { Rpc } from "@opencode/plugin/rpc";

export const RPC_ID = "history-fts";

const empty = { type: "object", additionalProperties: false } as const;
const anyObject = { type: "object" } as const;
const failed = {
  type: "object",
  properties: { message: { type: "string" } },
  required: ["message"],
  additionalProperties: false,
} as const;

export const HistoryFtsRpc = Rpc.define({
  id: RPC_ID,
  methods: {
    search: {
      input: {
        type: "object",
        properties: {
          query: { type: "string", maxLength: 1024 },
          terms: { type: "array", maxItems: 10, items: { type: "string", maxLength: 512 } },
          filePath: { type: "string", maxLength: 1024 },
          scope: { type: "string", enum: ["all", "project", "session"] },
          searchAllProjects: { type: "boolean" },
          sessionId: { type: "string", maxLength: 128 },
          role: { type: "string", enum: ["user", "assistant"] },
          partTypes: {
            type: "array",
            maxItems: 10,
            items: { type: "string", enum: ["title", "text", "tool", "reasoning", "patch"] },
          },
          regex: { type: "boolean" },
          caseSensitive: { type: "boolean" },
          date: { type: "string", maxLength: 128 },
          limit: { type: "integer", minimum: 1, maximum: 200 },
          includeReasoning: { type: "boolean" },
        },
        additionalProperties: false,
      },
      output: anyObject,
      errors: { failed },
    },
    stats: {
      input: empty,
      output: anyObject,
      errors: { failed },
    },
    getSettings: {
      input: empty,
      output: anyObject,
      errors: { failed },
    },
    updateSettings: {
      input: {
        type: "object",
        properties: {
          patch: {
            type: "object",
            properties: {
              includeReasoning: { type: "boolean" },
              includeTools: { type: "boolean" },
              defaultScope: { type: "string", enum: ["all", "project", "session"] },
              searchAllProjectsByDefault: { type: "boolean" },
              defaultLimit: { type: "integer", minimum: 5, maximum: 200 },
              snippetChars: { type: "integer", minimum: 60, maximum: 600 },
              maxPartChars: { type: "integer", minimum: 2048, maximum: 262144 },
              autoSync: { type: "boolean" },
              replaceNativeShortcut: { type: "boolean" },
              showSidebarSearch: { type: "boolean" },
              allowAgentSettingsWrite: { type: "boolean" },
            },
            additionalProperties: false,
          },
          rebuildNow: { type: "boolean" },
        },
        required: ["patch"],
        additionalProperties: false,
      },
      output: anyObject,
      errors: { failed },
    },
    sync: {
      input: {
        type: "object",
        properties: {
          full: { type: "boolean" },
        },
        additionalProperties: false,
      },
      output: anyObject,
      errors: { failed },
    },
  },
  events: {},
});
