// Auth for the OpenMausBot page embedded in the Chrome extension's side panel: the shell keeps the paired
// session token in the URL fragment until this script stores it, then every API call and live stream sends it as
// a bearer credential (a cookie would be a third-party cookie inside the extension's frame).
import { setRelayLink, type ServerLink } from "./relay-server";

export const EXTENSION_SURFACE = "chrome_extension";
const TOKEN_KEY = "omb.extension.token";
const TOKEN_HASH = /[#&]omb_token=([^&]+)/;

/** The extension panel's frames carry `?surface=chrome_extension` and, on first load, `#omb_token=...`. */
export function extensionSurface(search: string): boolean {
  return new URLSearchParams(search).get("surface") === EXTENSION_SURFACE;
}

export function extensionTokenFrom(search: string, hash: string): string | null {
  if (!extensionSurface(search)) return null;
  const match = TOKEN_HASH.exec(hash);
  return match ? decodeURIComponent(match[1]!) : null;
}

/** A ServerLink whose requests carry `Authorization: Bearer <token>`; no cookie is sent or needed. */
export function bearerServerLink(token: string, fetchImpl: typeof fetch = fetch): ServerLink {
  return {
    fetch: (path, request) => {
      const headers = new Headers(request?.headers ?? {});
      headers.set("authorization", `Bearer ${token}`);
      return fetchImpl(path, {
        method: request?.method,
        headers,
        body: (request?.body ?? undefined) as BodyInit | undefined,
        signal: request?.signal,
        credentials: "omit",
      });
    },
    close: () => {},
  };
}

interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

/** Installs the bearer link when this page is the extension's embedded panel; returns whether it did. */
export function installExtensionAuth(
  loc: Pick<Location, "search" | "hash" | "pathname"> | undefined = globalThis.location,
  storage: StorageLike = globalThis.sessionStorage,
  install: (link: ServerLink) => void = setRelayLink,
  fetchImpl: typeof fetch = fetch,
  replaceState: (url: string) => void = (url) => globalThis.history.replaceState(globalThis.history.state ?? null, "", url),
): boolean {
  if (!loc || !extensionSurface(loc.search)) return false;
  const fromHash = extensionTokenFrom(loc.search, loc.hash);
  let token = fromHash;
  if (fromHash) {
    storage.setItem(TOKEN_KEY, fromHash);
    replaceState(loc.pathname + loc.search);
  } else {
    token = storage.getItem(TOKEN_KEY);
  }
  if (!token) return false;
  install(bearerServerLink(token, fetchImpl));
  return true;
}
