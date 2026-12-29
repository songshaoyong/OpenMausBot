import { describe, expect, it, vi } from "vitest";

import { ExtensionBridge, type ExtensionSocket, type ExtensionTab } from "./bridge.ts";

function fakeSocket() {
  const sent: string[] = [];
  let closed = false;
  const socket: ExtensionSocket & { sent: string[]; readonly closed: boolean } = {
    send: (text) => { sent.push(text); },
    close: () => { closed = true; },
    sent,
    get closed() { return closed; },
  };
  return socket;
}

const tab = (tabId: number, extra: Partial<ExtensionTab> = {}): ExtensionTab => ({
  tabId,
  windowId: 1,
  title: `Tab ${tabId}`,
  url: `https://example.com/${tabId}`,
  active: tabId === 1,
  ...extra,
});

describe("ExtensionBridge", () => {
  it("registers a linked extension with its hello browser and tabs", () => {
    const bridge = new ExtensionBridge();
    const socket = fakeSocket();
    const connection = bridge.attach("session-1", socket);
    const seen: ExtensionTab[][] = [];
    bridge.onTabs((_, tabs) => seen.push(tabs));
    bridge.receive(connection, JSON.stringify({ type: "hello", protocol: 1, browser: { product: "Chrome", version: "144.0", userAgent: "Mozilla/5.0" }, tabs: [tab(1), tab(2)] }));
    expect(connection.protocol).toBe(1);
    expect(connection.browser?.version).toBe("144.0");
    expect(connection.tabs.map((entry) => entry.tabId)).toEqual([1, 2]);
    expect(bridge.snapshots()).toHaveLength(1);
    expect(seen.at(-1)?.map((entry) => entry.tabId)).toEqual([1, 2]);
  });

  it("resolves, rejects and times out commands by id", async () => {
    vi.useFakeTimers();
    try {
      const bridge = new ExtensionBridge({ commandTimeoutMs: 1_000 });
      const socket = fakeSocket();
      const connection = bridge.attach("session-1", socket);
      bridge.receive(connection, JSON.stringify({ type: "hello", protocol: 1, tabs: [] }));

      const answered = connection.command({ type: "cdp", tabId: 4, method: "Page.navigate", params: { url: "https://example.com" } });
      const sent = JSON.parse(socket.sent.at(-1)!) as { id: number; type: string; method: string; tabId: number };
      expect(sent).toMatchObject({ type: "cdp", tabId: 4, method: "Page.navigate" });
      bridge.receive(connection, JSON.stringify({ type: "result", id: sent.id, result: { frameId: "1" } }));
      await expect(answered).resolves.toEqual({ frameId: "1" });

      const refused = connection.command({ type: "tabs.close", tabId: 9 });
      const next = JSON.parse(socket.sent.at(-1)!) as { id: number };
      bridge.receive(connection, JSON.stringify({ type: "error", id: next.id, message: "no such tab" }));
      await expect(refused).rejects.toThrow("no such tab");

      const timedOut = connection.command({ type: "ping" });
      const assertion = expect(timedOut).rejects.toThrow("did not answer");
      await vi.advanceTimersByTimeAsync(1_000);
      await assertion;
    } finally {
      vi.useRealTimers();
    }
  });

  it("drops malformed frames, enforces protocol 1 and keeps unknown tabs out", () => {
    const bridge = new ExtensionBridge({ log: () => {} });
    const socket = fakeSocket();
    const connection = bridge.attach("session-1", socket);
    expect(() => bridge.receive(connection, "not json")).not.toThrow();
    expect(() => bridge.receive(connection, JSON.stringify({ type: "hello", protocol: 2, tabs: [tab(1)] }))).not.toThrow();
    expect(connection.closed).toBe(true);
    expect(socket.closed).toBe(true);
    expect(bridge.connections()).toHaveLength(1);

    bridge.disconnect(connection, "test");
    expect(bridge.connections()).toHaveLength(0);
  });

  it("routes tab updates, CDP events, overlay actions and detaches to listeners", () => {
    const bridge = new ExtensionBridge();
    const connection = bridge.attach("session-1", fakeSocket());
    bridge.receive(connection, JSON.stringify({ type: "hello", protocol: 1, tabs: [tab(1)] }));
    const updated: number[] = [];
    const events: Array<[number, string, Record<string, unknown>]> = [];
    const overlays: Array<[number, string]> = [];
    const detaches: Array<[number, string]> = [];
    bridge.onTabs((_, tabs) => { for (const entry of tabs) updated.push(entry.tabId); });
    bridge.onEvent((_c, tabId, method, params) => events.push([tabId, method, params]));
    bridge.onOverlay((_c, tabId, action) => overlays.push([tabId, action]));
    bridge.onDetach((_c, tabId, reason) => detaches.push([tabId, reason]));

    bridge.receive(connection, JSON.stringify({ type: "tab.updated", tab: tab(2, { title: "Second" }) }));
    bridge.receive(connection, JSON.stringify({ type: "event", tabId: 2, method: "Page.loadEventFired", params: { timestamp: 5 } }));
    bridge.receive(connection, JSON.stringify({ type: "overlay", tabId: 2, action: "revoke" }));
    bridge.receive(connection, JSON.stringify({ type: "detached", tabId: 2, reason: "canceled_by_user" }));
    bridge.receive(connection, JSON.stringify({ type: "tab.removed", tabId: 1 }));

    expect(updated).toContain(2);
    expect(events).toEqual([[2, "Page.loadEventFired", { timestamp: 5 }]]);
    expect(overlays).toEqual([[2, "revoke"]]);
    expect(detaches).toEqual([[2, "canceled_by_user"]]);
    expect(connection.tabs.map((entry) => entry.tabId)).toEqual([2]);
  });

  it("fails pending commands and drops the connection when the link closes", async () => {
    const bridge = new ExtensionBridge();
    const socket = fakeSocket();
    const connection = bridge.attach("session-1", socket);
    bridge.receive(connection, JSON.stringify({ type: "hello", protocol: 1, tabs: [] }));
    const pending = connection.command({ type: "ping" });
    const changes: number[] = [];
    bridge.onConnections(() => changes.push(1));
    bridge.disconnect(connection, "socket closed");
    await expect(pending).rejects.toThrow("disconnected");
    expect(socket.closed).toBe(true);
    expect(changes).toEqual([1]);
    expect(bridge.connections()).toHaveLength(0);
  });

  it("closes only the extension links of an ended session", () => {
    const bridge = new ExtensionBridge();
    const first = fakeSocket();
    const second = fakeSocket();
    bridge.attach("session-1", first);
    bridge.attach("session-2", second);
    bridge.closeForOwner("session-1");
    expect(first.closed).toBe(true);
    expect(second.closed).toBe(false);
    expect(bridge.connections().map((entry) => entry.sessionId)).toEqual(["session-2"]);
  });
});
