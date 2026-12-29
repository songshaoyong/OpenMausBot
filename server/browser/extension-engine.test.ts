import { describe, expect, it } from "vitest";

import { ExtensionBridge, type ExtensionSocket, type ExtensionTab } from "../extensions/bridge.ts";
import { ExtensionEngine, EXTENSION_ENGINE } from "./extension-engine.ts";
import { TOOL_LIST } from "./tools.ts";

const SPEC = { command: EXTENSION_ENGINE, args: [], env: {} };
const TAB: ExtensionTab = { tabId: 3, windowId: 1, title: "Example", url: "https://example.com/page", active: true, owner: "person" };

interface Sent {
  id: number;
  type: string;
  method?: string;
  params?: Record<string, unknown>;
  tabId?: number;
}

function linkedExtension(options: { onCommand?: (message: Sent, reply: (result: unknown) => void) => void } = {}) {
  const bridge = new ExtensionBridge();
  const sent: Sent[] = [];
  let connection: ReturnType<ExtensionBridge["attach"]> | null = null;
  const socket: ExtensionSocket = {
    send: (text) => {
      const message = JSON.parse(text) as Sent;
      sent.push(message);
      if (message.type === "ping" || message.id === undefined) return;
      queueMicrotask(() => {
        if (!connection) return;
        if (options.onCommand) options.onCommand(message, (result) => bridge.receive(connection!, JSON.stringify({ type: "result", id: message.id, result })));
        else bridge.receive(connection, JSON.stringify({ type: "result", id: message.id, result: automaticResult(message) }));
      });
    },
    close: () => {},
  };
  const attached = bridge.attach("session-1", socket);
  connection = attached;
  bridge.receive(attached, JSON.stringify({ type: "hello", protocol: 1, browser: { product: "Chrome", version: "144.0" }, tabs: [TAB] }));
  return { bridge, connection: attached, sent };
}

function automaticResult(message: Sent): unknown {
  if (message.type === "tabs.create") return { tabId: 4, windowId: 1, title: "New tab", url: "https://new.example/", active: true };
  if (message.type !== "cdp") return {};
  switch (message.method) {
    case "Runtime.evaluate": {
      const expression = String(message.params?.expression ?? "");
      if (expression === "document.readyState") return { result: { type: "string", value: "complete" } };
      if (expression === "location.href") return { result: { type: "string", value: TAB.url } };
      if (expression === "document.title") return { result: { type: "string", value: TAB.title } };
      if (expression.includes("const SELECTOR")) return { result: { type: "string", value: 'Page: Example — https://example.com/page\n[e1] button "Go"' } };
      if (expression.includes("const target = ") && expression.includes("tagName")) {
        const target = JSON.parse(/const target = (\{.*?\});/s.exec(expression)?.[1] ?? "{}") as { ref?: string };
        if (target.ref === "e1") return { result: { type: "object", value: { ok: true, x: 12, y: 34, tag: "button" } } };
        return { result: { type: "object", value: { ok: false, message: "No element matches" } } };
      }
      if (expression.includes("el.focus()")) return { result: { type: "object", value: { ok: true } } };
      if (expression === "6 * 7") return { result: { type: "number", value: 42 } };
      return { result: { type: "undefined" } };
    }
    case "Page.captureScreenshot":
      return { data: "aGVsbG8=" };
    default:
      return { result: {} };
  }
}

const call = (engine: ExtensionEngine, name: string, args: Record<string, unknown> = {}) =>
  engine.agentRpc("bot-session", SPEC, "tools/call", { name, arguments: args }) as Promise<{ content: Array<{ type: string; text?: string; data?: string }>; isError?: boolean }>;

const text = (result: { content: Array<{ type: string; text?: string }> }) => result.content[0]?.text ?? "";

describe("extension browser engine", () => {
  it("lists the shared agent_browser tool catalog and reports a disconnected extension as an error", async () => {
    const engine = new ExtensionEngine(new ExtensionBridge());
    expect(await engine.agentRpc("bot-session", SPEC, "tools/list", {})).toEqual({ tools: TOOL_LIST });
    const result = await call(engine, "agent_browser_status");
    expect(result.isError).toBe(true);
    expect(text(result)).toContain("not connected");
  });

  it("describes the granted tabs with aliases for the bot", async () => {
    const { bridge, connection } = linkedExtension();
    const engine = new ExtensionEngine(bridge);
    const result = await call(engine, "agent_browser_status");
    expect(result.isError).toBeUndefined();
    expect(text(result)).toContain("t1: Example — https://example.com/page [front]");
    expect(text(result)).toContain("Chrome 144.0");
    connection.close();
  });

  it("takes a snapshot, clicks a ref through CDP input and runs eval", async () => {
    const { bridge, sent } = linkedExtension();
    const engine = new ExtensionEngine(bridge);
    const snapshot = await call(engine, "agent_browser_snapshot");
    expect(text(snapshot)).toContain('[e1] button "Go"');

    const click = await call(engine, "agent_browser_click", { ref: "e1" });
    expect(click.isError).toBeUndefined();
    const mouse = sent.filter((message) => message.method === "Input.dispatchMouseEvent").map((message) => message.params?.type);
    expect(mouse).toEqual(["mouseMoved", "mousePressed", "mouseReleased"]);
    expect(sent.find((message) => message.method === "Input.dispatchMouseEvent")?.tabId).toBe(3);
    expect(text(click)).toContain("Clicked at (12, 34)");

    const evaluated = await call(engine, "agent_browser_eval", { expression: "6 * 7" });
    expect(text(evaluated)).toBe("42");
  });

  it("returns an image attachment for screenshots", async () => {
    const { bridge } = linkedExtension();
    const engine = new ExtensionEngine(bridge);
    const result = await call(engine, "agent_browser_screenshot", {});
    expect(result.isError).toBeUndefined();
    expect(result.content[0]).toEqual({ type: "image", data: "aGVsbG8=", mimeType: "image/png" });
  });

  it("refuses actions while the person holds the tab and accepts them after hand-back", async () => {
    const { bridge, connection } = linkedExtension();
    const engine = new ExtensionEngine(bridge);
    bridge.receive(connection, JSON.stringify({ type: "overlay", tabId: TAB.tabId, action: "take-control" }));
    expect(engine.heldBy("bot-session")).toBe("person");
    const refused = await call(engine, "agent_browser_click", { ref: "e1" });
    expect(refused.isError).toBe(true);
    expect(text(refused)).toContain("person is using this tab");
    bridge.receive(connection, JSON.stringify({ type: "overlay", tabId: TAB.tabId, action: "hand-back" }));
    expect(engine.heldBy("bot-session")).toBeNull();
    const allowed = await call(engine, "agent_browser_click", { ref: "e1" });
    expect(allowed.isError).toBeUndefined();
  });

  it("reports bad arguments and refused CDP commands as tool errors", async () => {
    const { bridge } = linkedExtension({
      onCommand: (message, reply) => {
        if (message.type === "cdp" && message.method === "Page.navigate") reply({ errorText: "net::ERR_NAME_NOT_RESOLVED" });
        else reply(automaticResult(message));
      },
    });
    const engine = new ExtensionEngine(bridge);
    const bad = await call(engine, "agent_browser_click", {});
    expect(bad.isError).toBe(true);
    expect(text(bad)).toContain("Name the element");
    const failedNavigation = await call(engine, "agent_browser_open", { url: "https://nope.invalid/" });
    expect(failedNavigation.isError).toBe(true);
    expect(text(failedNavigation)).toContain("net::ERR_NAME_NOT_RESOLVED");
  });
});
