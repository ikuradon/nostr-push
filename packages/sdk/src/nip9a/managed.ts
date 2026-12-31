/**
 * The managed API with relays that call (NIP-9A), around an unchanged `Manager`. Signs only in
 * `connectRelays()` and after an edit of the categories, both from a tap and after the app's
 * `confirmSignatures`; in the background it asks, re-sends what is signed and never prompts.
 */
import { type GatewayMetadata, type Nip07Signer, randomId, sameRelay } from "@nostr-push/protocol";
import { neverSigner } from "../binding.ts";
import { NostrPushError, SignerMismatchError } from "../errors.ts";
import type { Manager } from "../manager/core.ts";
import { notEnabled } from "../manager/lifecycle.ts";
import { approvedRelays } from "../manager/relay-source.ts";
import { type LoadedGateway, pushSettingsOf } from "../manager/settings.ts";
import type { BroadcastChannelLike } from "../manager/types.ts";
import {
  classifyError,
  type FailOutcome,
  fail,
  type Outcome,
  ok,
  safeSummary,
} from "../outcome.ts";
import { lookAt, lookIsDue, maxRelays } from "./look.ts";
import {
  editRecord,
  editRegistration,
  type Nip9aRecord,
  type Registration,
  readRecord,
  recordedAccounts,
  registrationsAt,
} from "./record.ts";
import { harmless, hasQuotes, usableCallback, type Wanted, wantedOf } from "./registration.ts";
import { resendIsDue, type SendCtx, send, signAndSend } from "./send.ts";
import type {
  ConnectResult,
  Nip9aHooks,
  Nip9aPushState,
  Nip9aState,
  SignatureAsk,
} from "./types.ts";
import { GATEWAY_SIGNATURES, type Plan, planOf, stateOf, viewOf } from "./view.ts";

/** Not the manager's channel: older copies of the SDK in other tabs listen there. */
const CHANNEL = "nostr-push nip9a";
const HOUR_MS = 3_600_000;
/** A relay that checks the address only after its `OK` gets this long before the second look. */
const CHECK_AGAIN_MS = 2_000;

/** The active account's live subscription at the loaded gateway. */
interface Here {
  account: string;
  gw: LoadedGateway;
  api: string;
  sub: string;
  wanted: Wanted;
}

/** A registration under way. */
interface Run {
  key: string;
  /** The categories changed meanwhile: look once more at the end. */
  again: boolean;
  result: Promise<Outcome<ConnectResult>>;
}

const accepts = (meta: GatewayMetadata): boolean => meta.accepts_nip9a === true;

/**
 * A failed step as the app called it (the same object is the manager's `lastOutcome`): without
 * the answer behind it, which may hold addresses, and without the advice for a full account (the
 * limit here is one of relays).
 */
const own = (out: FailOutcome, op: string): FailOutcome => {
  delete out.cause;
  if (out.action === "deleteStale") {
    out.action = "none";
  }
  return Object.assign(out, { op });
};

/**
 * `signer` for `n` signatures: the client signs a refused request once more, and nobody agreed
 * to that one. The refusal it answers then is the outcome.
 */
const atMost = (n: number, signer: Nip07Signer): Nip07Signer => {
  let left = n;
  return {
    ...signer,
    signEvent: async (template) => {
      if (left-- <= 0) {
        throw new NostrPushError(401, { error: "auth" });
      }
      return signer.signEvent(template);
    },
  };
};

const freezeAll = <T>(v: T): T => {
  if (typeof v === "object" && v !== null && !Object.isFrozen(v)) {
    Object.freeze(v);
    Object.values(v).forEach(freezeAll);
  }
  return v;
};

export class Nip9aManager {
  readonly #m: Manager;
  readonly #hooks: Nip9aHooks;
  readonly #log: ((op: string, summary: string) => void) | undefined;
  readonly #listeners = new Set<(s: Nip9aPushState) => void>();
  readonly #unsubscribe: () => void;
  #snapshot: Nip9aPushState;
  /** The record of `account`, as read or written last. */
  #cache: { account: string; record: Nip9aRecord } | undefined;
  /** The subscriptions of `account` with quotes on, by the routing records when these were read last. */
  #quoting: ReadonlySet<string> = new Set();
  #run: Run | undefined;
  #channel: BroadcastChannelLike | undefined;
  #started = false;
  #ticking = false;
  /** The subscription the last background run was for, and when (ms). */
  #ticked: { key: string; at: number } | undefined;

  constructor(m: Manager, hooks: Nip9aHooks, log?: (op: string, summary: string) => void) {
    this.#m = m;
    this.#hooks = hooks;
    this.#log = log;
    this.#snapshot = Object.freeze({ ...m.state, nip9a: this.#view() });
    this.#unsubscribe = m.subscribe(() => this.#changed());
  }

  // ---- state ----

  #here(): Here | undefined {
    const { status, account } = this.#m.state;
    const gw = this.#m.gateway();
    if (status !== "on" || typeof account !== "string" || !gw) {
      return undefined;
    }
    const a = this.#m.cached()?.accounts[account];
    return a?.sub && a.applied?.id === a.sub
      ? {
          account,
          gw,
          api: gw.api,
          sub: a.sub,
          wanted: wantedOf(a.applied, this.#quoting.has(a.sub)),
        }
      : undefined;
  }

  #same(here: Here): boolean {
    const now = this.#here();
    return now?.account === here.account && now.sub === here.sub && now.api === here.api;
  }

  #view(): Nip9aState | null {
    if (this.#m.state.status !== "on") {
      return null;
    }
    const busy = this.#run !== undefined;
    const here = this.#here();
    if (here && !accepts(here.gw.meta)) {
      return stateOf("notOffered");
    }
    const record = here && this.#recordOf(here.account);
    if (!here || !record) {
      return stateOf("unknown", { busy });
    }
    return viewOf(
      record.on && registrationsAt(record, here),
      record.look,
      here.wanted,
      maxRelays(here.gw.meta),
      this.#seconds(),
      busy,
    );
  }

  #seconds(): number {
    return Math.floor(this.#m.now() / 1000);
  }

  #recordOf(account: string): Nip9aRecord | undefined {
    return this.#cache?.account === account ? this.#cache.record : undefined;
  }

  #emit(): void {
    const base = this.#m.state;
    const nip9a = this.#view();
    const { nip9a: was, ...rest } = this.#snapshot;
    const sameBase = (Object.keys(base) as (keyof typeof base)[]).every((k) => rest[k] === base[k]);
    const sameView = JSON.stringify(was) === JSON.stringify(nip9a);
    if (sameBase && sameView) {
      return;
    }
    this.#snapshot = Object.freeze({ ...base, nip9a: sameView ? was : freezeAll(nip9a) });
    for (const l of [...this.#listeners]) {
      try {
        l(this.#snapshot);
      } catch {
        // A listener's error is its own.
      }
    }
  }

  /** The manager's state changed: another account's record is needed, or an hour has passed. */
  #changed(): void {
    const { status, account, busy } = this.#m.state;
    const other = this.#cache?.account !== account;
    if (other) {
      // Also for an account without push: what is kept of the last one grows old meanwhile.
      this.#cache = undefined;
    }
    if (status === "on" && (other || busy === null)) {
      // Also after each operation: it may have found quotes on or off, which the state does not show.
      void this.#reload();
    }
    this.#emit();
    void this.#tick();
  }

  getSnapshot = (): Nip9aPushState => this.#snapshot;

  subscribe = (listener: (s: Nip9aPushState) => void): (() => void) => {
    this.#listeners.add(listener);
    listener(this.#snapshot);
    return () => {
      this.#listeners.delete(listener);
    };
  };

  // ---- the record ----

  async #load(account: string): Promise<Nip9aRecord> {
    const store = this.#m.store();
    const records = await store.listRecords();
    // Last, so that no edit of it comes in between.
    const record = await readRecord(store, account);
    if (this.#m.account() === account) {
      this.#cache = { account, record };
      this.#quoting = new Set(
        records.filter((r) => r.to === account && hasQuotes(r.preferences)).map((r) => r.sub),
      );
      this.#emit();
    }
    return record;
  }

  #reload = async (): Promise<void> => {
    const account = this.#m.account();
    if (typeof account === "string" && !this.#m.signal.aborted) {
      await this.#load(account).catch(() => undefined);
      void this.#tick();
    }
  };

  async #edit(
    account: string,
    fn: (cur: Nip9aRecord) => Nip9aRecord | undefined,
  ): Promise<boolean> {
    const { written, record } = await editRecord(this.#m.store(), account, fn);
    if (this.#m.account() === account) {
      this.#cache = { account, record };
    }
    if (written) {
      try {
        this.#openChannel()?.postMessage({ type: "state" });
      } catch {
        // Other tabs read it when they look next.
      }
    }
    this.#emit();
    return written;
  }

  #openChannel(): BroadcastChannelLike | undefined {
    if (!this.#channel && !this.#m.signal.aborted) {
      this.#channel = this.#m.platform.broadcastChannel?.(CHANNEL);
    }
    return this.#channel;
  }

  #sendCtx(account: string): SendCtx {
    return {
      hooks: this.#hooks,
      fetch: this.#m.platform.fetch,
      now: () => this.#m.now(),
      signal: this.#m.signal,
      edit: (fn) => this.#edit(account, fn),
    };
  }

  // ---- background (never signs) ----

  async start(): Promise<void> {
    if (!this.#started) {
      this.#started = true;
      try {
        this.#openChannel()?.addEventListener("message", () => void this.#reload());
      } catch {
        // Without a channel each tab reads for itself.
      }
    }
    await this.#m.start();
    await this.#forgetEnded().catch(() => undefined);
    await this.#tick();
  }

  /** Push may have been turned off by a copy of the SDK that does not know this record. */
  async #forgetEnded(): Promise<void> {
    const store = this.#m.store();
    for (const account of await recordedAccounts(store)) {
      const sub = (await readRecord(store, account)).on?.sub;
      if (sub !== undefined && !(await this.#m.read()).accounts[account]?.enabled) {
        await this.#forget(account, sub);
      }
    }
  }

  async #tick(): Promise<void> {
    const here = this.#here();
    if (!this.#started || this.#ticking || !here || !accepts(here.gw.meta)) {
      return;
    }
    const key = JSON.stringify([here.account, here.api, here.sub]);
    const now = this.#m.now();
    if (this.#ticked?.key === key && now - this.#ticked.at < HOUR_MS) {
      return;
    }
    this.#ticked = { key, at: now };
    this.#ticking = true;
    try {
      await this.#look(here, false);
      if (registrationsAt(await this.#load(here.account), here).length > 0) {
        if ((await this.#diagnose(here)) && (await this.#resend(here))) {
          await this.#diagnose(here);
        }
      }
    } catch {
      // Tried again in an hour.
    } finally {
      this.#ticking = false;
      this.#emit();
      // For an account that became active meanwhile; otherwise it is not due.
      void this.#tick();
    }
  }

  async #look(here: Here, now: boolean): Promise<Nip9aRecord> {
    const record = await this.#load(here.account);
    if (!now && !lookIsDue(record.look, this.#m.now())) {
      return record;
    }
    const approved = await approvedRelays(
      this.#m,
      this.#m.relaySource,
      here.account,
      here.gw.origin,
      this.#m.tapTimeouts.relays,
    );
    const look = await lookAt(
      this.#m.platform.fetch,
      here.gw.meta,
      approved,
      registrationsAt(record, here).map((r) => r.url),
      record.look,
      this.#m.now(),
    );
    await this.#edit(here.account, (cur) => ({ ...cur, look }));
    return { ...record, look };
  }

  /**
   * Asks the gateway (with the token) whether the relays fetched the challenge. False: it takes no
   * calls now.
   */
  async #diagnose(here: Here): Promise<boolean> {
    const before = registrationsAt(await this.#load(here.account), here);
    const client = this.#m.client(neverSigner(here.account), here.gw, here.account);
    const { relays } = await client.diagnostics(here.sub);
    const entryOf = (reg: Registration) =>
      relays.find((r) => r.state.callback && sameRelay(r.url, reg.url));
    if (!before.every(entryOf)) {
      // It says nothing of relays while the operator has calls turned off, and keeps their
      // addresses. This page may have read its metadata before that.
      const gw = await this.#m.loadGateway(here.gw.origin);
      if ("ok" in gw || !accepts(gw.meta)) {
        return false;
      }
    }
    for (const reg of before) {
      const entry = entryOf(reg);
      const said = entry?.state.callback;
      const state =
        said === "callback-verified" ? "on" : said === "callback-degraded" ? "degraded" : "pending";
      // It had fetched the challenge and now has not, or the gateway does not know it any more.
      const lost =
        !entry ||
        (state === "pending" && reg.callbackState !== undefined && reg.callbackState !== "pending");
      const message = harmless(entry?.message, reg.callback);
      await this.#edit(
        here.account,
        editRegistration(reg, ({ gatewayMessage: _, ...cur }) =>
          lost
            ? { url: cur.url, d: cur.d, callback: cur.callback, lost: true }
            : cur.callbackState === state && reg.gatewayMessage === message
              ? undefined
              : { ...cur, callbackState: state, ...(message ? { gatewayMessage: message } : {}) },
        ),
      );
    }
    return true;
  }

  /** Whether anything was due. */
  async #resend(here: Here): Promise<boolean> {
    const regs = registrationsAt(await this.#load(here.account), here);
    const sent = await Promise.all(
      regs.map(async (reg) => {
        const now = this.#m.now();
        const mine = await this.#edit(
          here.account,
          editRegistration(reg, (cur) =>
            resendIsDue(cur, now) ? { ...cur, triedAt: now } : undefined,
          ),
        );
        if (mine) {
          await send(this.#sendCtx(here.account), reg, false);
        }
        return mine;
      }),
    );
    return sent.includes(true);
  }

  // ---- from a tap ----

  /** One run at a time for a subscription; an edit that arrives during it is looked at after it. */
  connect(reason: SignatureAsk["reason"]): Promise<Outcome<ConnectResult>> {
    const { account } = this.#m.state;
    const key = JSON.stringify([account, this.#here()?.sub]);
    const running = this.#run;
    if (running?.key === key) {
      running.again ||= reason === "categories";
      return running.result;
    }
    const run: Run = { key, again: false, result: this.#connectLoop(reason, () => run.again) };
    // `#connectLoop` clears `#run` in a later turn, never before this line.
    this.#run = run;
    const done = () => {
      if (this.#run === run) {
        this.#run = undefined;
      }
      this.#emit();
    };
    run.result.then(done, done);
    this.#emit();
    return run.result;
  }

  async #connectLoop(
    reason: SignatureAsk["reason"],
    again: () => boolean,
  ): Promise<Outcome<ConnectResult>> {
    await Promise.resolve();
    let out = await this.#connect(reason).catch(
      (e: unknown): Outcome<ConnectResult> => classifyError(e),
    );
    const here = this.#here();
    if (out.ok && again() && here && (await this.#stale(here).catch(() => false))) {
      const next = await this.#connect("categories").catch(() => undefined);
      out = next?.ok ? next : out;
    }
    this.#note(
      "connectRelays",
      out.ok ? `ok ${out.value.done.length} missing ${out.value.missing.length}` : safeSummary(out),
    );
    return out;
  }

  /** After an edit from a tap: the relays follow, if the user connected them. */
  async sync(): Promise<void> {
    const here = this.#here();
    if (!here || !accepts(here.gw.meta)) {
      return;
    }
    if (await this.#stale(here)) {
      await this.connect("categories");
    }
  }

  /** Connected, and something needs a signature. */
  async #stale(here: Here): Promise<boolean> {
    const record = await this.#load(here.account);
    return record.on !== undefined && this.#plan(record, here).signatures > 0;
  }

  #plan(record: Nip9aRecord, here: Here): Plan {
    return planOf(
      registrationsAt(record, here),
      record.look,
      // `here` can be from before `record` was read, and quotes come with that.
      this.#wantedNow(here),
      maxRelays(here.gw.meta),
      this.#seconds(),
    );
  }

  async #connect(reason: SignatureAsk["reason"]): Promise<Outcome<ConnectResult>> {
    await this.#m.loaded();
    const here = this.#here();
    if (!here) {
      return this.#m.state.status === "on" ? fail("retryLater") : notEnabled();
    }
    if (!accepts(here.gw.meta)) {
      return fail("refused", { detail: "notOffered" });
    }
    const { account } = here;
    const record = reason === "connect" ? await this.#look(here, true) : await this.#load(account);
    const plan = this.#plan(record, here);
    if (plan.targets.length === 0 && !plan.patch) {
      return ok({ done: [], missing: [] });
    }
    if (plan.signatures > 0) {
      const { signatures, sign: relays } = plan;
      const yes = await Promise.resolve()
        .then(() => this.#hooks.confirmSignatures({ signatures, relays: [...relays], reason }))
        .catch(() => false);
      if (yes !== true) {
        return fail("cancelled");
      }
      // Waits for a signer that is still starting; the addresses need the lock.
      const step = await this.#m.withClient(async (_client, low) => {
        if (low.account !== account || !this.#same(here)) {
          throw new SignerMismatchError(account, low.account);
        }
        if (!plan.patch) {
          return true;
        }
        const signer = atMost(GATEWAY_SIGNATURES, low.signer);
        const client = this.#m.client(signer, here.gw, account);
        const ds = new Map<string, string>();
        const settings = await client.modify(
          here.sub,
          (cur) => {
            for (const url of plan.targets) {
              const reg = registrationsAt(record, here).find((r) => r.url === url && !r.lost);
              // A `d` never goes with another address.
              const kept = reg && cur.callbacks?.[url] === reg.callback;
              ds.set(url, kept ? reg.d : randomId(128));
            }
            const nip9a = [...ds].map(([url, d]) => ({ url, d, refetch: true }));
            return { relays: { ...cur.relays, nip9a } };
          },
          // One attempt: a second would ask for signatures nobody agreed to.
          1,
        );
        await this.#keep(here, ds, settings.callbacks ?? {});
        await low.commit({ applied: { ...pushSettingsOf(settings), relays: settings.relays } });
        const given = registrationsAt(await this.#load(account), here);
        return given.length > 0 || plan.targets.length === 0;
      });
      if (!step.ok) {
        return own(step, "connectRelays");
      }
      if (!step.value) {
        return fail("refused", { detail: "notOffered" });
      }
    }
    if (!this.#same(here)) {
      // Turned off (or another account is active) while the addresses were given out.
      await this.ended(account);
      return fail("cancelled");
    }
    const regs = registrationsAt(await this.#load(account), here);
    const toSign = regs.filter((r) => plan.sign.includes(r.url));
    const ctx = this.#sendCtx(account);
    const waiting = regs.filter(
      (r) => !toSign.includes(r) && r.event && r.taken?.id !== r.event.id,
    );
    await Promise.all([
      signAndSend(ctx, account, this.#m.boundSigner(account), toSign, () => this.#wantedNow(here)),
      ...waiting.map((r) => send(ctx, r, true)),
    ]);
    await this.#check(here);
    const after = registrationsAt(await this.#load(account), here);
    const took = (url: string) =>
      after.some((r) => r.url === url && r.taken !== undefined && r.taken.id === r.event?.id);
    return ok({
      done: plan.targets.filter(took),
      missing: plan.targets.filter((url) => !took(url)),
    });
  }

  #wantedNow(here: Here): Wanted {
    const now = this.#here();
    return now?.sub === here.sub ? now.wanted : here.wanted;
  }

  /** The gateway's addresses, written down before anything is signed. */
  #keep(
    here: Here,
    ds: ReadonlyMap<string, string>,
    callbacks: Record<string, string>,
  ): Promise<boolean> {
    return this.#edit(here.account, (cur) => {
      const old = registrationsAt(cur, here);
      const relays = [...ds].flatMap(([url, d]): Registration[] => {
        const callback = callbacks[url];
        if (!usableCallback(callback)) {
          return [];
        }
        const same = old.find((r) => r.url === url && r.d === d && r.callback === callback);
        return [same ?? { url, d, callback }];
      });
      return relays.length === 0 && ds.size > 0
        ? undefined
        : { ...cur, on: { api: here.api, sub: here.sub, relays } };
    });
  }

  /** Whether the relays fetched the challenge; once more a little later for one that is slow. */
  async #check(here: Here): Promise<void> {
    for (const wait of [0, CHECK_AGAIN_MS]) {
      const regs = registrationsAt(await this.#load(here.account), here);
      if (!regs.some((r) => r.taken && (r.callbackState ?? "pending") === "pending")) {
        return;
      }
      await new Promise((r) => setTimeout(r, wait));
      if (this.#m.signal.aborted) {
        return;
      }
      // Without an answer the state stays `pending` and is asked for again in the background.
      await this.#diagnose(here).catch(() => undefined);
    }
  }

  async disconnect(): Promise<Outcome> {
    await this.#m.loaded();
    const here = this.#here();
    if (!here) {
      return this.#m.state.status === "on" ? fail("retryLater") : notEnabled();
    }
    const { account, sub } = here;
    if (registrationsAt(await this.#load(account), here).length > 0) {
      const step = await this.#m.withClient(async (client, low) => {
        if (low.account !== account || !this.#same(here)) {
          throw new SignerMismatchError(account, low.account);
        }
        const settings = await client.modify(sub, (cur) =>
          cur.relays.nip9a.length > 0 ? { relays: { ...cur.relays, nip9a: [] } } : undefined,
        );
        await low.commit({ applied: { ...pushSettingsOf(settings), relays: settings.relays } });
      });
      if (!step.ok) {
        return own(step, "disconnectRelays");
      }
    }
    await this.#edit(account, ({ on: _, ...rest }) => rest);
    this.#note("disconnectRelays", "ok");
    return ok(undefined);
  }

  /** Push was turned off: its addresses end with it. */
  async ended(account: string): Promise<void> {
    if (!(await this.#m.read()).accounts[account]?.enabled) {
      await this.#edit(account, ({ on, ...rest }) => (on ? rest : undefined));
    }
  }

  async #forget(account: string, sub: string): Promise<void> {
    await this.#edit(account, ({ on, ...rest }) => (on?.sub === sub ? rest : undefined));
  }

  #note(op: string, summary: string): void {
    try {
      this.#log?.(op, summary);
    } catch {
      // The log sink's error is its own.
    }
  }

  dispose(): void {
    this.#unsubscribe();
    this.#listeners.clear();
    this.#m.dispose();
    try {
      this.#channel?.close();
    } catch {
      // Best effort.
    }
    this.#channel = undefined;
  }
}
