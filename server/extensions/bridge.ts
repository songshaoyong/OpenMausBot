// One paired Chrome extension per link. The harness speaks CDP-shaped commands over this and reads tab
// snapshots, page events and the person's takeover decisions back; nothing here knows about WebSockets.

export interface ExtensionBrowserInfo {
  product?: string;
  version?: string;
  userAgent?: string;
}

export interface ExtensionTab {
  tabId: number;
  windowId: number;
  title: string;
  url: string;
  active: boolean;
  favIconUrl?: string;
  owner?: "person" | "bot";
}

export type ExtensionOverlayAction = "take-control" | "hand-back" | "revoke";

export type ExtensionClientMessage =
  | { type: "hello"; protocol: 1; browser?: ExtensionBrowserInfo; tabs: ExtensionTab[] }
  | { type: "tabs"; tabs: ExtensionTab[] }
  | { type: "tab.updated"; tab: ExtensionTab }
  | { type: "tab.removed"; tabId: number }
  | { type: "detached"; tabId: number; reason: string }
  | { type: "result"; id: number; result?: unknown }
  | { type: "error"; id: number; message: string }
  | { type: "event"; tabId: number; method: string; params?: Record<string, unknown> }
  | { type: "overlay"; tabId: number; action: ExtensionOverlayAction };

export type ExtensionCommand =
  | { type: "cdp"; tabId: number; method: string; params?: Record<string, unknown> }
  | { type: "tabs.create"; url?: string; active?: boolean; windowId?: number; grouped?: boolean }
  | { type: "tabs.close"; tabId: number }
  | { type: "tabs.activate"; tabId: number }
  | { type: "ping" };

export type ExtensionServerMessage = ExtensionCommand & { id: number };

export interface ExtensionSocket {
  send(text: string): void;
  close(): void;
}

export interface ExtensionSnapshot {
  id: string;
  sessionId: string;
  connectedAt: number;
  lastSeenAt: number;
  protocol: number | null;
  browser: ExtensionBrowserInfo | null;
  tabs: ExtensionTab[];
}

export interface ExtensionConnectionOptions {
  id?: string;
  sessionId: string;
  now?: () => number;
  commandTimeoutMs?: number;
  maxMessageBytes?: number;
  log?: (line: string) => void;
}

export class ExtensionClosedError extends Error {
  constructor(message = "The browser extension disconnected.") {
    super(message);
    this.name = "ExtensionClosedError";
  }
}

export class ExtensionCommandError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ExtensionCommandError";
  }
}

interface Pending {
  method: string;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

const DEFAULT_COMMAND_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_MESSAGE_BYTES = 8 * 1024 * 1024;

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

function parseTab(value: unknown): ExtensionTab | null {
  if (!isRecord(value)) return null;
  const { tabId, windowId, title, url, active, favIconUrl, owner } = value;
  if (!Number.isSafeInteger(tabId) || (tabId as number) < 0) return null;
  if (!Number.isSafeInteger(windowId) || (windowId as number) < 0) return null;
  if (typeof url !== "string" || typeof title !== "string") return null;
  if (typeof active !== "boolean") return null;
  const tab: ExtensionTab = { tabId: tabId as number, windowId: windowId as number, title, url, active };
  if (typeof favIconUrl === "string" && favIconUrl.length > 0) tab.favIconUrl = favIconUrl.slice(0, 2048);
  if (owner === "person" || owner === "bot") tab.owner = owner;
  return tab;
}

function parseTabs(value: unknown): ExtensionTab[] | null {
  if (!Array.isArray(value) || value.length > 200) return null;
  const tabs: ExtensionTab[] = [];
  const seen = new Set<number>();
  for (const entry of value) {
    const tab = parseTab(entry);
    if (!tab || seen.has(tab.tabId)) continue;
    seen.add(tab.tabId);
    tabs.push(tab);
  }
  return tabs;
}

export class ExtensionConnection {
  readonly id: string;
  readonly sessionId: string;
  readonly connectedAt: number;
  readonly #socket: ExtensionSocket;
  readonly #now: () => number;
  readonly #commandTimeoutMs: number;
  readonly #maxMessageBytes: number;
  readonly #log: (line: string) => void;
  readonly #tabs = new Map<number, ExtensionTab>();
  readonly #pending = new Map<number, Pending>();
  browser: ExtensionBrowserInfo | null = null;
  protocol: number | null = null;
  lastSeenAt: number;
  #nextId = 1;
  #closed = false;
  #onTabsListener: ((connection: ExtensionConnection, tabs: ExtensionTab[]) => void) | null = null;

  constructor(socket: ExtensionSocket, options: ExtensionConnectionOptions) {
    this.id = options.id ?? `ext_${Math.random().toString(36).slice(2, 10)}`;
    this.sessionId = options.sessionId;
    this.#socket = socket;
    this.#now = options.now ?? Date.now;
    this.#commandTimeoutMs = options.commandTimeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS;
    this.#maxMessageBytes = options.maxMessageBytes ?? DEFAULT_MAX_MESSAGE_BYTES;
    this.#log = options.log ?? (() => {});
    this.connectedAt = this.#now();
    this.lastSeenAt = this.connectedAt;
  }

  setTabsListener(listener: ((connection: ExtensionConnection, tabs: ExtensionTab[]) => void) | null): void {
    this.#onTabsListener = listener;
  }

  get closed(): boolean {
    return this.#closed;
  }

  get tabs(): ExtensionTab[] {
    return [...this.#tabs.values()];
  }

  tab(tabId: number): ExtensionTab | null {
    return this.#tabs.get(tabId) ?? null;
  }

  snapshot(): ExtensionSnapshot {
    return {
      id: this.id,
      sessionId: this.sessionId,
      connectedAt: this.connectedAt,
      lastSeenAt: this.lastSeenAt,
      protocol: this.protocol,
      browser: this.browser ? { ...this.browser } : null,
      tabs: this.tabs.map((tab) => ({ ...tab })),
    };
  }

  /** Feeds one wire message from the extension. Bad frames are dropped and logged, never thrown. */
  receive(text: string): void {
    if (this.#closed) return;
    if (text.length > this.#maxMessageBytes) {
      this.#log(`extension ${this.id}: dropped a ${text.length}-byte message`);
      return;
    }
    let message: unknown;
    try {
      message = JSON.parse(text);
    } catch {
      this.#log(`extension ${this.id}: ignored a non-JSON message`);
      return;
    }
    if (!isRecord(message) || typeof message.type !== "string") return;
    this.lastSeenAt = this.#now();
    switch (message.type) {
      case "hello": {
        if (message.protocol !== 1) {
          this.#log(`extension ${this.id}: unsupported protocol ${String(message.protocol)}`);
          this.close("unsupported protocol");
          return;
        }
        this.protocol = 1;
        const browser = isRecord(message.browser) ? message.browser : null;
        this.browser = browser ? {
          ...(typeof browser.product === "string" ? { product: browser.product.slice(0, 120) } : {}),
          ...(typeof browser.version === "string" ? { version: browser.version.slice(0, 40) } : {}),
          ...(typeof browser.userAgent === "string" ? { userAgent: browser.userAgent.slice(0, 512) } : {}),
        } : null;
        const tabs = parseTabs(message.tabs);
        if (tabs) this.#replaceTabs(tabs);
        return;
      }
      case "tabs": {
        const tabs = parseTabs(message.tabs);
        if (tabs) this.#replaceTabs(tabs);
        return;
      }
      case "tab.updated": {
        const tab = parseTab(message.tab);
        if (!tab) return;
        const changed = this.#tabs.get(tab.tabId) ?? null;
        this.#tabs.set(tab.tabId, tab);
        this.#tabsChanged(changed ? [tab] : [tab]);
        return;
      }
      case "tab.removed": {
        if (!Number.isSafeInteger(message.tabId)) return;
        if (this.#tabs.delete(message.tabId as number)) this.#tabsChanged([]);
        return;
      }
      case "result": {
        if (!Number.isSafeInteger(message.id)) return;
        this.#settle(message.id as number, true, message.result);
        return;
      }
      case "error": {
        if (!Number.isSafeInteger(message.id)) return;
        const text = typeof message.message === "string" && message.message.trim() ? message.message.slice(0, 4000) : "The browser extension refused the call.";
        this.#settle(message.id as number, false, text);
        return;
      }
      case "detached": {
        return;
      }
      default:
        return;
    }
  }

  #replaceTabs(tabs: ExtensionTab[]): void {
    this.#tabs.clear();
    for (const tab of tabs) this.#tabs.set(tab.tabId, tab);
    this.#tabsChanged(tabs);
  }

  #tabsChanged(updated: ExtensionTab[]): void {
    try {
      this.#onTabsListener?.(this, updated);
    } catch (error) {
      this.#log(`extension ${this.id}: tabs listener failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  #settle(id: number, ok: boolean, value: unknown): void {
    const pending = this.#pending.get(id);
    if (!pending) return;
    this.#pending.delete(id);
    clearTimeout(pending.timer);
    if (ok) pending.resolve(value);
    else pending.reject(new ExtensionCommandError(typeof value === "string" ? value : "The browser extension refused the call."));
  }

  command<T = unknown>(message: ExtensionCommand, timeoutMs = this.#commandTimeoutMs): Promise<T> {
    if (this.#closed) return Promise.reject(new ExtensionClosedError());
    const id = this.#nextId++;
    const label = message.type === "cdp" ? `${message.type} ${message.method}` : message.type;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(new ExtensionCommandError(`The browser extension did not answer ${label} within ${timeoutMs} ms.`));
      }, timeoutMs);
      this.#pending.set(id, { method: label, resolve: resolve as (value: unknown) => void, reject, timer });
      try {
        this.#socket.send(JSON.stringify({ ...message, id } satisfies ExtensionServerMessage));
      } catch (error) {
        this.#pending.delete(id);
        clearTimeout(timer);
        reject(new ExtensionClosedError(error instanceof Error ? error.message : String(error)));
      }
    });
  }

  /** Closes the link once; pending commands fail and the bridge hears about it through its close listener. */
  close(reason = "closed by the server"): void {
    if (this.#closed) return;
    this.#closed = true;
    for (const [id, pending] of this.#pending) {
      this.#pending.delete(id);
      clearTimeout(pending.timer);
      pending.reject(new ExtensionClosedError(`The browser extension disconnected (${reason}).`));
    }
    try {
      this.#socket.close();
    } catch {}
  }
}

export interface ExtensionBridgeOptions {
  now?: () => number;
  commandTimeoutMs?: number;
  log?: (line: string) => void;
}

export interface ExtensionTabsListener {
  (connection: ExtensionConnection, tabs: ExtensionTab[]): void;
}

export class ExtensionBridge {
  readonly #now: () => number;
  readonly #commandTimeoutMs: number;
  readonly #log: (line: string) => void;
  readonly #connections = new Map<string, ExtensionConnection>();
  readonly #changeListeners = new Set<() => void>();
  readonly #tabsListeners = new Set<ExtensionTabsListener>();
  readonly #eventListeners = new Set<(connection: ExtensionConnection, tabId: number, method: string, params: Record<string, unknown>) => void>();
  readonly #overlayListeners = new Set<(connection: ExtensionConnection, tabId: number, action: ExtensionOverlayAction) => void>();
  readonly #detachListeners = new Set<(connection: ExtensionConnection, tabId: number, reason: string) => void>();
  #nextId = 1;

  constructor(options: ExtensionBridgeOptions = {}) {
    this.#now = options.now ?? Date.now;
    this.#commandTimeoutMs = options.commandTimeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS;
    this.#log = options.log ?? (() => {});
  }

  /** Registers a freshly upgraded socket as a new extension connection. */
  attach(sessionId: string, socket: ExtensionSocket): ExtensionConnection {
    const connection = new ExtensionConnection(socket, {
      id: `ext_${this.#nextId++}`,
      sessionId,
      now: this.#now,
      commandTimeoutMs: this.#commandTimeoutMs,
      log: this.#log,
    });
    this.#connections.set(connection.id, connection);
    connection.setTabsListener((source, tabs) => {
      for (const listener of this.#tabsListeners) {
        try { listener(source, tabs); } catch {}
      }
    });
    return connection;
  }

  /** Feeds one frame into `connection`; events reach listeners and close removes the connection. */
  receive(connection: ExtensionConnection, text: string): void {
    if (connection.closed) return;
    let parsed: unknown;
    try { parsed = JSON.parse(text); } catch { parsed = null; }
    if (isRecord(parsed) && parsed.type === "event" && Number.isSafeInteger(parsed.tabId) && typeof parsed.method === "string") {
      const params = isRecord(parsed.params) ? parsed.params : {};
      for (const listener of this.#eventListeners) {
        try { listener(connection, parsed.tabId as number, parsed.method, params); } catch {}
      }
      return;
    }
    if (isRecord(parsed) && parsed.type === "overlay" && Number.isSafeInteger(parsed.tabId) && (parsed.action === "take-control" || parsed.action === "hand-back" || parsed.action === "revoke")) {
      for (const listener of this.#overlayListeners) {
        try { listener(connection, parsed.tabId as number, parsed.action); } catch {}
      }
      return;
    }
    if (isRecord(parsed) && parsed.type === "detached" && Number.isSafeInteger(parsed.tabId)) {
      const reason = typeof parsed.reason === "string" ? parsed.reason.slice(0, 200) : "detached";
      for (const listener of this.#detachListeners) {
        try { listener(connection, parsed.tabId as number, reason); } catch {}
      }
      return;
    }
    connection.receive(text);
  }

  disconnect(connection: ExtensionConnection, reason = "socket closed"): void {
    if (!this.#connections.has(connection.id)) return;
    connection.close(reason);
    this.#connections.delete(connection.id);
    for (const listener of this.#changeListeners) {
      try { listener(); } catch {}
    }
  }

  connections(): ExtensionConnection[] {
    return [...this.#connections.values()];
  }

  connection(id: string): ExtensionConnection | null {
    return this.#connections.get(id) ?? null;
  }

  first(): ExtensionConnection | null {
    for (const connection of this.#connections.values()) return connection;
    return null;
  }

  snapshots(): ExtensionSnapshot[] {
    return this.connections().map((connection) => connection.snapshot());
  }

  latest(): ExtensionConnection | null {
    let newest: ExtensionConnection | null = null;
    for (const connection of this.#connections.values()) {
      if (!newest || connection.connectedAt >= newest.connectedAt) newest = connection;
    }
    return newest;
  }

  onTabs(listener: ExtensionTabsListener): () => void {
    this.#tabsListeners.add(listener);
    return () => this.#tabsListeners.delete(listener);
  }

  onEvent(listener: (connection: ExtensionConnection, tabId: number, method: string, params: Record<string, unknown>) => void): () => void {
    this.#eventListeners.add(listener);
    return () => this.#eventListeners.delete(listener);
  }

  onOverlay(listener: (connection: ExtensionConnection, tabId: number, action: ExtensionOverlayAction) => void): () => void {
    this.#overlayListeners.add(listener);
    return () => this.#overlayListeners.delete(listener);
  }

  onDetach(listener: (connection: ExtensionConnection, tabId: number, reason: string) => void): () => void {
    this.#detachListeners.add(listener);
    return () => this.#detachListeners.delete(listener);
  }

  onConnections(listener: () => void): () => void {
    this.#changeListeners.add(listener);
    return () => this.#changeListeners.delete(listener);
  }

  closeForOwner(sessionId: string): void {
    for (const connection of this.connections()) {
      if (connection.sessionId === sessionId) this.disconnect(connection, "the session ended");
    }
  }

  closeAll(): void {
    for (const connection of this.connections()) this.disconnect(connection, "the server stopped");
  }
}
