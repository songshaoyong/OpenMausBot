const el = (id) => document.getElementById(id);

const els = {
  status: el("status"),
  statusDot: el("status-dot"),
  statusText: el("status-text"),
  menuToggle: el("menu-toggle"),
  menu: el("menu"),
  onboarding: el("onboarding"),
  autoConnect: el("auto-connect"),
  autoSpinner: el("auto-spinner"),
  autoTitle: el("auto-title"),
  autoBody: el("auto-body"),
  autoRetry: el("auto-retry"),
  manualToggle: el("manual-toggle"),
  manualBack: el("manual-back"),
  pairForm: el("pair-form"),
  serverUrl: el("server-url"),
  pairCode: el("pair-code"),
  pairError: el("pair-error"),
  pairButton: el("pair-button"),
  stage: el("stage"),
  frame: el("omb-frame"),
  frameLoading: el("frame-loading"),
  frameLoadingText: el("frame-loading-text"),
  tabbar: el("tabbar"),
  tabFavicon: el("tab-favicon"),
  tabTitle: el("tab-title"),
  grantButton: el("grant-button"),
  toast: el("toast"),
};

const view = {
  windowId: null,
  state: null,
  pairing: false,
  pairError: null,
  manual: false,
  frameKey: null,
  slowTimer: null,
};

let port = null;
let toastTimer = null;
let loadStartedAt = 0;

function frameUrl(state) {
  const base = String(state.serverUrl || "").replace(/\/+$/, "");
  return `${base}/?surface=chrome_extension#omb_token=${encodeURIComponent(state.token)}`;
}

function showToast(message) {
  els.toast.textContent = message;
  els.toast.hidden = false;
  if (toastTimer !== null) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    toastTimer = null;
    els.toast.hidden = true;
  }, 4000);
}

function statusOf(state) {
  if (!state) return { tone: "idle", text: "正在启动…" };
  if (!state.paired) {
    const discovery = state.autoDiscovery || {};
    if (discovery.state === "searching" || discovery.state === "idle") return { tone: "working", text: "正在连接 OpenMausBot…" };
    return { tone: "attention", text: "未连接 MausBot" };
  }
  if (state.link === "connected") {
    const count = Array.isArray(state.grants) ? state.grants.length : 0;
    return count > 0
      ? { tone: "success", text: `MausBot 正在使用 ${count} 个标签页` }
      : { tone: "success", text: "MausBot 可以使用此浏览器" };
  }
  if (state.link === "connecting") return { tone: "working", text: "正在连接 MausBot…" };
  return { tone: "error", text: state.linkError ? `连接断开：${state.linkError}` : "MausBot 连接已断开" };
}

function activeTabOf(state) {
  if (!state || view.windowId == null) return null;
  return state.activeTabs ? state.activeTabs[view.windowId] ?? null : null;
}

function renderHeader(state) {
  const status = statusOf(state);
  els.statusDot.dataset.tone = status.tone;
  els.statusText.textContent = status.text;
  els.status.title = status.text;
}

function renderOnboarding(state) {
  const paired = Boolean(state && state.paired);
  els.onboarding.hidden = paired;
  els.stage.hidden = !paired;
  els.tabbar.hidden = !paired || !activeTabOf(state);
  if (paired) return;
  const discovery = (state && state.autoDiscovery) || { state: "idle" };
  const searching = discovery.state === "searching" || discovery.state === "idle";
  const manual = view.manual;
  els.autoConnect.hidden = manual;
  els.pairForm.hidden = !manual;
  if (!manual) {
    els.autoSpinner.hidden = !searching;
    els.autoTitle.textContent = searching ? "正在查找已登录的 OpenMausBot…" : "没有自动连接到 OpenMausBot";
    els.autoBody.textContent = searching
      ? "请先在浏览器里打开并登录 OpenMausBot 网页。"
      : "请确认已在浏览器中打开并登录 OpenMausBot 网页，然后重试；也可以手动输入配对码。";
    els.autoRetry.hidden = searching;
    els.autoRetry.disabled = searching;
    return;
  }
  els.pairButton.disabled = view.pairing;
  els.pairButton.textContent = view.pairing ? "正在配对…" : "配对";
  if (!els.serverUrl.dataset.touched) {
    els.serverUrl.value = (state && state.serverUrl) || "http://127.0.0.1:5199";
  }
  const message = view.pairing ? null : view.pairError;
  els.pairError.hidden = !message;
  els.pairError.textContent = message || "";
}

function stopSlowTimer() {
  if (view.slowTimer !== null) {
    clearTimeout(view.slowTimer);
    view.slowTimer = null;
  }
}

function beginFrameLoading() {
  els.frameLoading.hidden = false;
  els.frameLoadingText.textContent = "正在打开 MausBot…";
  stopSlowTimer();
  view.slowTimer = setTimeout(() => {
    view.slowTimer = null;
    els.frameLoadingText.textContent = "MausBot 还在加载。确认 OpenMausBot 正在运行，然后在右上角菜单里重新连接。";
  }, 9000);
}

function hideFrameLoading() {
  stopSlowTimer();
  els.frameLoading.hidden = true;
}

function renderFrame(state) {
  if (!state || !state.paired || !state.token) {
    if (view.frameKey !== null) {
      view.frameKey = null;
      els.frame.src = "about:blank";
      hideFrameLoading();
    }
    return;
  }
  const key = `${state.serverUrl}|${state.token}`;
  if (view.frameKey === key) return;
  view.frameKey = key;
  loadStartedAt = Date.now();
  beginFrameLoading();
  els.frame.src = frameUrl(state);
}

function renderTabbar(state) {
  const active = activeTabOf(state);
  if (!state || !state.paired || !active) {
    els.tabbar.hidden = true;
    return;
  }
  els.tabbar.hidden = false;
  els.tabTitle.textContent = active.title || active.url || "新标签页";
  els.tabTitle.title = active.url || active.title || "";
  if (active.favIconUrl) {
    els.tabFavicon.src = active.favIconUrl;
    els.tabFavicon.hidden = false;
  } else {
    els.tabFavicon.hidden = true;
    els.tabFavicon.removeAttribute("src");
  }
  if (active.restricted) {
    els.grantButton.disabled = true;
    els.grantButton.dataset.granted = "false";
    els.grantButton.textContent = "此页面不可用";
  } else if (active.granted) {
    els.grantButton.disabled = false;
    els.grantButton.dataset.granted = "true";
    els.grantButton.textContent = "收回此标签页";
  } else {
    els.grantButton.disabled = false;
    els.grantButton.dataset.granted = "false";
    els.grantButton.textContent = "让 MausBot 控制此标签页";
  }
}

function render() {
  const state = view.state;
  renderHeader(state);
  renderOnboarding(state);
  renderFrame(state);
  renderTabbar(state);
}

function setMenuOpen(open) {
  els.menu.hidden = !open;
  els.menuToggle.setAttribute("aria-expanded", open ? "true" : "false");
}

function announce() {
  if (!port) return;
  try {
    port.postMessage({ type: "panel.hello", windowId: view.windowId });
  } catch {}
}

function connectPort() {
  port = chrome.runtime.connect({ name: "mausbot-panel" });
  port.onMessage.addListener((message) => {
    if (!message || typeof message !== "object") return;
    if (message.type === "state") {
      view.state = message.state;
      view.pairing = false;
      if (message.state && message.state.paired) {
        view.pairError = null;
        view.manual = false;
      }
      render();
      return;
    }
    if (message.type === "pair.error") {
      view.pairing = false;
      view.pairError = message.message || "配对失败。";
      render();
      return;
    }
    if (message.type === "error") {
      showToast(message.message || "操作失败。");
    }
  });
  port.onDisconnect.addListener(() => {
    port = null;
    setTimeout(() => {
      if (!port) {
        connectPort();
        announce();
      }
    }, 700);
  });
  announce();
}

function wireEvents() {
  els.autoRetry.addEventListener("click", () => {
    view.pairError = null;
    port?.postMessage({ type: "discover" });
  });
  els.manualToggle.addEventListener("click", () => {
    view.manual = true;
    view.pairError = null;
    render();
  });
  els.manualBack.addEventListener("click", () => {
    view.manual = false;
    render();
  });

  els.pairForm.addEventListener("submit", (event) => {
    event.preventDefault();
    const serverUrl = els.serverUrl.value.trim();
    const code = els.pairCode.value.trim();
    if (!code) {
      view.pairError = "请输入配对码。";
      render();
      return;
    }
    view.pairError = null;
    view.pairing = true;
    render();
    port?.postMessage({ type: "pair", serverUrl, code });
  });

  els.serverUrl.addEventListener("input", () => {
    els.serverUrl.dataset.touched = "1";
  });
  els.pairCode.addEventListener("input", () => {
    if (view.pairError) {
      view.pairError = null;
      render();
    }
  });

  els.grantButton.addEventListener("click", () => {
    const active = activeTabOf(view.state);
    if (!active || active.restricted || !port) return;
    port.postMessage({ type: active.granted ? "revoke_tab" : "grant_tab", tabId: active.tabId });
  });

  els.menuToggle.addEventListener("click", (event) => {
    event.stopPropagation();
    setMenuOpen(els.menu.hidden);
  });
  document.addEventListener("click", (event) => {
    if (!els.menu.hidden && !els.menu.contains(event.target) && event.target !== els.menuToggle) setMenuOpen(false);
  });
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape") setMenuOpen(false);
  });
  els.menu.addEventListener("click", (event) => {
    const action = event.target instanceof Element ? event.target.closest("[data-action]")?.dataset.action : null;
    if (!action) return;
    setMenuOpen(false);
    if (action === "open") {
      const base = view.state?.serverUrl || "http://127.0.0.1:5199";
      void chrome.tabs.create({ url: `${String(base).replace(/\/+$/, "")}/` });
    } else if (action === "reconnect") {
      port?.postMessage({ type: "reconnect" });
    } else if (action === "unpair") {
      if (window.confirm("退出配对？MausBot 将断开连接并收回所有标签页。")) port?.postMessage({ type: "unpair" });
    }
  });

  els.frame.addEventListener("load", () => {
    if (!view.frameKey) return;
    if (!els.frame.src || els.frame.src === "about:blank") return;
    if (Date.now() - loadStartedAt < 100) return;
    hideFrameLoading();
  });
}

async function start() {
  wireEvents();
  try {
    const win = await chrome.windows.getCurrent();
    view.windowId = Number.isInteger(win?.id) ? win.id : null;
  } catch {
    view.windowId = null;
  }
  connectPort();
  render();
}

void start();
