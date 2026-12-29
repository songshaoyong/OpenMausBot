(() => {
  if (window.__mausbotOverlay) return;
  window.__mausbotOverlay = true;

  const HOST_ID = "mausbot-overlay-host";
  const existing = document.getElementById(HOST_ID);
  if (existing) existing.remove();

  const host = document.createElement("div");
  host.id = HOST_ID;
  const shadow = host.attachShadow({ mode: "open" });
  const style = document.createElement("style");
  style.textContent = `
    :host { all: initial; }
    .wrap { position: fixed; right: 16px; bottom: 16px; z-index: 2147483647; display: flex; align-items: center; gap: 8px;
      padding: 6px 8px 6px 10px; border-radius: 999px; background: rgba(18, 18, 22, 0.92); color: #fff;
      font: 500 12px/1.2 system-ui, -apple-system, "Segoe UI", sans-serif; box-shadow: 0 4px 18px rgba(0, 0, 0, 0.32);
      border: 1px solid rgba(255, 255, 255, 0.12); user-select: none; pointer-events: auto; }
    .dot { width: 8px; height: 8px; border-radius: 50%; background: #34c759; box-shadow: 0 0 0 3px rgba(52, 199, 89, 0.2); }
    .label { letter-spacing: 0.01em; white-space: nowrap; }
    .action { appearance: none; border: 0; margin: 0; padding: 4px 9px; border-radius: 999px; cursor: pointer;
      background: rgba(255, 255, 255, 0.14); color: #fff; font: inherit; white-space: nowrap; }
    .action:hover { background: rgba(255, 255, 255, 0.24); }
    .action:focus-visible { outline: 2px solid #6ea8fe; outline-offset: 1px; }
    [hidden] { display: none !important; }
  `;
  const wrap = document.createElement("div");
  wrap.className = "wrap";
  wrap.hidden = true;
  const dot = document.createElement("span");
  dot.className = "dot";
  const label = document.createElement("span");
  label.className = "label";
  label.textContent = "MausBot";
  const action = document.createElement("button");
  action.className = "action";
  action.type = "button";
  action.textContent = "收回";
  action.title = "收回这个标签页，MausBot 不再使用它";
  wrap.append(dot, label, action);
  shadow.append(style, wrap);
  document.documentElement.appendChild(host);

  const apply = (state) => {
    wrap.hidden = state === "hidden";
    if (state === "granted") label.textContent = "MausBot 可使用此标签页";
    else if (state === "working") label.textContent = "MausBot 正在使用此标签页";
  };

  action.addEventListener("click", (event) => {
    event.preventDefault();
    event.stopPropagation();
    chrome.runtime.sendMessage({ type: "mausbot.overlay.action", action: "revoke" }, () => void chrome.runtime.lastError);
  });

  chrome.runtime.onMessage.addListener((message) => {
    if (!message || message.type !== "mausbot.overlay") return;
    if (message.state === "hidden") {
      apply("hidden");
      return;
    }
    if (message.state === "granted" || message.state === "working") apply(message.state);
  });

  chrome.runtime.sendMessage({ type: "mausbot.overlay.state" }, (response) => {
    if (chrome.runtime.lastError) return;
    if (response && (response.state === "granted" || response.state === "working")) apply(response.state);
  });

  window.__mausbotOverlayCleanup = () => {
    try { host.remove(); } catch {}
    window.__mausbotOverlay = false;
  };
})();
