import { describe, expect, it } from "vitest";

import { bearerServerLink, extensionSurface, extensionTokenFrom, installExtensionAuth } from "./extension-link";
import type { ServerLink } from "./relay-server";

function memoryStorage(initial: Record<string, string> = {}) {
  const store = new Map(Object.entries(initial));
  return {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => { store.set(key, value); },
    store,
  };
}

describe("extension surface auth", () => {
  it("recognises only the chrome_extension surface", () => {
    expect(extensionSurface("?surface=chrome_extension")).toBe(true);
    expect(extensionSurface("?surface=other")).toBe(false);
    expect(extensionSurface("")).toBe(false);
  });

  it("reads the token from the hash only on that surface", () => {
    expect(extensionTokenFrom("?surface=chrome_extension", "#omb_token=omb_sess_abc")).toBe("omb_sess_abc");
    expect(extensionTokenFrom("?surface=chrome_extension", "#other&omb_token=a%2Bb")).toBe("a+b");
    expect(extensionTokenFrom("", "#omb_token=omb_sess_abc")).toBeNull();
    expect(extensionTokenFrom("?surface=chrome_extension", "#omb_token=same-page-only")).toBe("same-page-only");
    expect(extensionTokenFrom("?surface=chrome_extension", "")).toBeNull();
  });

  it("adds the bearer header to every request and sends no cookie", async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const fakeFetch = ((url: string, init?: RequestInit) => {
      calls.push({ url, init });
      return Promise.resolve(new Response("{}"));
    }) as unknown as typeof fetch;
    const link = bearerServerLink("omb_sess_token", fakeFetch);
    await link.fetch("/api/bots", { method: "GET", headers: { accept: "application/json" }, body: null, signal: undefined });
    const headers = calls[0]!.init!.headers as Headers;
    expect(calls[0]!.url).toBe("/api/bots");
    expect(headers.get("authorization")).toBe("Bearer omb_sess_token");
    expect(headers.get("accept")).toBe("application/json");
    expect(calls[0]!.init!.credentials).toBe("omit");
  });

  it("installs the bearer link once from the hash, remembers it and strips the hash", () => {
    const storage = memoryStorage();
    const links: ServerLink[] = [];
    const replaced: string[] = [];
    const ok = installExtensionAuth(
      { search: "?surface=chrome_extension", hash: "#omb_token=omb_sess_first", pathname: "/" },
      storage,
      (link) => links.push(link),
      fetch,
      (url) => replaced.push(url),
    );
    expect(ok).toBe(true);
    expect(links).toHaveLength(1);
    expect(storage.store.get("omb.extension.token")).toBe("omb_sess_first");
    expect(replaced).toEqual(["/?surface=chrome_extension"]);

    const again: ServerLink[] = [];
    expect(installExtensionAuth(
      { search: "?surface=chrome_extension", hash: "", pathname: "/" },
      storage,
      (link) => again.push(link),
      fetch,
      () => { throw new Error("must not rewrite"); },
    )).toBe(true);
    expect(again).toHaveLength(1);
  });

  it("does nothing outside the embedded surface or without a token", () => {
    const storage = memoryStorage();
    const links: ServerLink[] = [];
    expect(installExtensionAuth({ search: "", hash: "#omb_token=t", pathname: "/" }, storage, (link) => links.push(link))).toBe(false);
    expect(installExtensionAuth({ search: "?surface=chrome_extension", hash: "", pathname: "/" }, storage, (link) => links.push(link))).toBe(false);
    expect(links).toHaveLength(0);
  });
});
