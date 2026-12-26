// @ts-check
// OpenCode Desktop GUI (Psychoscript contract 1.20+) for opencode-history-fts:
// - Native modal Quick Search dialog (`ctx.AddDialog`, bound to `mod+shift+f` / `follows: "sessions.search"`)
//   with ArrowUp/ArrowDown/Enter/Esc keyboard navigation and 1-click session tab jump.
// - Native `sidebar.header` search bar slot (`ctx.AddSlot`) for immediate mouse access.
// - Settings page (`Settings › History Search (FTS5)`): switches, selectors, live FTS5 metrics, sync/rebuild.
// - Side panel (`History Search`) & `/history`, `/history-settings` palette/slash commands.
const plugin = require("@opencode/plugin");
const ui = require("@opencode/ui");

const RPC_ID = "history-fts";
const SETTINGS_PAGE_ID = "history-fts";
const PANEL_ID = "search";
const DIALOG_ID = "search";

const STRINGS = {
  en: {
    pageTitle: "History Search (FTS5)",
    pageDescription: "Instant trigram full-text search across all OpenCode conversations",
    panelTitle: "History Search",
    panelDesc: "Instant substring search across conversation history",
    dialogTitle: "Search Conversations (FTS5)",
    sidebarButton: "Search conversations…",
    cmdSearch: "Search Conversation History (FTS5)",
    cmdSearchDesc: "Instant substring search across all sessions (Ctrl+Shift+F)",
    cmdPanel: "Open History Search Panel",
    cmdPanelDesc: "Open docked History Search side panel",
    cmdSettings: "History Search Settings",
    cmdSettingsDesc: "Configure FTS5 index options and rebuild the search database",
    searchPlaceholder: "Type any word, substring, Cyrillic text, URL, or error…",
    searchBtn: "Search",
    scopeAll: "All sessions",
    scopeProject: "Current project",
    scopeSession: "Current session",
    roleAll: "All roles",
    roleUser: "User only",
    roleAssistant: "Assistant only",
    regexOff: "Substring",
    regexOn: "Regex",
    sectionStatus: "Index Status",
    sectionIntegration: "Native UI Integration",
    sectionScope: "Indexing Scope",
    sectionDefaults: "Search Defaults",
    syncNow: "Sync Now",
    rebuildIndex: "Rebuild Index",
    openSettings: "Settings",
    replaceShortcutTitle: "Override native search shortcut (Ctrl+Shift+F)",
    replaceShortcutDesc: "Bind Ctrl+Shift+F directly to the FTS5 Quick Search modal dialog",
    sidebarSearchTitle: "Show search bar in sidebar header",
    sidebarSearchDesc: "Place a native quick-search trigger at the top of the sessions sidebar",
    includeToolsTitle: "Index tool calls & outputs",
    includeToolsDesc: "Include shell commands, tool arguments, outputs, and file paths (triggers rebuild)",
    includeReasoningTitle: "Index assistant reasoning",
    includeReasoningDesc: "Include model thinking/reasoning blocks (increases index size; triggers rebuild)",
    maxPartTitle: "Max size per message part",
    maxPartDesc: "Truncate huge tool outputs above this limit to keep FTS5 fast (triggers rebuild)",
    autoSyncTitle: "Auto incremental sync",
    autoSyncDesc: "Automatically sync new messages before each search (<2 ms when idle)",
    defaultScopeTitle: "Default search scope",
    defaultScopeDesc: "Search all sessions everywhere by default, or restrict to current project / session",
    limitTitle: "Default result limit",
    limitDesc: "Maximum matches returned per query",
    snippetTitle: "Snippet length",
    snippetDesc: "Characters shown around each matched substring",
    loading: "Loading index status...",
    searching: "Searching...",
    emptyPrompt: "Type any substring (Cyrillic, code, URL, error) — ↑/↓ to navigate, Enter to open session.",
    noMatches: "No matches found.",
    serverOffline: "OpenCode server is not reachable.",
    syncedOk: "Index synced",
    syncBusy: "Index is busy (sync skipped — retry shortly)",
    rebuiltOk: "Index rebuilt",
    savedOk: "Settings saved",
    openSessionHint: "Click or press Enter to open conversation",
    keysHint: "↑↓ select · Enter open · Esc close",
  },
  ru: {
    pageTitle: "Поиск по беседам (FTS5)",
    pageDescription: "Мгновенный триграммный поиск любого вхождения по всей истории OpenCode",
    panelTitle: "Поиск по беседам",
    panelDesc: "Мгновенный поиск подстрок по текстам всех бесед",
    dialogTitle: "Поиск по текстам бесед (FTS5)",
    sidebarButton: "Поиск по беседам…",
    cmdSearch: "Поиск по текстам бесед (FTS5)",
    cmdSearchDesc: "Мгновенный поиск любого вхождения по всем сессиям (Ctrl+Shift+F)",
    cmdPanel: "Открыть панель поиска по беседам",
    cmdPanelDesc: "Открыть боковую панель поиска по истории",
    cmdSettings: "Настройки поиска по беседам",
    cmdSettingsDesc: "Настройка FTS5-индекса, области поиска и пересборка индекса",
    searchPlaceholder: "Любое слово, часть слова, URL, код или ошибка…",
    searchBtn: "Найти",
    scopeAll: "Все сессии",
    scopeProject: "Текущий проект",
    scopeSession: "Текущая сессия",
    roleAll: "Все роли",
    roleUser: "Только user",
    roleAssistant: "Только assistant",
    regexOff: "Подстрока",
    regexOn: "Regex",
    sectionStatus: "Состояние индекса",
    sectionIntegration: "Интеграция в интерфейс",
    sectionScope: "Область индексации",
    sectionDefaults: "Параметры поиска",
    syncNow: "Доиндексировать",
    rebuildIndex: "Пересобрать индекс",
    openSettings: "Настройки",
    replaceShortcutTitle: "Перехватывать штатный хоткей поиска (Ctrl+Shift+F)",
    replaceShortcutDesc: "Открывать модальный FTS5-поиск по Ctrl+Shift+F вместо штатного",
    sidebarSearchTitle: "Показывать строку поиска в шапке сайдбара",
    sidebarSearchDesc: "Нативная кнопка быстрого поиска в верхней части списка бесед",
    includeToolsTitle: "Индексировать тулы и их вывод",
    includeToolsDesc: "Команды shell, аргументы, ответы тулов и пути файлов (пересоберёт индекс)",
    includeReasoningTitle: "Индексировать reasoning / размышления",
    includeReasoningDesc: "Блоки размышлений модели (увеличивает индекс; пересоберёт индекс)",
    maxPartTitle: "Лимит размера одной части",
    maxPartDesc: "Обрезать гигантские дампы тулов выше лимита ради скорости FTS5 (пересоберёт индекс)",
    autoSyncTitle: "Авто-доиндексация перед поиском",
    autoSyncDesc: "Инкрементально подхватывать новые сообщения (<2 мс в простое)",
    defaultScopeTitle: "Область поиска по умолчанию",
    defaultScopeDesc: "По умолчанию искать по ВСЕМ сессиям; можно переключить на текущий проект или сессию",
    limitTitle: "Лимит результатов по умолчанию",
    limitDesc: "Максимум совпадений на один запрос",
    snippetTitle: "Длина сниппета",
    snippetDesc: "Сколько символов контекста показывать вокруг совпадения",
    loading: "Загрузка состояния индекса...",
    searching: "Поиск...",
    emptyPrompt: "Введите любую подстроку (кириллица, код, URL, ошибка) — ↑/↓ выбор, Enter открыть беседу.",
    noMatches: "Совпадений не найдено.",
    serverOffline: "Сервер OpenCode недоступен.",
    syncedOk: "Индекс обновлён",
    syncBusy: "Индекс занят (синхронизация пропущена — повторите позже)",
    rebuiltOk: "Индекс пересобран",
    savedOk: "Настройки сохранены",
    openSessionHint: "Клик или Enter — открыть беседу",
    keysHint: "↑↓ выбор · Enter открыть · Esc закрыть",
  },
};

const CARD_STYLE = Object.freeze({
  bg: "surface-1",
  border: "border-weak",
  borderWidth: 1,
  radius: 8,
  pad: 10,
  gap: 4,
  w: "full",
});

const CARD_SELECTED = Object.freeze({
  bg: "surface-selected",
  border: "border-focus",
  borderWidth: 1,
  radius: 8,
  pad: 10,
  gap: 4,
  w: "full",
});

const WEAK_12 = Object.freeze({ size: 12, color: "text-weak" });
const TITLE_13 = Object.freeze({ size: 13, weight: "semibold", color: "text-strong", truncate: true });

/** @param {number} bytes */
function fmtBytes(bytes) {
  if (!bytes || bytes < 1024) return `${bytes || 0} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

/** @param {number} ts */
function fmtTime(ts) {
  if (!ts) return "—";
  const d = new Date(ts);
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

/**
 * Lightweight client-side guard for live-typing in Regex mode so incomplete or
 * catastrophic-backtracking patterns don't spam RPC calls on every keystroke.
 * Explicit Submit / Search button still runs `runSearch` so user sees exact server errors.
 * @param {string} pattern
 */
function isLiveRegexReady(pattern) {
  if (!pattern || pattern.length > 256) return false;
  if (/\([^()]*[+*][^()]*\)[+*{]/.test(pattern)) return false;
  try {
    new RegExp(pattern, "i");
    return true;
  } catch {
    return false;
  }
}

/** @param {any} hit */
function hitTag(hit) {
  if (hit.partType === "title") return "title";
  if (hit.partType === "tool") return hit.toolName ? `tool:${hit.toolName}` : "tool";
  if (hit.partType === "patch") return "patch";
  if (hit.partType === "reasoning") return "reasoning";
  return hit.role || "text";
}

module.exports = plugin.defineWindow((ctx) => {
  const Server = ctx.GetService("Server");
  const Sessions = ctx.GetService("Sessions");
  const Composer = ctx.GetService("Composer");
  const Servers = ctx.GetService("Servers");
  const Tabs = ctx.GetService("Tabs");
  const Layout = ctx.GetService("Layout");
  const Dialog = ctx.GetService("Dialog");
  const Toast = ctx.GetService("Toast");
  const I18n = ctx.GetService("I18n");
  const Store = typeof ctx.GetService === "function" ? ctx.GetService("Store") : null;
  const prefs = Store && typeof Store.Value === "function"
    ? Store.Value("prefs", { replaceNativeShortcut: true })
    : null;

  const changed = ctx.CreateSignal();
  const queryEditor = ctx.CreateEditor("");

  const initialReplaceShortcut =
    ctx.options && typeof ctx.options.replaceNativeShortcut === "boolean"
      ? ctx.options.replaceNativeShortcut
      : prefs && typeof prefs.Get?.()?.replaceNativeShortcut === "boolean"
        ? prefs.Get().replaceNativeShortcut
        : true;

  const isRu = () => {
    const tag = String(I18n.Locale()?.tag || I18n.Locale()?.id || "").toLowerCase();
    return tag.startsWith("ru");
  };
  /** @param {keyof typeof STRINGS.en} key */
  const t = (key) => (isRu() ? STRINGS.ru[key] : STRINGS.en[key]);

  /** @type {{
   *   project: { directory?: string; server?: string } | undefined;
   *   routedSessionId: string | null;
   *   serverKey: string;
   *   routeKey: string;
   *   stats: any;
   *   statsLoading: boolean;
   *   statsError: string | null;
   *   statsAttempted: boolean;
   *   busy: boolean;
   *   scope: "all" | "project" | "session";
   *   role: "all" | "user" | "assistant";
   *   regex: boolean;
   *   searching: boolean;
   *   searchError: string | null;
   *   result: any;
   *   resultRouteKey: string;
   *   selected: number;
   * }} */
  const state = {
    project: undefined,
    routedSessionId: null,
    serverKey: "",
    routeKey: "",
    stats: null,
    statsLoading: false,
    statsError: null,
    statsAttempted: false,
    busy: false,
    scope: "all",
    role: "all",
    regex: false,
    searching: false,
    searchError: null,
    result: null,
    resultRouteKey: "",
    selected: 0,
  };

  let searchSeq = 0;
  let statsSeq = 0;
  let actionSeq = 0;
  let scopePinnedByUser = false;
  /** @type {any} */
  let debounceTimer = null;

  function invalidateResults() {
    if (debounceTimer) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    searchSeq++;
    state.result = null;
    state.resultRouteKey = "";
    state.searchError = null;
    state.searching = false;
    state.selected = 0;
  }

  function trackProject() {
    const s = Sessions.Routed();
    const prevRouteKey = state.routeKey;
    const prevServerKey = state.serverKey;
    state.routedSessionId = s?.id || null;
    if (s && s.directory) {
      state.project = { directory: s.directory, server: s.serverId };
    } else if (Composer.Active() && Composer.Directory()) {
      state.project = { directory: Composer.Directory(), server: Servers.Current() ?? undefined };
    } else {
      state.project = { directory: undefined, server: Servers.Current() ?? undefined };
    }
    const nextServerKey = state.project?.server || "local";
    const nextRouteKey = `${nextServerKey}|${state.project?.directory || ""}|${state.routedSessionId || ""}`;
    state.serverKey = nextServerKey;
    state.routeKey = nextRouteKey;
    // Always invalidate search results and in-flight search RPCs whenever any route segment changes.
    if (prevRouteKey && prevRouteKey !== nextRouteKey) {
      invalidateResults();
    }
    // Invalidate and reload server stats whenever the target server changes (never cancel same-server stats on mere session switch!).
    if (prevServerKey && prevServerKey !== nextServerKey) {
      statsSeq++;
      actionSeq++;
      state.busy = false;
      state.stats = null;
      state.statsError = null;
      state.statsLoading = false;
      state.statsAttempted = false;
      if (Server.IsLive()) {
        void loadStats();
      }
    }
  }
  trackProject();
  Sessions.RoutedChanged.Connect(() => {
    trackProject();
    changed.Fire();
  });

  const rpcOpts = () => ({
    server: state.project?.server || "local",
    ...(state.project?.directory ? { directory: state.project.directory } : {}),
    timeout: 60,
  });

  /** @param {string} method @param {Record<string, unknown>} input */
  async function rpc(method, input) {
    if (!Server.IsLive()) throw new Error(t("serverOffline"));
    const res = await Server.RpcAsync(RPC_ID, method, input, rpcOpts());
    if (!res || !res.ok) {
      const j = /** @type {any} */ (res && res.json);
      const msg =
        j?.data?.message || j?.error?.data?.message || j?.error?.message || res?.error || `HTTP ${res?.status || 0}`;
      throw new Error(String(msg));
    }
    const j = /** @type {any} */ (res.json);
    return j && j.output !== undefined ? j.output : j?.data?.output;
  }

  /** @type {Contribution | null} */
  let searchCmdContribution = null;
  let registeredWithBind = initialReplaceShortcut;

  /** @param {boolean} withBind */
  function registerSearchCommand(withBind) {
    if (searchCmdContribution && typeof searchCmdContribution.Withdraw === "function") {
      searchCmdContribution.Withdraw();
    }
    registeredWithBind = withBind;
    searchCmdContribution = ctx.AddCommand({
      id: "search",
      title: t("cmdSearch"),
      description: t("cmdSearchDesc"),
      keywords: "history search fts conversations chats поиск бесед история",
      group: "History",
      section: "navigation",
      ...(withBind ? { bind: "mod+shift+f" } : {}),
      slash: { name: "history", arguments: true },
      run: (input) => openSearchModal(typeof input === "string" ? input : undefined),
    });
  }

  /** @param {{ applyScope?: boolean }} [opts] */
  async function loadStats(opts) {
    if (state.statsLoading || !Server.IsLive()) return;
    const seq = ++statsSeq;
    const reqServerKey = state.serverKey;
    state.statsAttempted = true;
    state.statsLoading = true;
    state.statsError = null;
    changed.Fire();
    try {
      const stats = await rpc("stats", {});
      if (seq !== statsSeq || reqServerKey !== state.serverKey) return;
      state.stats = stats;
      if (stats?.settings) {
        const ds = stats.settings.defaultScope;
        const nextScope = ds === "project" || ds === "session" ? ds : "all";
        if (!scopePinnedByUser || opts?.applyScope) {
          if (state.scope !== nextScope) {
            state.scope = nextScope;
            invalidateResults();
          }
        }
        if (typeof stats.settings.replaceNativeShortcut === "boolean") {
          if (prefs) prefs.Set({ replaceNativeShortcut: stats.settings.replaceNativeShortcut });
          if (stats.settings.replaceNativeShortcut !== registeredWithBind) {
            registerSearchCommand(stats.settings.replaceNativeShortcut);
          }
        }
      }
    } catch (err) {
      if (seq !== statsSeq || reqServerKey !== state.serverKey) return;
      state.statsError = err instanceof Error ? err.message : String(err);
    } finally {
      if (seq === statsSeq) {
        state.statsLoading = false;
        changed.Fire();
      }
    }
  }

  if (Server.IsLive()) {
    void loadStats();
  }
  Server.Connected.Connect((connected) => {
    if (connected) {
      state.statsError = null;
      void loadStats();
    }
    changed.Fire();
  });

  // Live RPC event sync from the server plugin (settingsChanged, indexUpdated, rebuildFinished).
  if (typeof Server.OnEvent === "function") {
    Server.OnEvent(`rpc.${RPC_ID}.`, { server: "*" }).Connect((ev) => {
      if (!ev || !ev.type) return;
      const evServer = ev.server || ev.serverId;
      if (evServer && evServer !== state.serverKey) return;
      const data = /** @type {any} */ (ev.data || {});
      if (ev.type === `rpc.${RPC_ID}.settingsChanged` && data.settings) {
        if (state.stats) {
          state.stats.settings = data.settings;
        }
        const ds = data.settings.defaultScope;
        const nextScope = ds === "project" || ds === "session" ? ds : "all";
        if (!scopePinnedByUser && state.scope !== nextScope) {
          state.scope = nextScope;
          invalidateResults();
        }
        if (typeof data.settings.replaceNativeShortcut === "boolean") {
          if (prefs) prefs.Set({ replaceNativeShortcut: data.settings.replaceNativeShortcut });
          if (data.settings.replaceNativeShortcut !== registeredWithBind) {
            registerSearchCommand(data.settings.replaceNativeShortcut);
          }
        }
        changed.Fire();
      } else if (
        ev.type === `rpc.${RPC_ID}.indexUpdated` ||
        ev.type === `rpc.${RPC_ID}.rebuildFinished`
      ) {
        if (state.stats) {
          if (typeof data.totalDocs === "number") state.stats.totalDocs = data.totalDocs;
          if (typeof data.lastSyncedAt === "number") state.stats.lastSyncedAt = data.lastSyncedAt;
        }
        changed.Fire();
        if (!state.busy && !state.statsLoading) {
          void loadStats();
        }
      }
    });
  }

  /** @param {Record<string, unknown>} patch */
  async function applySetting(patch) {
    if (state.busy) return;
    const seq = ++actionSeq;
    const reqServerKey = state.serverKey;
    state.busy = true;
    changed.Fire();
    try {
      const res = await rpc("updateSettings", { patch, rebuildNow: true });
      // Ignore late setting save replies from a previous server so they never overwrite the active server's UI!
      if (seq !== actionSeq || reqServerKey !== state.serverKey) return;
      if (state.stats && res?.settings) state.stats.settings = res.settings;
      Toast.Success(
        res?.requiresRebuild && res?.sync
          ? `${t("rebuiltOk")} (${res.sync.totalDocs} docs, ${res.sync.elapsedMs} ms)`
          : t("savedOk"),
      );
      const applyScope =
        patch.defaultScope !== undefined || patch.searchAllProjectsByDefault !== undefined;
      if (applyScope) scopePinnedByUser = false;
      await loadStats({ applyScope });
    } catch (err) {
      if (seq !== actionSeq || reqServerKey !== state.serverKey) return;
      Toast.Error(err instanceof Error ? err.message : String(err));
    } finally {
      if (seq === actionSeq) {
        state.busy = false;
        changed.Fire();
      }
    }
  }

  /** @param {boolean} full */
  async function triggerSync(full) {
    if (state.busy) return;
    const seq = ++actionSeq;
    const reqServerKey = state.serverKey;
    state.busy = true;
    changed.Fire();
    try {
      const res = await rpc("sync", { full });
      if (seq !== actionSeq || reqServerKey !== state.serverKey) return;
      if (res?.skippedBusy) {
        const toast = /** @type {any} */ (Toast);
        if (typeof toast.Warning === "function") toast.Warning(t("syncBusy"));
        else if (typeof toast.Info === "function") toast.Info(t("syncBusy"));
        else Toast.Error(t("syncBusy"));
      } else {
        Toast.Success(
          `${full ? t("rebuiltOk") : t("syncedOk")}: ${res.totalDocs} docs (${res.elapsedMs} ms)`,
        );
      }
      await loadStats();
    } catch (err) {
      if (seq !== actionSeq || reqServerKey !== state.serverKey) return;
      Toast.Error(err instanceof Error ? err.message : String(err));
    } finally {
      if (seq === actionSeq) {
        state.busy = false;
        changed.Fire();
      }
    }
  }

  /** @param {string} [explicit] */
  async function runSearch(explicit) {
    if (debounceTimer) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    const q = (explicit !== undefined ? explicit : queryEditor.Text()).trim();
    if (!q) {
      invalidateResults();
      changed.Fire();
      return;
    }
    const seq = ++searchSeq;
    state.searching = true;
    state.searchError = null;
    changed.Fire();
    try {
      /** @type {Record<string, unknown>} */
      const payload = {
        query: q,
        scope: state.scope,
        searchAllProjects: state.scope === "all",
        regex: state.regex,
      };
      if (state.scope === "session") {
        const routed = Sessions.Routed();
        if (routed?.id) payload.sessionId = routed.id;
      }
      if (state.role !== "all") payload.role = state.role;
      const reqRouteKey = state.routeKey;
      const res = await rpc("search", payload);
      if (seq !== searchSeq || reqRouteKey !== state.routeKey) return;
      state.result = res;
      state.resultRouteKey = reqRouteKey;
      state.selected = 0;
    } catch (err) {
      if (seq !== searchSeq) return;
      state.searchError = err instanceof Error ? err.message : String(err);
    } finally {
      if (seq === searchSeq) {
        state.searching = false;
        changed.Fire();
      }
    }
  }

  /** @param {any} hit */
  function openHit(hit) {
    if (Dialog.IsOpen(DIALOG_ID)) Dialog.Close();
    Tabs.Open({
      server: state.project?.server,
      sessionId: hit.sessionId,
      directory: hit.directory || state.project?.directory,
      focus: true,
    });
  }

  queryEditor.Changed.Connect((text) => {
    const trimmed = String(text ?? queryEditor.Text() ?? "").trim();
    // Always invalidate prior results immediately on ANY edit so stale hits are never displayed or opened while typing/waiting.
    invalidateResults();
    changed.Fire();
    if (trimmed.length < 2) {
      return;
    }
    if (state.regex && !isLiveRegexReady(trimmed)) {
      return;
    }
    const delayMs = state.regex ? 350 : 100;
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      void runSearch(trimmed);
    }, delayMs);
  });
  queryEditor.Submitted.Connect((text) => {
    if (debounceTimer) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    const hits = state.result?.hits || [];
    const currentText = String(text ?? queryEditor.Text() ?? "").trim();
    if (
      !state.searching &&
      hits.length > 0 &&
      state.result?.query === currentText &&
      state.resultRouteKey === state.routeKey
    ) {
      openHit(hits[Math.min(state.selected, hits.length - 1)]);
      return;
    }
    void runSearch(currentText);
  });
  queryEditor.KeyPressed.Connect((key) => {
    const hits = state.result?.hits || [];
    if (key === "Escape") {
      if (Dialog.IsOpen(DIALOG_ID)) Dialog.Close();
      return;
    }
    if (hits.length === 0) return;
    if (key === "ArrowDown") {
      state.selected = Math.min(hits.length - 1, state.selected + 1);
      changed.Fire();
    } else if (key === "ArrowUp") {
      state.selected = Math.max(0, state.selected - 1);
      changed.Fire();
    }
  });

  /** @param {string} [initialQuery] */
  function openSearchModal(initialQuery) {
    Dialog.Open(DIALOG_ID);
    if (typeof initialQuery === "string" && initialQuery.trim()) {
      queryEditor.SetText(initialQuery.trim());
      void runSearch(initialQuery.trim());
    }
    setTimeout(() => queryEditor.Focus(), 20);
  }

  // --- Shared Search View (used by both native Modal Dialog and Side Panel) --------------------

  /** @param {string} prefix @param {boolean} isModal */
  function renderSearchView(prefix, isModal) {
    const res = state.result;
    const hits = res?.hits || [];

    const controls = ui.row({ key: `${prefix}-filters`, gap: 6, align: "center", wrap: true, w: "full" }, [
      ui.select({
        key: `${prefix}-scope`,
        value: state.scope,
        options: [
          { value: "all", label: t("scopeAll") },
          { value: "project", label: t("scopeProject") },
          { value: "session", label: t("scopeSession") },
        ],
        onChange: (ev) => {
          scopePinnedByUser = true;
          state.scope = ev.value === "project" ? "project" : ev.value === "session" ? "session" : "all";
          invalidateResults();
          changed.Fire();
          void runSearch();
        },
      }),
      ui.select({
        key: `${prefix}-role`,
        value: state.role,
        options: [
          { value: "all", label: t("roleAll") },
          { value: "user", label: t("roleUser") },
          { value: "assistant", label: t("roleAssistant") },
        ],
        onChange: (ev) => {
          state.role = ev.value === "user" ? "user" : ev.value === "assistant" ? "assistant" : "all";
          invalidateResults();
          changed.Fire();
          void runSearch();
        },
      }),
      ui.select({
        key: `${prefix}-regex`,
        value: state.regex ? "regex" : "sub",
        options: [
          { value: "sub", label: t("regexOff") },
          { value: "regex", label: t("regexOn") },
        ],
        onChange: (ev) => {
          state.regex = ev.value === "regex";
          invalidateResults();
          changed.Fire();
          void runSearch();
        },
      }),
      ui.spacer({ key: `${prefix}-sp` }),
      isModal ? ui.text(t("keysHint"), WEAK_12, { key: `${prefix}-keys` }) : null,
      ui.iconButton({
        key: `${prefix}-settings`,
        icon: "settings-gear",
        label: t("openSettings"),
        help: t("openSettings"),
        variant: "ghost",
        size: "small",
        onPress: () => {
          if (Dialog.IsOpen(DIALOG_ID)) Dialog.Close();
          Layout.OpenSettings(SETTINGS_PAGE_ID);
        },
      }),
    ]);

    const bodyNodes = [];
    if (state.searching && !res) {
      bodyNodes.push(
        ui.row({ key: `${prefix}-load`, gap: 8, py: 12, align: "center" }, [
          ui.loader({ key: `${prefix}-spin` }),
          ui.text(t("searching"), WEAK_12),
        ]),
      );
    } else if (state.searchError) {
      bodyNodes.push(
        ui.text(state.searchError, { key: `${prefix}-err`, color: "status-danger", size: 12 }),
      );
    } else if (!res) {
      bodyNodes.push(ui.text(t("emptyPrompt"), WEAK_12, { key: `${prefix}-empty` }));
    } else if (hits.length === 0) {
      bodyNodes.push(
        ui.text(
          `${t("noMatches")} (${res.elapsedMs} ms · ${Number(res.indexedDocs).toLocaleString()} docs)`,
          WEAK_12,
          { key: `${prefix}-none` },
        ),
      );
    } else {
      bodyNodes.push(
        ui.text(
          `${res.totalMatched} matches (${hits.length} shown) · ${res.elapsedMs} ms · ${res.mode}`,
          WEAK_12,
          { key: `${prefix}-meta` },
        ),
      );
      for (let i = 0; i < hits.length; i++) {
        const h = hits[i];
        const isSel = isModal && i === state.selected;
        bodyNodes.push(
          ui.col(
            isSel ? CARD_SELECTED : CARD_STYLE,
            {
              key: `${prefix}-hit-${i}-${h.sessionId}`,
              role: "button",
              label: h.sessionTitle || h.sessionId,
              help: t("openSessionHint"),
              cursor: "pointer",
              onPress: () => openHit(h),
            },
            [
              ui.row({ key: `${prefix}-hr-${i}`, gap: 6, align: "center", w: "full" }, [
                ui.text(h.sessionTitle || "(untitled session)", TITLE_13, {
                  key: `${prefix}-ht-${i}`,
                  grow: 1,
                }),
                ui.badge({ key: `${prefix}-hb-${i}`, text: hitTag(h) }),
              ]),
              ui.text(h.snippet || "", { key: `${prefix}-hs-${i}`, size: 12, color: "text-base" }),
              ui.text(
                `${fmtTime(h.timestamp)}${h.directory ? ` · ${h.directory}` : ""}`,
                WEAK_12,
                { key: `${prefix}-hd-${i}`, truncate: true },
              ),
            ],
          ),
        );
      }
    }

    return ui.col({ key: `${prefix}-root`, w: "full", h: isModal ? "full" : undefined, pad: 12, gap: 10 }, [
      ui.row({ key: `${prefix}-input-row`, gap: 6, align: "center", w: "full" }, [
        ui.field({
          key: `${prefix}-query`,
          editor: queryEditor,
          placeholder: t("searchPlaceholder"),
          icon: "magnifying-glass",
          clearable: true,
          keys: ["ArrowUp", "ArrowDown", "Escape"],
          grow: 1,
        }),
        ui.button({
          key: `${prefix}-go`,
          text: t("searchBtn"),
          size: "small",
          variant: "primary",
          loading: state.searching,
          onPress: () => void runSearch(),
        }),
      ]),
      controls,
      ui.col({ key: `${prefix}-results`, gap: 6, w: "full", grow: isModal ? 1 : undefined, minH: 0, scrollY: true }, bodyNodes),
    ]);
  }

  // --- Native Modal Dialog (Ctrl+Shift+F) ------------------------------------------------------

  ctx.AddDialog({
    id: DIALOG_ID,
    title: t("dialogTitle"),
    size: "large",
    render: (view) => {
      const ver = [changed.Version(), queryEditor.Version(), state.searching ? 1 : 0, state.selected].join(":");
      return view.Memo("history-fts-dialog", ver, () => renderSearchView("dlg", true));
    },
  });

  // --- Native Sidebar Header Slot --------------------------------------------------------------

  ctx.AddSlot({
    id: "sidebar-search",
    at: "sidebar.header",
    order: 10,
    render: (view) => {
      const show = state.stats?.settings?.showSidebarSearch ?? false;
      const ver = `${changed.Version()}:${show ? 1 : 0}`;
      return view.Memo("history-fts-sidebar-slot", ver, () => {
        if (!show) return null;
        return ui.row({ key: "sb-search-wrap", w: "full", px: 8, py: 4 }, [
          ui.button({
            key: "sb-search-btn",
            text: t("sidebarButton"),
            icon: "magnifying-glass",
            variant: "outline",
            size: "small",
            w: "full",
            help: "Ctrl+Shift+F",
            onPress: () => openSearchModal(),
          }),
        ]);
      });
    },
  });

  // --- Side Panel ------------------------------------------------------------------------------

  ctx.AddPanel({
    id: PANEL_ID,
    title: t("panelTitle"),
    description: t("panelDesc"),
    icon: "magnifying-glass",
    width: 440,
    launcher: false,
    onFocus: () => {
      queryEditor.Focus();
    },
    render: (view) => {
      const ver = [changed.Version(), queryEditor.Version(), state.searching ? 1 : 0].join(":");
      return view.Memo("history-fts-panel", ver, () => renderSearchView("pnl", false));
    },
  });

  // --- Settings Page ---------------------------------------------------------------------------

  function renderSettingsPage() {
    if (!state.stats && !state.statsLoading && !state.statsError && !state.statsAttempted && Server.IsLive()) {
      void loadStats();
    }
    if (!state.stats) {
      if (state.statsError) {
        return ui.col({ key: "err", gap: 10, py: 12, w: "full" }, [
          ui.text(state.statsError, { color: "status-danger" }),
          ui.button({ key: "retry", text: t("syncNow"), onPress: () => void loadStats() }),
        ]);
      }
      return ui.row({ key: "loading", gap: 8, py: 16, align: "center" }, [
        ui.loader({ key: "spin" }),
        ui.text(t("loading"), WEAK_12),
      ]);
    }

    const st = state.stats;
    const s = st.settings;
    const parts = Object.entries(st.byPartType || {})
      .sort((a, b) => Number(b[1]) - Number(a[1]))
      .map(([k, v]) => `${k}: ${Number(v).toLocaleString()}`)
      .join(" · ");

    return ui.col({ key: "settings-root", gap: 16, w: "full" }, [
      ui.settingsList({ key: "status-list", title: t("sectionStatus") }, [
        ui.settingsRow(
          {
            key: "row-index",
            id: "history-fts-status",
            title: `${Number(st.totalDocs).toLocaleString()} docs · ${Number(st.totalSessions).toLocaleString()} sessions`,
            description: `${parts || "empty"} · FTS5 ${fmtBytes(st.indexDbBytes)} / DB ${fmtBytes(st.sourceDbBytes)} (${st.sourceSchema})`,
          },
          ui.row({ key: "status-btns", gap: 8, align: "center" }, [
            ui.button({
              key: "btn-sync",
              text: t("syncNow"),
              icon: "refresh",
              size: "small",
              variant: "neutral",
              disabled: state.busy,
              onPress: () => void triggerSync(false),
            }),
            ui.button({
              key: "btn-rebuild",
              text: t("rebuildIndex"),
              size: "small",
              variant: "outline",
              disabled: state.busy,
              onPress: () => void triggerSync(true),
            }),
          ]),
        ),
        ui.settingsRow(
          {
            key: "row-lastsync",
            id: "history-fts-lastsync",
            title: st.indexDbPath,
            description: `Last sync: ${fmtTime(st.lastSyncedAt)}`,
          },
          ui.badge({ key: "schema-badge", text: `v${st.schemaVersion} · trigram` }),
        ),
      ]),

      ui.settingsList({ key: "integration-list", title: t("sectionIntegration") }, [
        ui.settingsRow(
          {
            key: "row-shortcut",
            id: "history-fts-shortcut",
            title: t("replaceShortcutTitle"),
            description: t("replaceShortcutDesc"),
          },
          ui.switch({
            key: "sw-shortcut",
            checked: s.replaceNativeShortcut !== false,
            disabled: state.busy,
            onChange: (ev) => void applySetting({ replaceNativeShortcut: !!ev.checked }),
          }),
        ),
        ui.settingsRow(
          {
            key: "row-sidebar",
            id: "history-fts-sidebar",
            title: t("sidebarSearchTitle"),
            description: t("sidebarSearchDesc"),
          },
          ui.switch({
            key: "sw-sidebar",
            checked: s.showSidebarSearch === true,
            disabled: state.busy,
            onChange: (ev) => void applySetting({ showSidebarSearch: !!ev.checked }),
          }),
        ),
      ]),

      ui.settingsList({ key: "scope-list", title: t("sectionScope") }, [
        ui.settingsRow(
          {
            key: "row-tools",
            id: "history-fts-tools",
            title: t("includeToolsTitle"),
            description: t("includeToolsDesc"),
          },
          ui.switch({
            key: "sw-tools",
            checked: !!s.includeTools,
            disabled: state.busy,
            onChange: (ev) => void applySetting({ includeTools: !!ev.checked }),
          }),
        ),
        ui.settingsRow(
          {
            key: "row-reasoning",
            id: "history-fts-reasoning",
            title: t("includeReasoningTitle"),
            description: t("includeReasoningDesc"),
          },
          ui.switch({
            key: "sw-reasoning",
            checked: !!s.includeReasoning,
            disabled: state.busy,
            onChange: (ev) => void applySetting({ includeReasoning: !!ev.checked }),
          }),
        ),
        ui.settingsRow(
          {
            key: "row-maxpart",
            id: "history-fts-maxpart",
            title: t("maxPartTitle"),
            description: t("maxPartDesc"),
          },
          ui.select({
            key: "sel-maxpart",
            value: String(s.maxPartChars),
            disabled: state.busy,
            options: [
              { value: "8192", label: "8 KB" },
              { value: "32768", label: "32 KB" },
              { value: "65536", label: "64 KB" },
              { value: "131072", label: "128 KB" },
            ],
            onChange: (ev) => void applySetting({ maxPartChars: Number(ev.value) }),
          }),
        ),
        ui.settingsRow(
          {
            key: "row-autosync",
            id: "history-fts-autosync",
            title: t("autoSyncTitle"),
            description: t("autoSyncDesc"),
          },
          ui.switch({
            key: "sw-autosync",
            checked: !!s.autoSync,
            disabled: state.busy,
            onChange: (ev) => void applySetting({ autoSync: !!ev.checked }),
          }),
        ),
      ]),

      ui.settingsList({ key: "defaults-list", title: t("sectionDefaults") }, [
        ui.settingsRow(
          {
            key: "row-allproj",
            id: "history-fts-defaultscope",
            title: t("defaultScopeTitle"),
            description: t("defaultScopeDesc"),
          },
          ui.select({
            key: "sel-defaultscope",
            value: s.defaultScope || "all",
            disabled: state.busy,
            options: [
              { value: "all", label: t("scopeAll") },
              { value: "project", label: t("scopeProject") },
              { value: "session", label: t("scopeSession") },
            ],
            onChange: (ev) =>
              void applySetting({
                defaultScope: ev.value,
                searchAllProjectsByDefault: ev.value === "all",
              }),
          }),
        ),
        ui.settingsRow(
          {
            key: "row-limit",
            id: "history-fts-limit",
            title: t("limitTitle"),
            description: t("limitDesc"),
          },
          ui.select({
            key: "sel-limit",
            value: String(s.defaultLimit),
            disabled: state.busy,
            options: [
              { value: "15", label: "15" },
              { value: "30", label: "30" },
              { value: "50", label: "50" },
              { value: "100", label: "100" },
            ],
            onChange: (ev) => void applySetting({ defaultLimit: Number(ev.value) }),
          }),
        ),
        ui.settingsRow(
          {
            key: "row-snippet",
            id: "history-fts-snippet",
            title: t("snippetTitle"),
            description: t("snippetDesc"),
          },
          ui.select({
            key: "sel-snippet",
            value: String(s.snippetChars),
            disabled: state.busy,
            options: [
              { value: "100", label: "100" },
              { value: "160", label: "160" },
              { value: "240", label: "240" },
              { value: "320", label: "320" },
            ],
            onChange: (ev) => void applySetting({ snippetChars: Number(ev.value) }),
          }),
        ),
      ]),
    ]);
  }

  ctx.AddSettingsPage({
    id: SETTINGS_PAGE_ID,
    icon: "magnifying-glass",
    title: t("pageTitle"),
    description: t("pageDescription"),
    render: (view) => {
      const ver = [changed.Version(), state.busy ? 1 : 0, state.statsLoading ? 1 : 0].join(":");
      return view.Memo("history-fts-settings", ver, renderSettingsPage);
    },
    renderActions: () =>
      ui.iconButton({
        key: "settings-refresh",
        icon: "refresh",
        label: t("syncNow"),
        variant: "ghost",
        disabled: state.busy,
        onPress: () => void triggerSync(false),
      }),
  });

  // --- Commands & Native Shortcut Override -----------------------------------------------------

  registerSearchCommand(initialReplaceShortcut);

  ctx.AddCommand({
    id: "panel",
    title: t("cmdPanel"),
    description: t("cmdPanelDesc"),
    keywords: "history panel side поиск панель",
    group: "History",
    run: () => Layout.OpenPanel(PANEL_ID),
  });

  ctx.AddCommand({
    id: "settings",
    title: t("cmdSettings"),
    description: t("cmdSettingsDesc"),
    keywords: "history settings fts index rebuild настройки поиска индекс",
    group: "History",
    slash: { name: "history-settings", arguments: false },
    run: () => Layout.OpenSettings(SETTINGS_PAGE_ID),
  });
});
