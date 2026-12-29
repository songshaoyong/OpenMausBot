import { WebSocket, WebSocketServer, type RawData } from "ws";

import type { ExtensionBridge, ExtensionConnection, ExtensionSocket } from "../extensions/bridge.ts";
import type { SessionRegistry } from "../sessions.ts";
import { PASS, type RouteHandler } from "./table.ts";
import type { Upgrades } from "./upgrades.ts";

export const EXTENSION_LINK_PATH = "/api/extension/link";
export const EXTENSION_SESSION_PATH = "/api/extension/session";
const MAX_MESSAGE_BYTES = 8 * 1024 * 1024;

export interface ExtensionLinkRouteDeps {
  upgrades: Upgrades;
  bridge: ExtensionBridge;
  sessions: SessionRegistry;
}

function textOf(data: RawData): string {
  if (typeof data === "string") return data;
  if (Buffer.isBuffer(data)) return data.toString("utf8");
  if (Array.isArray(data)) return Buffer.concat(data).toString("utf8");
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString("utf8");
  return Buffer.from(data as ArrayBuffer).toString("utf8");
}

/**
 * `/api/extension/session` exchanges an already signed-in browser's cookie session for the Chrome extension's own
 * session (no pairing code to type again), and `/api/extension/link` is the extension's WebSocket to the harness.
 */
export function createExtensionLinkRoute({ upgrades, bridge, sessions }: ExtensionLinkRouteDeps) {
  const sockets = new WebSocketServer({ noServer: true, perMessageDeflate: false, maxPayload: MAX_MESSAGE_BYTES });
  const live = new Map<WebSocket, ExtensionConnection>();
  upgrades.route((path) => path === EXTENSION_LINK_PATH);

  const route: RouteHandler = async ({ req, res, path, method, auth, json, readBody }) => {
    if (path === EXTENSION_SESSION_PATH) {
      res.setHeader("cache-control", "no-store");
      if (method !== "POST") return json(res, 405, { error: "method not allowed" });
      if (auth.kind !== "session") return json(res, 403, { error: "forbidden: sign in to OpenMausBot in this browser first" });
      let label = "Chrome extension";
      try {
        const body = await readBody(req, 4096) as { label?: unknown } | null;
        if (body && typeof body.label === "string" && body.label.trim()) label = body.label.trim().slice(0, 80);
      } catch {}
      const minted = sessions.issueExtensionSession({ sourceSessionId: auth.session.id, label });
      if (!minted) return json(res, 401, { error: "this browser session cannot be used for the extension" });
      return json(res, 200, minted);
    }
    if (path !== EXTENSION_LINK_PATH) return PASS;
    res.setHeader("cache-control", "no-store");
    if (method !== "GET") return json(res, 405, { error: "method not allowed" });
    const pending = upgrades.pending(req);
    if (!pending) return json(res, 426, { error: "WebSocket upgrade required" });
    if (auth.kind !== "session" || auth.via === "cookie" || !auth.scopes.includes("admin")) {
      return json(res, 403, { error: "forbidden: pair the Chrome extension with an admin pairing code and present its stream ticket" });
    }
    if (pending.socket.destroyed) return;
    pending.release();
    const sessionId = auth.session.id;
    sockets.handleUpgrade(req, pending.socket, pending.head, (ws) => {
      const socket: ExtensionSocket = {
        send: (text) => {
          if (ws.readyState === WebSocket.OPEN) ws.send(text);
        },
        close: () => {
          try { ws.close(1000, "closed"); } catch { ws.terminate(); }
        },
      };
      const connection = bridge.attach(sessionId, socket);
      live.set(ws, connection);
      ws.on("message", (data) => {
        try { bridge.receive(connection, textOf(data)); } catch {}
      });
      ws.on("close", () => {
        live.delete(ws);
        bridge.disconnect(connection, "socket closed");
      });
      ws.on("error", () => {
        live.delete(ws);
        bridge.disconnect(connection, "socket error");
      });
    });
  };

  return {
    route,
    closeForOwner: (sessionId: string) => {
      for (const [ws, connection] of live) {
        if (connection.sessionId !== sessionId) continue;
        bridge.disconnect(connection, "the session ended");
        try { ws.close(1000, "session ended"); } catch { ws.terminate(); }
      }
    },
    closeAll: () => {
      for (const [ws, connection] of live) {
        bridge.disconnect(connection, "the server stopped");
        try { ws.close(1001, "server stopped"); } catch { ws.terminate(); }
      }
      sockets.close();
    },
  };
}
