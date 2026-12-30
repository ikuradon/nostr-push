/** Signing registrations and sending each to its relay alone. */
import type { Nip07Signer, NostrEvent } from "@nostr-push/protocol";
import { withTimeout } from "../manager/platform.ts";
import { calls } from "./look.ts";
import { editRegistration, type Nip9aRecord, type Registration } from "./record.ts";
import { harmless, kindsOf, registrationTemplate, type Wanted } from "./registration.ts";
import type { Nip9aHooks, Nip9aProblem } from "./types.ts";

const PUBLISH_TIMEOUT_MS = 15_000;
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
/** The same event goes out again this long after the relay took it. */
const RESEND_MS = 7 * DAY_MS;

export interface SendCtx {
  hooks: Nip9aHooks;
  fetch: typeof fetch;
  /** ms. */
  now(): number;
  signal: AbortSignal | undefined;
  /** Edits the account's record in one transaction; `false`: nothing was written. */
  edit(fn: (cur: Nip9aRecord) => Nip9aRecord | undefined): Promise<boolean>;
}

/** Runs a hook of the app: bounded, and what it throws is dropped (it may quote the event). */
const ask = async <T>(
  ctx: SendCtx,
  call: (signal: AbortSignal) => Promise<T>,
): Promise<T | undefined> => {
  const ctl = new AbortController();
  const stop = () => ctl.abort();
  ctx.signal?.addEventListener("abort", stop);
  try {
    return await withTimeout(
      Promise.resolve().then(() => call(ctl.signal)),
      PUBLISH_TIMEOUT_MS,
      "relay",
    );
  } catch {
    return undefined;
  } finally {
    ctx.signal?.removeEventListener("abort", stop);
    stop();
  }
};

type Answer = { problem?: { type: Nip9aProblem; message: string | null } };
const no = (type: Nip9aProblem, message: string | null = null): Answer => ({
  problem: { type, message },
});

const deliver = async (
  ctx: SendCtx,
  reg: Registration,
  event: NostrEvent,
  interactive: boolean,
): Promise<Answer> => {
  // Asked again each time: a relay that has given NIP-9A up would show the event to everybody.
  const offered = await calls(ctx.fetch, reg.url);
  if (!offered) {
    return no(offered === false ? "notOffered" : "noAnswer");
  }
  const copy = () => structuredClone(event);
  const said = await ask(ctx, (signal) =>
    ctx.hooks.publish(reg.url, copy(), { interactive, signal }),
  );
  if (typeof said?.ok !== "boolean") {
    return no("noAnswer");
  }
  const text = typeof said.message === "string" ? said.message : "";
  // NIP-01's prefixes: `duplicate:` means it has the event, `rate-limited:` says nothing of it.
  if (!said.ok && !text.startsWith("duplicate:")) {
    return no(
      text.startsWith("rate-limited:") ? "noAnswer" : "refused",
      harmless(text, reg.callback),
    );
  }
  const readBack = interactive ? ctx.hooks.readBack?.bind(ctx.hooks) : undefined;
  const held =
    readBack &&
    (await ask(ctx, (signal) =>
      readBack(
        reg.url,
        { kinds: [event.kind], authors: [event.pubkey], "#d": [reg.d] },
        { signal },
      ),
    ));
  return held === undefined || held?.id === event.id ? {} : no("notHeld");
};

/** Sends the registration's event and writes down what came of it. */
export const send = async (
  ctx: SendCtx,
  reg: Registration,
  interactive: boolean,
): Promise<void> => {
  const event = reg.event;
  if (!event) {
    return;
  }
  const { problem } = await deliver(ctx, reg, event, interactive);
  await ctx.edit(
    editRegistration(reg, (cur) => {
      if (cur.event?.id !== event.id) {
        return undefined; // A newer revision was signed meanwhile: its answer counts.
      }
      const { taken, problem: _, ...rest } = cur;
      if (!problem) {
        return { ...rest, taken: { id: event.id, kinds: kindsOf(event), at: ctx.now() } };
      }
      // The last word counts: a relay that refuses what it once took has it no longer. A new
      // revision it refuses leaves the older one in place.
      const lostIt =
        problem.type === "notOffered" || (problem.type !== "noAnswer" && taken?.id === event.id);
      return { ...rest, ...(taken && !lostIt ? { taken } : {}), problem };
    }),
  );
};

/**
 * Signs a new revision for each of `regs`, one after the other, and sends each as soon as it is
 * signed. The first refusal of the signer (or no answer) ends the asking; the rest is marked.
 */
export const signAndSend = async (
  ctx: SendCtx,
  user: string,
  signer: Nip07Signer | undefined,
  regs: readonly Registration[],
  wanted: () => Wanted,
): Promise<void> => {
  const sending: Promise<void>[] = [];
  let asking = signer !== undefined;
  for (const reg of regs) {
    const now = ctx.now();
    const event = asking
      ? await sign(signer as Nip07Signer, user, reg, wanted(), Math.floor(now / 1000))
      : undefined;
    asking = event !== undefined;
    const written = await ctx.edit(
      editRegistration(reg, ({ problem: _, ...cur }) =>
        event
          ? { ...cur, event, triedAt: now }
          : { ...cur, problem: { type: "signature", message: null } },
      ),
    );
    if (!written) {
      break; // Turned off meanwhile: nothing more is signed, and this one is not sent.
    }
    if (event) {
      sending.push(send(ctx, { ...reg, event }, true));
    }
  }
  await Promise.all(sending);
};

const sign = async (
  signer: Nip07Signer,
  user: string,
  reg: Registration,
  wanted: Wanted,
  now: number,
): Promise<NostrEvent | undefined> => {
  // Relays keep the newest; a clock set back must not make this one older than the last.
  const at = Math.max(now, (reg.event?.created_at ?? 0) + 1);
  const template = registrationTemplate(user, reg, wanted, at);
  try {
    const event = await signer.signEvent(structuredClone(template));
    // Another address or other filters than those asked for would go out in the user's name.
    return event.kind === template.kind &&
      event.content === template.content &&
      JSON.stringify(event.tags) === JSON.stringify(template.tags)
      ? event
      : undefined;
  } catch {
    return undefined;
  }
};

/** Whether the event may go out again without anybody asking. */
export const resendIsDue = (reg: Registration, now: number): boolean => {
  if (!reg.event || reg.lost) {
    return false;
  }
  const since = now - (reg.triedAt ?? 0);
  return reg.taken?.id === reg.event.id
    ? now - reg.taken.at >= RESEND_MS && since >= HOUR_MS
    : since >= (reg.problem?.type === "refused" ? DAY_MS : HOUR_MS);
};
