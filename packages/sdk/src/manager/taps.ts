/**
 * The tap pipeline (design §7): cold taps (the `#nostr-push-tap=<id>` fragment) and warm taps
 * (`nostr-push:click` messages) become `NotificationClick`s. An event click is fetched only from
 * approved relays, every candidate is verified by the SDK, and `checkTappedEvent` is the final
 * gate. Control, test, wake and DM clicks are never fetched.
 */
import { isLowerHex, type NostrEvent } from "@nostr-push/protocol";
import { type NotificationRouting, TAP_TTL_SECONDS, tapKey } from "@nostr-push/sw/store";
import { queryVerified } from "../relays.ts";
import {
  type checkTappedEventWith,
  type StoredTap,
  TAP_FRAGMENT_PARAM,
  type TapTarget,
  takeNotificationTap,
  tapIdFromHash,
} from "../tap.ts";
import type { Verifier } from "../verifier.ts";
import { withTimeout } from "./platform.ts";
import { approvedRelays, type RelayCtx } from "./relay-source.ts";
import type { NotificationClick, RelaySource } from "./types.ts";

export interface TapCtx extends RelayCtx {
  readonly relaySource: RelaySource | undefined;
  readonly tapTimeouts: { account: number; relays: number; fetch: number };
  readonly verifier: Verifier;
  account(): string | null | undefined;
  /** Resolves once the active account is `account`, or after `ms`. */
  whenAccount(account: string, ms: number): Promise<void>;
  sync(account: string): void;
  /** The categories whose clicks are fetched, what their events have to pass, and where they lead. */
  tapTakes(category: unknown): category is string;
  tapCheck: typeof checkTappedEventWith;
  tapTarget(event: NostrEvent, category: string): TapTarget | undefined;
}

const TYPES: readonly string[] = ["event", "test", "wake", "activation", "expiring", "generic"];

/** The routing of a tap as a click: never fetched unless it is a public event of an account. */
export const runTap = async (
  ctx: TapCtx,
  routing: Partial<NotificationRouting>,
  source: NotificationClick["source"],
): Promise<NotificationClick> => {
  const to = isLowerHex(routing.to, 32) ? routing.to : null;
  const { id, kind, category } = routing;
  const type = (
    TYPES.includes(routing.type as string) ? routing.type : "generic"
  ) as NotificationClick["type"];
  const click = (extra: Partial<NotificationClick> = {}): NotificationClick => ({
    source,
    account: to,
    forActiveAccount: false, // set when delivered
    type,
    ...(typeof category === "string" ? { category } : {}),
    ...extra,
  });
  const failed = (failure: NonNullable<NotificationClick["failure"]>): NotificationClick => {
    if (to) {
      ctx.sync(to);
    }
    return click({ failure });
  };
  if (type !== "event" || category === "dm") {
    return click();
  }
  if (!to || !isLowerHex(id, 32) || !Number.isSafeInteger(kind) || !ctx.tapTakes(category)) {
    return failed("invalid");
  }
  const t = ctx.tapTimeouts;
  await ctx.whenAccount(to, t.account);
  if (ctx.account() !== to || ctx.signal.aborted) {
    return click({ failure: "otherAccount" });
  }
  const relays = await approvedRelays(
    ctx,
    ctx.relaySource,
    to,
    typeof routing.gateway === "string" ? routing.gateway : null,
    t.relays,
  );
  if (relays.length === 0) {
    return failed("noRelays");
  }
  const [found] = await queryVerified(ctx.fetcher(), { ids: [id], limit: 1 }, relays, {
    timeoutMs: t.fetch,
    verify: ctx.verifier,
    first: true,
    signal: ctx.signal,
  });
  // The final check is bounded too: a verifier that hangs here ends as notFound.
  const check =
    found &&
    (await withTimeout(
      ctx.tapCheck(
        { id, to, kind: kind as number, category },
        found.event,
        { fetchedFrom: found.relay, approvedRelays: relays },
        ctx.verifier,
      ),
      t.fetch,
      "tap",
    ).catch(() => undefined));
  if (!check) {
    return failed("notFound");
  }
  if (!check.ok) {
    return failed("invalid");
  }
  const target = ctx.tapTarget(found.event, category);
  return click({ verified: found, ...(target ? { target } : {}) });
};

/**
 * A cold tap from `href`: without a tap id, `undefined`. Otherwise the fragment is removed
 * first (`clear` gets the URL without it), then the stored tap is taken and run.
 */
export const coldTap = async (
  ctx: TapCtx,
  href: string,
  clear: (url: URL) => unknown,
): Promise<{ click: Promise<NotificationClick> } | undefined> => {
  const url = new URL(href);
  const id = tapIdFromHash(url.hash);
  if (!id) {
    return undefined;
  }
  const rest = new URLSearchParams(url.hash.slice(1));
  rest.delete(TAP_FRAGMENT_PARAM);
  url.hash = rest.toString();
  // A manager disposed right after start() leaves the fragment and the record alone.
  await undefined;
  if (ctx.signal.aborted) {
    return undefined;
  }
  try {
    await clear(url);
  } catch {
    // The tap is still handled.
  }
  if (ctx.signal.aborted) {
    return undefined;
  }
  const now = Math.floor(ctx.now() / 1000);
  let stored: StoredTap | undefined;
  let tap: StoredTap | undefined;
  try {
    stored = await ctx.store().getValue(tapKey(id));
    tap = await takeNotificationTap(ctx.store(), id, now);
  } catch {
    // Unreadable: no record.
  }
  return {
    click: tap
      ? runTap(ctx, tap, "cold")
      : Promise.resolve({
          source: "cold",
          account: null,
          forActiveAccount: false,
          type: "generic",
          // A record another tab took meanwhile is no record here.
          failure: stored && now - stored.shownAt > TAP_TTL_SECONDS ? "expired" : "noRecord",
        }),
  };
};
