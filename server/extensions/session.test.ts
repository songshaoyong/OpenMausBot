import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { SessionRegistry } from "../sessions.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("Chrome extension session exchange", () => {
  it("mints a normal bearer session for the extension from a signed-in browser cookie session", () => {
    const dir = mkdtempSync(join(tmpdir(), "omb-ext-session-"));
    dirs.push(dir);
    const sessions = new SessionRegistry({ file: join(dir, "sessions.json") });
    const pairing = sessions.openPairing({ label: "web", browser: true });
    const browser = sessions.exchange({ code: pairing.credential, label: "Chrome on Windows", source: "127.0.0.1", browser: true });
    if (!browser.ok) throw new Error(`browser exchange failed: ${browser.error}`);
    const source = sessions.authenticate(browser.token);
    expect(source?.cookieOnly).toBe(true);

    const minted = sessions.issueExtensionSession({ sourceSessionId: source!.id, label: "Chrome 扩展" });
    expect(minted?.token).toMatch(/^omb_sess_/);
    expect(minted?.session.label).toBe("Chrome 扩展");
    expect(minted?.session.scopes).toEqual(source!.scopes);
    const record = sessions.authenticate(minted!.token);
    expect(record).not.toBeNull();
    expect(record?.cookieOnly).toBeUndefined();
    expect(record?.token).toBeUndefined();
    expect(record?.scopes).toEqual(source!.scopes);
    expect(record?.id).not.toBe(source!.id);

    expect(sessions.issueExtensionSession({ sourceSessionId: "missing" })).toBeNull();
  });
});
