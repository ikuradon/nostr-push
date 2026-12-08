/** `@nostr-push/sdk/nostr-login`: presence from nostr-login's nlAuth events. */

import { createTestPush, idle } from "@nostr-push/sdk/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import { trackNostrLogin } from "../src/adapters/nostr-login.ts";
import type { SignerPresence } from "../src/manager/index.ts";

const A = "a".repeat(64);
const B = "b".repeat(64);

/** A document stand-in; nostr-login does `document.dispatchEvent(new CustomEvent("nlAuth", …))`. */
const doc = () => {
  const target = new EventTarget();
  const auth = (detail: unknown) => target.dispatchEvent(new CustomEvent("nlAuth", { detail }));
  return { window: { document: target }, auth, target };
};

afterEach(() => {
  vi.useRealTimers();
});

describe("trackNostrLogin", () => {
  it("is a SignerPresence for the manager (type and shape)", () => {
    const p: SignerPresence = trackNostrLogin({ window: doc().window });
    expect(typeof p.state).toBe("function");
  });

  it("unknown before any nlAuth; login local → silent for that account, none for others", () => {
    const d = doc();
    const p = trackNostrLogin({ window: d.window });
    expect(p.state(A)).toBe("unknown");
    d.auth({ type: "login", pubkey: A, method: "local" });
    expect(p.state(A)).toBe("silent");
    expect(p.state(B)).toBe("none");
  });

  it("methods: extension/connect/unknown → interactive, readOnly/otp → none; signup like login", () => {
    const d = doc();
    const p = trackNostrLogin({ window: d.window });
    const cases: [unknown, string][] = [
      ["extension", "interactive"],
      ["connect", "interactive"],
      ["someFutureMethod", "interactive"],
      [undefined, "interactive"],
      ["readOnly", "none"],
      ["otp", "none"],
      ["local", "silent"],
    ];
    for (const [method, expected] of cases) {
      d.auth({ type: "signup", pubkey: A, method });
      expect([method, p.state(A)]).toEqual([method, expected]);
    }
  });

  it("silentMethods is configurable", () => {
    const d = doc();
    const p = trackNostrLogin({ window: d.window, silentMethods: ["local", "connect"] });
    d.auth({ type: "login", pubkey: A, method: "connect" });
    expect(p.state(A)).toBe("silent");
    d.auth({ type: "login", pubkey: A, method: "extension" });
    expect(p.state(A)).toBe("interactive");
  });

  it("logout → none (after the debounce) and onChange is called", () => {
    vi.useFakeTimers();
    const d = doc();
    const p = trackNostrLogin({ window: d.window });
    const seen: string[] = [];
    p.onChange(() => seen.push(p.state(A)));
    d.auth({ type: "login", pubkey: A, method: "extension" });
    d.auth({ type: "logout" });
    expect(p.state(A)).toBe("interactive");
    vi.advanceTimersByTime(100);
    expect(p.state(A)).toBe("none");
    expect(seen).toEqual(["interactive", "none"]);
  });

  it("the synthetic logout before an account switch is never reported", () => {
    vi.useFakeTimers();
    const d = doc();
    const p = trackNostrLogin({ window: d.window });
    d.auth({ type: "login", pubkey: A, method: "local" });
    const seen: [string, string][] = [];
    p.onChange(() => seen.push([p.state(A), p.state(B)]));
    // nostr-login: logout (synthetic) then login, in one call.
    d.auth({ type: "logout" });
    d.auth({ type: "login", pubkey: B, method: "extension" });
    vi.advanceTimersByTime(1000);
    expect(seen).toEqual([["none", "interactive"]]);
    expect(p.state(B)).toBe("interactive");
  });

  it("ignores events that are not nlAuth logins/logouts or carry a bad pubkey", () => {
    const d = doc();
    const p = trackNostrLogin({ window: d.window });
    d.target.dispatchEvent(new Event("nlAuth"));
    d.auth(null);
    d.auth({ type: "other", pubkey: A });
    expect(p.state(A)).toBe("unknown");
    d.auth({ type: "login", pubkey: A.toUpperCase(), method: "local" });
    expect(p.state(A)).toBe("none");
    expect(p.state(A.toUpperCase())).toBe("none");
  });

  it("whenReady: first nlAuth, ready(), or the timeout", async () => {
    vi.useFakeTimers();
    const d = doc();
    let done = false;
    const p1 = trackNostrLogin({ window: d.window });
    void p1.whenReady().then(() => {
      done = true;
    });
    await vi.advanceTimersByTimeAsync(10);
    expect(done).toBe(false);
    d.auth({ type: "login", pubkey: A, method: "local" });
    await vi.advanceTimersByTimeAsync(0);
    expect(done).toBe(true);

    const p2 = trackNostrLogin({ window: doc().window });
    let ready2 = false;
    void p2.whenReady().then(() => {
      ready2 = true;
    });
    p2.ready();
    await vi.advanceTimersByTimeAsync(0);
    expect(ready2).toBe(true);

    const p3 = trackNostrLogin({ window: doc().window, readyTimeoutMs: 500 });
    let ready3 = false;
    void p3.whenReady().then(() => {
      ready3 = true;
    });
    await vi.advanceTimersByTimeAsync(499);
    expect(ready3).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(ready3).toBe(true);
  });

  it("dispose stops listening", () => {
    const d = doc();
    const p = trackNostrLogin({ window: d.window });
    p.dispose();
    d.auth({ type: "login", pubkey: A, method: "local" });
    expect(p.state(A)).toBe("unknown");
  });

  it("listens on the global window.document by default (and works without one)", () => {
    const d = doc();
    vi.stubGlobal("window", d.window);
    try {
      const p = trackNostrLogin();
      d.auth({ type: "login", pubkey: A, method: "local" });
      expect(p.state(A)).toBe("silent");
    } finally {
      vi.unstubAllGlobals();
    }
    expect(trackNostrLogin().state(A)).toBe("unknown");
  });

  it("drives the manager's state.signer", async () => {
    const d = doc();
    const presence = trackNostrLogin({ window: d.window });
    const t = createTestPush({ options: { presence } });
    await t.push.start();
    await t.push.setAccount(t.signer.pubkey);
    await idle(t.push);
    // nostr-login has not reported yet: its start-up is still pending.
    expect(t.push.state.signer).toBe("pending");
    d.auth({ type: "login", pubkey: t.signer.pubkey, method: "local" });
    await idle(t.push);
    await new Promise((r) => setTimeout(r, 0));
    expect(t.push.state.signer).toBe("silent");
    d.auth({ type: "login", pubkey: t.signer.pubkey, method: "readOnly" });
    expect(t.push.state.signer).toBe("none");
    t.push.dispose();
  });
});
