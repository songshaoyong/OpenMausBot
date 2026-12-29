const PROTOCOL = 1;
const DEFAULT_SERVER_URL = "http://127.0.0.1:5199";
const GROUP_TITLE = "MausBot";
const GROUP_COLOR = "blue";
const STORAGE = {
  serverUrl: "mausbot.serverUrl",
  token: "mausbot.token",
  session: "mausbot.session",
  environment: "mausbot.environment",
  groups: "mausbot.groups",
  grants: "mausbot.grants",
};
const ALARM_KEEPALIVE = "mausbot-keepalive";
const EXTENSION_SESSION_PATH = "/api/extension/session";
const SESSION_COOKIE_PREFIX = "omb_session_";
const PANEL_PORT = "mausbot-panel";
const HEARTBEAT_MS = 20_000;
const RETRY_MIN_MS = 1_000;
const RETRY_MAX_MS = 30_000;

/** @type {{ serverUrl: string, token: string | null, session: unknown, environment: unknown }} */
const config = { serverUrl: DEFAULT_SERVER_URL, token: null, session: null, environment: null };
/** Tab id to its grant record; `tab` is the last snapshot of the browser tab. */
const grants = new Map();
/** windowId (string in JSON) to the active tab shown in that window. */
const activeTabs = {};
/** windowId to the MausBot tab group in that window. */
let groupIds = {};
const panelPorts = new Set();
const portWindows = new Map();
let currentSocket = null;
let heartbeatTimer = null;
let retryTimer = null;
let retryAttempt = 0;
let linkState = "disconnected";
let linkError = null;
let autoDiscovery = { state: "idle", error: null };
let suppressAutoDiscovery = false;

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

function normalizeServerUrl(raw) {
  let text = String(raw ?? "").trim();
  if (!text) throw new Error("请输入 OpenMausBot 地址。");
  if (!/^[a-z][\w+.-]*:\/\//i.test(text)) text = `http://${text}`;
  let url;
  try {
    url = new URL(text);
  } catch {
    throw new Error("OpenMausBot 地址无效。");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("OpenMausBot 地址必须以 http:// 或 https:// 开头。");
  const path = url.pathname.replace(/\/+$/, "");
  return `${url.origin}${path === "/" ? "" : path}`;
}

/**
 * Whether a tab may be handed to a bot. Chrome's own pages, the Web Store and PDF viewers
 * cannot be scripted or debugged by an extension, so they are refused before the grant.
 */
function isGrantableUrl(rawUrl) {
  let url;
  try {
    url = new URL(rawUrl);
  } catch {
    return false;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return false;
  const host = url.hostname.toLowerCase();
  if (host === "chromewebstore.google.com") return false;
  if (host === "chrome.google.com" && url.pathname.startsWith("/webstore")) return false;
  if (url.pathname.toLowerCase().endsWith(".pdf")) return false;
  return true;
}

function publicTab(tab, owner) {
  const url = tab.url || tab.pendingUrl || "";
  const info = {
    tabId: tab.id,
    windowId: tab.windowId,
    title: tab.title || url || "新标签页",
    url,
    active: Boolean(tab.active),
  };
  if (tab.favIconUrl) info.favIconUrl = tab.favIconUrl;
  if (owner) info.owner = owner;
  return info;
}

function activeTabInfo(tab) {
  const url = tab.url || tab.pendingUrl || "";
  return {
    tabId: tab.id,
    windowId: tab.windowId,
    title: tab.title || url || "新标签页",
    url,
    ...(tab.favIconUrl ? { favIconUrl: tab.favIconUrl } : {}),
    granted: grants.has(tab.id),
    restricted: !isGrantableUrl(url),
  };
}

function buildState() {
  return {
    version: chrome.runtime.getManifest().version,
    serverUrl: config.serverUrl,
    token: config.token,
    paired: Boolean(config.token),
    session: config.session,
    environment: config.environment,
    link: linkState,
    linkError: linkError,
    autoDiscovery: { ...autoDiscovery },
    grants: [...grants.values()].map((grant) => ({ ...grant.tab, owner: grant.owner, attached: grant.attached })),
    activeTabs: { ...activeTabs },
  };
}

function broadcast() {
  const state = buildState();
  for (const port of panelPorts) {
    try { port.postMessage({ type: "state", state }); } catch {}
  }
}

function sendState(port) {
  try { port.postMessage({ type: "state", state: buildState() }); } catch {}
}

async function sendServer(message) {
  if (!currentSocket || currentSocket.readyState !== WebSocket.OPEN) return false;
  try {
    currentSocket.send(JSON.stringify(message));
    return true;
  } catch {
    return false;
  }
}

function reply(id, result) {
  return sendServer({ type: "result", id, result });
}

function replyError(id, message) {
  return sendServer({ type: "error", id, message: String(message).slice(0, 4_000) });
}

async function persistGrants() {
  const stored = [...grants.values()].map((grant) => ({ tabId: grant.tabId, windowId: grant.windowId, owner: grant.owner, groupId: grant.groupId, tab: grant.tab }));
  try {
    await chrome.storage.session.set({ [STORAGE.grants]: stored });
  } catch {}
}

async function persistGroups() {
  try {
    await chrome.storage.local.set({ [STORAGE.groups]: groupIds });
  } catch {}
}

async function saveConfig() {
  try {
    await chrome.storage.local.set({
      [STORAGE.serverUrl]: config.serverUrl,
      [STORAGE.token]: config.token,
      [STORAGE.session]: config.session,
      [STORAGE.environment]: config.environment,
    });
  } catch {}
}

async function tabsSnapshot() {
  const result = [];
  for (const grant of Array.from(grants.values())) {
    try {
      const tab = await chrome.tabs.get(grant.tabId);
      grant.tab = publicTab(tab, grant.owner);
      grant.windowId = tab.windowId;
      result.push(grant.tab);
    } catch {
      grants.delete(grant.tabId);
    }
  }
  if (result.length === 0) grants.clear();
  return result;
}

async function sendHello() {
  const tabs = await tabsSnapshot();
  await sendServer({
    type: "hello",
    protocol: PROTOCOL,
    browser: {
      product: "Chrome",
      version: (/\bChrome\/([\d.]+)/.exec(navigator.userAgent) ?? [])[1] ?? "",
      userAgent: navigator.userAgent,
    },
    tabs,
  });
}

async function sendTabs() {
  const tabs = await tabsSnapshot();
  await sendServer({ type: "tabs", tabs });
}

async function refreshActiveTab(windowId) {
  if (!Number.isInteger(windowId)) return;
  try {
    const [tab] = await chrome.tabs.query({ active: true, windowId });
    if (tab) activeTabs[windowId] = activeTabInfo(tab);
    else delete activeTabs[windowId];
  } catch {
    delete activeTabs[windowId];
  }
}

async function refreshKnownWindows() {
  const windows = new Set(Object.keys(activeTabs).map(Number));
  for (const windowId of portWindows.values()) if (Number.isInteger(windowId)) windows.add(windowId);
  for (const grant of grants.values()) windows.add(grant.windowId);
  await Promise.all([...windows].map((windowId) => refreshActiveTab(windowId)));
}

async function ensureGroup(windowId, tab) {
  const stored = groupIds[windowId];
  if (stored != null) {
    try {
      const group = await chrome.tabGroups.get(stored);
      if (group.windowId === windowId) {
        if (tab.groupId !== stored) await chrome.tabs.group({ tabIds: [tab.id], groupId: stored });
        await chrome.tabGroups.update(stored, { title: GROUP_TITLE, color: GROUP_COLOR });
        return stored;
      }
    } catch {}
    delete groupIds[windowId];
  }
  let groupId;
  if (tab.groupId >= 0) {
    groupId = tab.groupId;
  } else {
    groupId = await chrome.tabs.group({ tabIds: [tab.id], createProperties: { windowId } });
  }
  await chrome.tabGroups.update(groupId, { title: GROUP_TITLE, color: GROUP_COLOR });
  groupIds[windowId] = groupId;
  void persistGroups();
  return groupId;
}

async function injectOverlay(tabId, state) {
  try {
    await chrome.scripting.executeScript({ target: { tabId }, files: ["overlay.js"], injectImmediately: true });
  } catch {}
  try {
    await chrome.tabs.sendMessage(tabId, { type: "mausbot.overlay", state });
  } catch {}
}

async function grantTab(tabId, owner) {
  if (!Number.isInteger(tabId)) throw new Error("找不到这个标签页。");
  if (grants.has(tabId)) return;
  const tab = await chrome.tabs.get(tabId);
  const url = tab.url || tab.pendingUrl || "";
  if (!isGrantableUrl(url)) throw new Error("MausBot 不能使用此页面（Chrome 内置页面、扩展商店或 PDF 阅读器）。");
  const grant = { tabId, windowId: tab.windowId, owner, attached: false, groupId: null, tab: publicTab(tab, owner), grantedAt: Date.now() };
  grants.set(tabId, grant);
  try {
    grant.groupId = await ensureGroup(tab.windowId, tab);
  } catch {}
  await persistGrants();
  await injectOverlay(tabId, "granted");
  await refreshActiveTab(tab.windowId);
  await sendTabs();
  broadcast();
}

async function revokeGrant(tabId, options = {}) {
  const grant = grants.get(tabId);
  if (!grant) return;
  grants.delete(tabId);
  if (grant.attached) {
    try { await chrome.debugger.detach({ tabId }); } catch {}
  }
  try { await chrome.tabs.sendMessage(tabId, { type: "mausbot.overlay", state: "hidden" }); } catch {}
  try {
    const tab = await chrome.tabs.get(tabId);
    if (tab.groupId >= 0) await chrome.tabs.ungroup([tabId]);
  } catch {}
  await persistGrants();
  if (!options.silent) await sendServer({ type: "tab.removed", tabId });
  await refreshActiveTab(grant.windowId);
  broadcast();
}

async function revokeAll(reason) {
  for (const tabId of Array.from(grants.keys())) await revokeGrant(tabId, { silent: true, reason });
}

async function ensureAttached(grant) {
  if (grant.attached) return;
  try {
    await chrome.debugger.attach({ tabId: grant.tabId }, "1.3");
    grant.attached = true;
  } catch (error) {
    const message = errorMessage(error);
    if (/already attached/i.test(message)) {
      grant.attached = true;
      return;
    }
    throw new Error(`无法连接此标签页（请关闭该页面的开发者工具后重试）：${message}`);
  }
}

async function handleCdp(message) {
  const { id, tabId, method } = message;
  const grant = grants.get(tabId);
  if (!grant) return replyError(id, "MausBot 没有这个标签页的权限。");
  if (typeof method !== "string" || !method) return replyError(id, "缺少 CDP 方法名。");
  try {
    await ensureAttached(grant);
    const result = await chrome.debugger.sendCommand({ tabId }, method, message.params ?? {});
    await reply(id, result ?? {});
  } catch (error) {
    await replyError(id, errorMessage(error));
  }
}

async function handleCreateTab(message) {
  const { id } = message;
  try {
    const active = message.active !== false;
    const create = { url: typeof message.url === "string" && message.url ? message.url : "about:blank", active };
    if (Number.isInteger(message.windowId)) create.windowId = message.windowId;
    const tab = await chrome.tabs.create(create);
    if (tab.id == null) throw new Error("浏览器没有返回新标签页。");
    await grantTab(tab.id, "bot");
    const current = await chrome.tabs.get(tab.id).catch(() => tab);
    await reply(id, publicTab(current, "bot"));
  } catch (error) {
    await replyError(id, errorMessage(error));
  }
}

async function handleCloseTab(message) {
  const { id, tabId } = message;
  try {
    if (!grants.has(tabId)) throw new Error("MausBot 没有这个标签页的权限。");
    await revokeGrant(tabId, { silent: true });
    await chrome.tabs.remove(tabId);
    await reply(id, { closed: true });
  } catch (error) {
    await replyError(id, errorMessage(error));
  }
}

async function handleActivateTab(message) {
  const { id, tabId } = message;
  try {
    if (!grants.has(tabId)) throw new Error("MausBot 没有这个标签页的权限。");
    const tab = await chrome.tabs.update(tabId, { active: true });
    if (tab.windowId != null) {
      try { await chrome.windows.update(tab.windowId, { focused: true }); } catch {}
      await refreshActiveTab(tab.windowId);
      broadcast();
    }
    await reply(id, { active: true });
  } catch (error) {
    await replyError(id, errorMessage(error));
  }
}

async function handleServerMessage(raw) {
  let message;
  try {
    message = JSON.parse(raw);
  } catch {
    return;
  }
  if (!message || typeof message !== "object") return;
  switch (message.type) {
    case "cdp":
      await handleCdp(message);
      return;
    case "tabs.create":
      await handleCreateTab(message);
      return;
    case "tabs.close":
      await handleCloseTab(message);
      return;
    case "tabs.activate":
      await handleActivateTab(message);
      return;
    case "ping":
      await reply(message.id, { pong: true });
      return;
    default:
      return;
  }
}

async function mintTicket() {
  const response = await fetch(`${config.serverUrl}/api/auth/stream-ticket`, {
    method: "POST",
    headers: { authorization: `Bearer ${config.token}`, "content-type": "application/json" },
    body: "{}",
    credentials: "omit",
  });
  if (response.status === 401 || response.status === 403) {
    const error = new Error("配对已失效，请退出后重新配对。");
    error.fatal = true;
    throw error;
  }
  const body = await response.json().catch(() => ({}));
  if (!response.ok || typeof body.ticket !== "string") throw new Error(typeof body.error === "string" ? body.error : `服务器返回 ${response.status}`);
  return body.ticket;
}

function socketUrl(serverUrl, ticket) {
  const url = new URL(serverUrl);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  url.pathname = `${url.pathname.replace(/\/+$/, "")}/api/extension/link`;
  url.search = `?ticket=${encodeURIComponent(ticket)}`;
  url.hash = "";
  return url.toString();
}

function stopHeartbeat() {
  if (heartbeatTimer !== null) {
    clearInterval(heartbeatTimer);
    heartbeatTimer = null;
  }
}

function startHeartbeat() {
  stopHeartbeat();
  heartbeatTimer = setInterval(() => {
    if (currentSocket && currentSocket.readyState === WebSocket.OPEN) {
      try { currentSocket.send(JSON.stringify({ type: "ping", id: 0 })); } catch {}
    }
  }, HEARTBEAT_MS);
}

function scheduleReconnect() {
  if (!config.token) return;
  if (retryTimer !== null) return;
  const delay = Math.min(RETRY_MAX_MS, RETRY_MIN_MS * 2 ** Math.min(retryAttempt, 6));
  retryAttempt += 1;
  retryTimer = setTimeout(() => {
    retryTimer = null;
    void connectLink();
  }, delay);
}

async function stopLink(reason) {
  if (retryTimer !== null) {
    clearTimeout(retryTimer);
    retryTimer = null;
  }
  stopHeartbeat();
  const socket = currentSocket;
  currentSocket = null;
  if (socket) {
    try { socket.close(1000, reason); } catch {}
  }
  linkState = "disconnected";
}


function cookieDomainMatches(originHost, cookieDomain) {
  const host = originHost.toLowerCase();
  const domain = String(cookieDomain ?? "").replace(/^\./, "").toLowerCase();
  if (!domain) return false;
  if (host === domain) return true;
  if (domain.endsWith(`.${host}`) || host.endsWith(`.${domain}`)) return true;
  const loopback = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);
  return loopback.has(host) && loopback.has(domain);
}

function cookieTokenForOrigin(origin, cookies) {
  let host;
  try { host = new URL(origin).hostname; } catch { return null; }
  for (const cookie of cookies) {
    if (!cookie || typeof cookie.name !== "string" || !cookie.name.startsWith(SESSION_COOKIE_PREFIX)) continue;
    if (cookieDomainMatches(host, cookie.domain) && typeof cookie.value === "string" && cookie.value) return cookie.value;
  }
  return null;
}

function candidateOrigins(cookies, activeOrigin) {
  const origins = new Set();
  const add = (origin) => { if (origin) origins.add(origin); };
  if (activeOrigin) add(activeOrigin);
  try { add(new URL(config.serverUrl).origin); } catch {}
  for (const cookie of cookies) {
    const domain = String(cookie?.domain ?? "").replace(/^\./, "").toLowerCase();
    if (!domain) continue;
    const match = /^omb_session_(\d+)_/.exec(String(cookie.name ?? ""));
    const cookiePort = match ? Number(match[1]) : null;
    const host = domain.includes(":") && !domain.startsWith("[") ? `[${domain}]` : domain;
    const local = domain === "localhost" || domain === "127.0.0.1" || domain === "::1" || domain === "[::1]" || domain.startsWith("10.") || domain.startsWith("192.168.") || /^172\.(1[6-9]|2\d|3[01])\./.test(domain);
    if (local) {
      for (const port of new Set([cookiePort, 5199, 8799, 80].filter((value) => Number.isInteger(value) && value > 0))) {
        add(port === 80 ? `http://${host}` : `http://${host}:${port}`);
      }
    } else {
      add(`https://${domain}`);
      if (cookiePort && cookiePort !== 443) add(`https://${domain}:${cookiePort}`);
    }
  }
  for (const fallback of [DEFAULT_SERVER_URL, "http://127.0.0.1:8799", "http://localhost:5199", "http://localhost:8799"]) add(fallback);
  return [...origins];
}

async function isOpenMausBotApi(origin) {
  try {
    const response = await fetch(`${origin}/api/health`, { credentials: "omit", cache: "no-store", signal: AbortSignal.timeout(2500) });
    if (!response.ok) return false;
    const body = await response.json().catch(() => null);
    return Boolean(body && body.app === "openmausbot");
  } catch {
    return false;
  }
}

async function servesOpenMausBotUi(origin) {
  try {
    const response = await fetch(`${origin}/?surface=chrome_extension`, { credentials: "omit", cache: "no-store", signal: AbortSignal.timeout(2500) });
    if (!response.ok) return false;
    const type = String(response.headers.get("content-type") ?? "");
    if (!type.includes("text/html")) return false;
    const html = await response.text();
    return html.includes("id=\"root\"") || html.includes("/src/main.tsx") || html.includes("/assets/index-");
  } catch {
    return false;
  }
}

async function exchangeBrowserSession(origin, cookieToken) {
  try {
    const response = await fetch(`${origin}${EXTENSION_SESSION_PATH}`, {
      method: "POST",
      headers: { authorization: `Bearer ${cookieToken}`, "content-type": "application/json" },
      body: JSON.stringify({ label: "Chrome 扩展" }),
      credentials: "omit",
      signal: AbortSignal.timeout(6000),
    });
    if (!response.ok) return null;
    const body = await response.json().catch(() => null);
    if (!body || typeof body.token !== "string") return null;
    return { token: body.token, session: body.session ?? null };
  } catch {
    return null;
  }
}

async function discoverServer() {
  let cookies = [];
  try { cookies = await chrome.cookies.getAll({}); } catch {}
  let activeOrigin = null;
  try {
    const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    if (tab && typeof tab.url === "string" && /^https?:\/\//i.test(tab.url)) activeOrigin = new URL(tab.url).origin;
  } catch {}
  let discoveredUrl = null;
  for (const origin of candidateOrigins(cookies, activeOrigin)) {
    if (!(await isOpenMausBotApi(origin))) continue;
    if (!(await servesOpenMausBotUi(origin))) continue;
    if (!discoveredUrl) discoveredUrl = origin;
    const token = cookieTokenForOrigin(origin, cookies);
    if (!token) continue;
    const exchanged = await exchangeBrowserSession(origin, token);
    if (exchanged) return { serverUrl: origin, ...exchanged };
  }
  return { serverUrl: discoveredUrl, token: null, session: null };
}

async function autoConnect() {
  if (config.token) return;
  if (autoDiscovery.state === "searching") return;
  autoDiscovery = { state: "searching", error: null };
  broadcast();
  let found = { serverUrl: null, token: null, session: null };
  try {
    found = await discoverServer();
  } catch (error) {
    autoDiscovery = { state: "failed", error: errorMessage(error) };
    broadcast();
    return;
  }
  if (config.token) return;
  if (found.token && found.serverUrl) {
    config.serverUrl = found.serverUrl;
    config.token = found.token;
    config.session = found.session ?? null;
    retryAttempt = 0;
    autoDiscovery = { state: "done", error: null };
    await saveConfig();
    try { await chrome.alarms.create(ALARM_KEEPALIVE, { periodInMinutes: 0.5 }); } catch {}
    broadcast();
    void connectLink();
    return;
  }
  if (found.serverUrl && config.serverUrl !== found.serverUrl) {
    config.serverUrl = found.serverUrl;
    await saveConfig();
  }
  autoDiscovery = { state: "failed", error: null };
  broadcast();
}

async function connectLink() {
  if (!config.token) {
    linkState = "disconnected";
    return;
  }
  if (currentSocket && (currentSocket.readyState === WebSocket.OPEN || currentSocket.readyState === WebSocket.CONNECTING)) return;
  if (retryTimer !== null) {
    clearTimeout(retryTimer);
    retryTimer = null;
  }
  linkState = "connecting";
  linkError = null;
  broadcast();
  let socket;
  try {
    const ticket = await mintTicket();
    socket = new WebSocket(socketUrl(config.serverUrl, ticket));
  } catch (error) {
    linkState = "disconnected";
    linkError = errorMessage(error);
    broadcast();
    if (error && error.fatal) {
      config.token = null;
      config.session = null;
      await saveConfig();
      try { await chrome.alarms.clear(ALARM_KEEPALIVE); } catch {}
      autoDiscovery = { state: "idle", error: null };
      if (!suppressAutoDiscovery) void autoConnect();
      return;
    }
    scheduleReconnect();
    return;
  }
  currentSocket = socket;
  socket.addEventListener("open", () => {
    if (currentSocket !== socket) return;
    linkState = "connected";
    linkError = null;
    retryAttempt = 0;
    startHeartbeat();
    broadcast();
    void sendHello();
  });
  socket.addEventListener("message", (event) => {
    if (currentSocket !== socket) return;
    if (typeof event.data === "string") void handleServerMessage(event.data).catch(() => {});
  });
  socket.addEventListener("close", () => {
    if (currentSocket !== socket) return;
    currentSocket = null;
    stopHeartbeat();
    linkState = "disconnected";
    broadcast();
    scheduleReconnect();
  });
  socket.addEventListener("error", () => {
    if (currentSocket !== socket) return;
    linkError = "无法连接 OpenMausBot 服务器。";
  });
}

async function pairWithCode(input) {
  const serverUrl = normalizeServerUrl(input.serverUrl ?? config.serverUrl);
  const code = String(input.code ?? "").trim();
  if (!code) throw new Error("请输入配对码。");
  let response;
  try {
    response = await fetch(`${serverUrl}/api/auth/pair`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code, label: "Chrome 扩展", attemptId: crypto.randomUUID() }),
      credentials: "omit",
    });
  } catch (error) {
    throw new Error(`无法连接 OpenMausBot（${serverUrl}）：${errorMessage(error)}`);
  }
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(typeof body.error === "string" ? body.error : `配对失败（${response.status}）`);
  if (typeof body.token !== "string" || !body.token) throw new Error("服务器没有返回会话令牌。");
  await stopLink("re-pair");
  await revokeAll("re-pair");
  config.serverUrl = serverUrl;
  config.token = body.token;
  config.session = body.session ?? null;
  config.environment = body.environment ?? null;
  retryAttempt = 0;
  suppressAutoDiscovery = false;
  autoDiscovery = { state: "done", error: null };
  await saveConfig();
  try { await chrome.alarms.create(ALARM_KEEPALIVE, { periodInMinutes: 0.5 }); } catch {}
  broadcast();
  void connectLink();
}

async function unpair() {
  await stopLink("unpaired");
  await revokeAll("unpaired");
  config.token = null;
  config.session = null;
  config.environment = null;
  retryAttempt = 0;
  linkError = null;
  suppressAutoDiscovery = true;
  autoDiscovery = { state: "failed", error: null };
  await saveConfig();
  try { await chrome.alarms.clear(ALARM_KEEPALIVE); } catch {}
  broadcast();
}

async function handlePanelMessage(port, message) {
  await ready;
  if (!message || typeof message !== "object") return;
  switch (message.type) {
    case "panel.hello": {
      if (Number.isInteger(message.windowId)) {
        portWindows.set(port, message.windowId);
        await refreshActiveTab(message.windowId);
      }
      sendState(port);
      if (!config.token && !suppressAutoDiscovery && autoDiscovery.state !== "searching") {
        autoDiscovery = { state: "idle", error: null };
        void autoConnect();
      }
      return;
    }
    case "state":
      sendState(port);
      return;
    case "pair": {
      try {
        await pairWithCode(message);
        sendState(port);
      } catch (error) {
        try { port.postMessage({ type: "pair.error", message: errorMessage(error) }); } catch {}
      }
      return;
    }
    case "unpair":
      await unpair();
      sendState(port);
      return;
    case "reconnect":
      if (config.token) void connectLink();
      else void autoConnect();
      sendState(port);
      return;
    case "discover":
      suppressAutoDiscovery = false;
      autoDiscovery = { state: "idle", error: null };
      void autoConnect();
      sendState(port);
      return;
    case "grant_tab": {
      try {
        const tabId = Number.isInteger(message.tabId) ? message.tabId : activeTabs[portWindows.get(port)]?.tabId;
        await grantTab(tabId, "person");
      } catch (error) {
        try { port.postMessage({ type: "error", message: errorMessage(error) }); } catch {}
      }
      sendState(port);
      return;
    }
    case "revoke_tab": {
      const tabId = Number.isInteger(message.tabId) ? message.tabId : activeTabs[portWindows.get(port)]?.tabId;
      if (Number.isInteger(tabId)) await revokeGrant(tabId, { reason: "person" });
      sendState(port);
      return;
    }
    case "refresh":
      await refreshKnownWindows();
      sendState(port);
      return;
    default:
      return;
  }
}

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== PANEL_PORT) return;
  panelPorts.add(port);
  port.onDisconnect.addListener(() => {
    panelPorts.delete(port);
    portWindows.delete(port);
  });
  port.onMessage.addListener((message) => {
    void handlePanelMessage(port, message);
  });
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  void ready.then(() => {
    if (!message || typeof message !== "object") return;
    const tabId = sender.tab?.id;
    if (typeof message.type !== "string" || !message.type.startsWith("mausbot.overlay")) return;
    if (!Number.isInteger(tabId)) return;
    if (message.type === "mausbot.overlay.state") {
      sendResponse({ state: grants.has(tabId) ? "granted" : "hidden" });
      return;
    }
    if (message.type === "mausbot.overlay.action" && message.action === "revoke") {
      void revokeGrant(tabId, { reason: "person" });
      sendResponse({ ok: true });
    }
  });
  return true;
});

chrome.tabs.onActivated.addListener(({ windowId }) => {
  void ready.then(async () => {
    await refreshActiveTab(windowId);
    broadcast();
  });
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  void ready.then(async () => {
    const grant = grants.get(tabId);
    if (grant) {
      if (changeInfo.groupId !== undefined && grant.groupId != null && changeInfo.groupId !== grant.groupId) {
        await revokeGrant(tabId, { reason: "moved" });
        return;
      }
      grant.tab = publicTab(tab, grant.owner);
      grant.windowId = tab.windowId;
      if (tab.active) activeTabs[tab.windowId] = activeTabInfo(tab);
      if (changeInfo.status === "complete") await injectOverlay(tabId, grant.attached ? "working" : "granted");
      await persistGrants();
      await sendServer({ type: "tab.updated", tab: grant.tab });
      broadcast();
      return;
    }
    if (tab.active && activeTabs[tab.windowId]?.tabId === tabId) {
      activeTabs[tab.windowId] = activeTabInfo(tab);
      broadcast();
    }
  });
});

chrome.tabs.onRemoved.addListener((tabId) => {
  void ready.then(async () => {
    const grant = grants.get(tabId);
    if (!grant) return;
    grants.delete(tabId);
    await persistGrants();
    await sendServer({ type: "tab.removed", tabId });
    await refreshActiveTab(grant.windowId);
    broadcast();
  });
});

chrome.tabs.onDetached.addListener((tabId, detachInfo) => {
  void ready.then(async () => {
    const grant = grants.get(tabId);
    if (!grant) return;
    grant.windowId = detachInfo.newWindowId;
    await refreshActiveTab(detachInfo.oldWindowId);
    await refreshActiveTab(detachInfo.newWindowId);
    broadcast();
  });
});

chrome.debugger.onEvent.addListener((source, method, params) => {
  if (source.tabId == null) return;
  if (!grants.has(source.tabId)) return;
  void sendServer({ type: "event", tabId: source.tabId, method, params: params ?? {} });
});

chrome.debugger.onDetach.addListener((source, reason) => {
  if (source.tabId == null) return;
  void ready.then(async () => {
    const grant = grants.get(source.tabId);
    if (!grant) return;
    grant.attached = false;
    await sendServer({ type: "detached", tabId: source.tabId, reason });
    await revokeGrant(source.tabId, { reason: "detached" });
  });
});

chrome.contextMenus.onClicked.addListener((info, tab) => {
  const windowId = tab?.windowId;
  if (Number.isInteger(windowId)) void chrome.sidePanel.open({ windowId }).catch(() => {});
  if (info.menuItemId === "mausbot-grant" && Number.isInteger(tab?.id)) {
    void ready.then(() => grantTab(tab.id, "person").catch(() => {}));
  }
});

chrome.commands.onCommand.addListener((command, tab) => {
  if (command !== "open-mausbot-panel") return;
  const windowId = tab?.windowId;
  if (Number.isInteger(windowId)) {
    void chrome.sidePanel.open({ windowId }).catch(() => {});
  } else {
    void chrome.windows.getLastFocused().then((win) => {
      if (Number.isInteger(win.id)) return chrome.sidePanel.open({ windowId: win.id });
      return undefined;
    }).catch(() => {});
  }
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name !== ALARM_KEEPALIVE) return;
  void ready.then(async () => {
    if (!config.token) return;
    if (!currentSocket || currentSocket.readyState === WebSocket.CLOSED) void connectLink();
    await refreshKnownWindows();
    broadcast();
  });
});

function createContextMenus() {
  chrome.contextMenus.removeAll(() => {
    void chrome.runtime.lastError;
    chrome.contextMenus.create({ id: "mausbot-ask", title: "用 MausBot 打开侧边栏", contexts: ["page"] }, () => void chrome.runtime.lastError);
    chrome.contextMenus.create({ id: "mausbot-grant", title: "让 MausBot 使用此标签页", contexts: ["page"] }, () => void chrome.runtime.lastError);
  });
}

async function restoreGrants() {
  let stored;
  try {
    stored = (await chrome.storage.session.get(STORAGE.grants))[STORAGE.grants];
  } catch {
    return;
  }
  if (!Array.isArray(stored)) return;
  for (const entry of stored) {
    if (!entry || !Number.isInteger(entry.tabId)) continue;
    try {
      const tab = await chrome.tabs.get(entry.tabId);
      if (!isGrantableUrl(tab.url || tab.pendingUrl || "")) continue;
      const grant = {
        tabId: tab.id,
        windowId: tab.windowId,
        owner: entry.owner === "bot" ? "bot" : "person",
        attached: false,
        groupId: Number.isInteger(entry.groupId) ? entry.groupId : (tab.groupId >= 0 ? tab.groupId : null),
        tab: publicTab(tab, entry.owner === "bot" ? "bot" : "person"),
        grantedAt: Date.now(),
      };
      grants.set(grant.tabId, grant);
      await injectOverlay(grant.tabId, "granted");
    } catch {}
  }
}

async function boot() {
  try {
    const stored = await chrome.storage.local.get([STORAGE.serverUrl, STORAGE.token, STORAGE.session, STORAGE.environment, STORAGE.groups]);
    if (typeof stored[STORAGE.serverUrl] === "string" && stored[STORAGE.serverUrl]) {
      try { config.serverUrl = normalizeServerUrl(stored[STORAGE.serverUrl]); } catch {}
    }
    if (typeof stored[STORAGE.token] === "string" && stored[STORAGE.token]) config.token = stored[STORAGE.token];
    config.session = stored[STORAGE.session] ?? null;
    config.environment = stored[STORAGE.environment] ?? null;
    if (stored[STORAGE.groups] && typeof stored[STORAGE.groups] === "object") groupIds = stored[STORAGE.groups];
  } catch {}
  try { await chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }); } catch {}
  createContextMenus();
  await restoreGrants();
  await refreshKnownWindows();
  if (config.token) {
    try { await chrome.alarms.create(ALARM_KEEPALIVE, { periodInMinutes: 0.5 }); } catch {}
    void connectLink();
  } else {
    void autoConnect();
  }
  broadcast();
}

const ready = boot();
