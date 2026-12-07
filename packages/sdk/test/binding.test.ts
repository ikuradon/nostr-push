import { type EventTemplate, finalizeEvent, getPublicKey } from "@nostr-push/protocol";
import { describe, expect, it, vi } from "vitest";
import {
  bindSigner,
  MemoryRecordStore,
  NeedsSignerError,
  type Nip07Signer,
  NostrPushClient,
  neverSigner,
  SignerMismatchError,
  SignerUnavailableError,
} from "../src/index.ts";

const keyA = new Uint8Array(32).fill(1);
const keyB = new Uint8Array(32).fill(2);
const A = getPublicKey(keyA);
const B = getPublicKey(keyB);
const template: EventTemplate = { kind: 27235, created_at: 1, tags: [], content: "" };

const keySigner = (key: Uint8Array): Nip07Signer => ({
  getPublicKey: async () => getPublicKey(key),
  signEvent: async (t) => finalizeEvent(t, key),
});

describe("neverSigner", () => {
  it("knows the account but never signs or encrypts", async () => {
    const s = neverSigner(A);
    expect(await s.getPublicKey()).toBe(A);
    await expect(s.signEvent(template)).rejects.toBeInstanceOf(NeedsSignerError);
    await expect(s.nip44?.encrypt(A, "x")).rejects.toBeInstanceOf(NeedsSignerError);
    await expect(s.nip44?.decrypt?.(A, "x")).rejects.toMatchObject({ name: "NeedsSignerError" });
  });
});

describe("bindSigner", () => {
  it("passes the bound account's key and events through", async () => {
    const s = bindSigner(keySigner(keyA), A, () => A);
    expect(await s.getPublicKey()).toBe(A);
    expect(await s.signEvent(template)).toMatchObject({ pubkey: A, kind: 27235 });
  });

  it("refuses a signer that switched account between calls", async () => {
    let key = keyA;
    const s = bindSigner(
      {
        getPublicKey: async () => getPublicKey(key),
        signEvent: async (t) => finalizeEvent(t, key),
      },
      A,
    );
    await s.getPublicKey();
    key = keyB;
    await expect(s.signEvent(template)).rejects.toMatchObject({
      name: "SignerMismatchError",
      expected: A,
      actual: B,
    });
    await expect(s.getPublicKey()).rejects.toBeInstanceOf(SignerMismatchError);
  });

  it.each<[string, string | null | undefined, string]>([
    ["another account", B, B],
    ["signed out", null, ""],
    ["unknown", undefined, ""],
  ])("does not call the signer when the active account is %s", async (_n, active, actual) => {
    const signer = keySigner(keyA);
    const getKey = vi.spyOn(signer, "getPublicKey");
    const sign = vi.spyOn(signer, "signEvent");
    const s = bindSigner(signer, A, () => active);
    await expect(s.getPublicKey()).rejects.toMatchObject({ expected: A, actual });
    await expect(s.signEvent(template)).rejects.toBeInstanceOf(SignerMismatchError);
    expect(getKey).not.toHaveBeenCalled();
    expect(sign).not.toHaveBeenCalled();
  });

  it("refuses an event signed while the active account changed", async () => {
    let active = A;
    const s = bindSigner(
      {
        ...keySigner(keyA),
        signEvent: async (t) => {
          active = B;
          return finalizeEvent(t, keyA);
        },
      },
      A,
      () => active,
    );
    await expect(s.signEvent(template)).rejects.toMatchObject({ actual: B });
  });

  const signed = () => finalizeEvent(template, keyA);
  it.each<[string, () => unknown]>([
    ["a bad signature", () => ({ ...signed(), sig: finalizeEvent(template, keyB).sig })],
    ["content changed after signing", () => ({ ...signed(), content: "forged" })],
    [
      "the account's pubkey on another key's event",
      () => ({
        ...finalizeEvent(template, keyB),
        pubkey: A,
      }),
    ],
    ["no signature", () => ({ ...signed(), sig: undefined })],
    ["nothing", () => undefined],
  ])("refuses an event with %s", async (_n, make) => {
    const s = bindSigner({ ...keySigner(keyA), signEvent: async () => make() as never }, A);
    await expect(s.signEvent(template)).rejects.toBeInstanceOf(SignerMismatchError);
  });

  it("gate G3: refuses an event whose asynchronous verification ended after an account change", async () => {
    let active: string | null = A;
    const pending: ((v: boolean) => void)[] = [];
    const s = bindSigner(keySigner(keyA), A, () => active, {
      verify: () => new Promise<boolean>((r) => pending.push(r)),
    });
    for (const next of [B, null]) {
      active = A;
      const p = s.signEvent(template);
      while (pending.length === 0) {
        await new Promise((r) => setTimeout(r, 1));
      }
      active = next;
      pending.shift()?.(true);
      await expect(p).rejects.toBeInstanceOf(SignerMismatchError);
    }
  });

  it("treats a failing activeAccount callback as no active account", async () => {
    const sign = vi.fn(keySigner(keyA).signEvent);
    const s = bindSigner({ getPublicKey: async () => A, signEvent: sign }, A, () => {
      throw new TypeError("app state not ready");
    });
    await expect(s.getPublicKey()).rejects.toBeInstanceOf(SignerMismatchError);
    await expect(s.signEvent(template)).rejects.toBeInstanceOf(SignerMismatchError);
    expect(sign).not.toHaveBeenCalled();
  });

  it("returns a plain copy of the checked event, not the signer's object", async () => {
    const real = finalizeEvent(template, keyA);
    let reads = 0;
    // A signer object whose content changes after it was read once (checked).
    const tricky = {
      ...real,
      get content() {
        reads++;
        return reads === 1 ? real.content : "swapped";
      },
    };
    const s = bindSigner({ getPublicKey: async () => A, signEvent: async () => tricky }, A);
    const out = await s.signEvent(template);
    expect(out).not.toBe(tricky);
    expect(out.content).toBe(real.content);
    expect(out.content).toBe(real.content);
  });

  it("wraps the signer's own errors, keeping the cause", async () => {
    const cause = new Error("user rejected");
    const reject = async (): Promise<never> => {
      throw cause;
    };
    const s = bindSigner(
      { getPublicKey: reject, signEvent: reject, nip44: { encrypt: reject } },
      A,
    );
    for (const call of [
      () => s.getPublicKey(),
      () => s.signEvent(template),
      () => s.nip44?.encrypt(A, "x"),
    ]) {
      await expect(call()).rejects.toMatchObject({ name: "SignerUnavailableError", cause });
    }
  });

  it("wraps a synchronous throw (no signer at window.nostr)", async () => {
    const s = bindSigner(
      {
        ...keySigner(keyA),
        getPublicKey: () => {
          throw new Error("no signer");
        },
      },
      A,
    );
    await expect(s.getPublicKey()).rejects.toBeInstanceOf(SignerUnavailableError);
  });

  it("never wraps NeedsSignerError or SignerMismatchError", async () => {
    await expect(bindSigner(neverSigner(A), A).signEvent(template)).rejects.toBeInstanceOf(
      NeedsSignerError,
    );
    const nested = bindSigner(bindSigner(keySigner(keyB), B), A);
    await expect(nested.getPublicKey()).rejects.toBeInstanceOf(SignerMismatchError);
    const mismatch = new SignerMismatchError(A, B);
    const s = bindSigner(
      {
        ...keySigner(keyA),
        signEvent: async () => {
          throw mismatch;
        },
      },
      A,
    );
    await expect(s.signEvent(template)).rejects.toBe(mismatch);
  });

  it("a verifier that timed out is no verdict: unavailable (verifierTimeout), not another account", async () => {
    const timeout = new DOMException("slow", "TimeoutError");
    const s = bindSigner(keySigner(keyA), A, undefined, {
      verify: () => Promise.reject(timeout),
    });
    await expect(s.signEvent(template)).rejects.toMatchObject({
      name: "SignerUnavailableError",
      detail: "verifierTimeout",
      cause: timeout,
    });
    const broken = bindSigner(keySigner(keyA), A, undefined, {
      verify: () => Promise.reject(new Error("broken")),
    });
    await expect(broken.signEvent(template)).rejects.toBeInstanceOf(SignerMismatchError);
    // Another account's event is refused before the verifier is asked.
    const other = bindSigner(keySigner(keyB), A, undefined, {
      verify: () => Promise.reject(timeout),
    });
    await expect(other.signEvent(template)).rejects.toBeInstanceOf(SignerMismatchError);
  });

  it("an account change during a verifier that then times out wins over the timeout", async () => {
    let active = A;
    const s = bindSigner(keySigner(keyA), A, () => active, {
      verify: () => {
        active = getPublicKey(keyB);
        return Promise.reject(new DOMException("slow", "TimeoutError"));
      },
    });
    await expect(s.signEvent(template)).rejects.toMatchObject({
      name: "SignerMismatchError",
      actual: getPublicKey(keyB),
    });
  });

  it("has nip44.encrypt only when the signer has it", async () => {
    expect(bindSigner(keySigner(keyA), A).nip44).toBeUndefined();
    const s = bindSigner(
      { ...keySigner(keyA), nip44: { encrypt: async (p, t) => `${p}:${t}` } },
      A,
    );
    expect(await s.nip44?.encrypt(B, "x")).toBe(`${B}:x`);
  });

  it("sends nothing through the client when the signer is another account", async () => {
    const fetch = vi.fn();
    const client = new NostrPushClient({
      gateway: "https://push.example.com",
      store: new MemoryRecordStore(),
      signer: bindSigner(keySigner(keyB), A),
      fetch,
    });
    await expect(client.pubkey()).rejects.toBeInstanceOf(SignerMismatchError);
    expect(fetch).not.toHaveBeenCalled();
  });
});
