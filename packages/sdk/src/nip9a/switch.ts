/** Step 5 of `switchGateway`: the relays that called the old gateway are told of the new one. */
import { type Nip9aRelay, randomId } from "@nostr-push/protocol";
import { bindSignerWith } from "../binding.ts";
import { withTimeout } from "../manager/platform.ts";
import { managedOf } from "../manager/state.ts";
import type { SwitchNip9a, SwitchNip9aContext } from "../switch.ts";
import { calls, eligible, maxRelays } from "./look.ts";
import { editRecord, type Registration, readRecord, recordKey } from "./record.ts";
import { hasQuotes, usableCallback, wantedOf } from "./registration.ts";
import { signAndSend } from "./send.ts";
import type { Nip9aSwitchOptions } from "./types.ts";

const SIGN_TIMEOUT_MS = 120_000;

/**
 * Pass it as `nip9a` to `switchGateway`. The relays are those of each account's `relays.nip9a`,
 * or without it those this device registered (`connectRelays()`). `confirmSignatures` is asked
 * once for all accounts, after the losses and before the endpoint is released; without a yes the
 * accounts move and their relays do not. What it registers, `createNostrPush` of this entry goes
 * on with.
 */
export const nip9aSwitch = (opts: Nip9aSwitchOptions): SwitchNip9a => {
  if (
    typeof opts?.publish !== "function" ||
    typeof opts.confirmSignatures !== "function" ||
    typeof opts.verifier !== "function"
  ) {
    throw new TypeError("nip9aSwitch needs publish, confirmSignatures and verifier");
  }
  /** The relays each account had, for the result. */
  const had = new Map<string, string[]>();
  return {
    async prepare(ctx) {
      if (typeof ctx.store.updateValue !== "function") {
        // Said before anything is released: later it would only look like relays that refuse.
        throw new TypeError("nip9aSwitch needs a RecordStore with updateValue");
      }
      const chosen = new Map<string, Nip9aRelay[]>();
      had.clear();
      for (const { pubkey, relays } of ctx.accounts) {
        const urls = (relays?.nip9a ?? (await readRecord(ctx.store, pubkey)).on?.relays ?? []).map(
          (r) => r.url,
        );
        // Not those the new gateway reads itself: nothing is missing there.
        const mine = eligible(urls, ctx.metadata);
        had.set(pubkey, mine);
        const open = ctx.metadata.accepts_nip9a === true ? mine : [];
        const answers = await Promise.all(open.map((r) => calls(ctx.fetch, r)));
        chosen.set(
          pubkey,
          open
            .filter((_, i) => answers[i] === true)
            .slice(0, maxRelays(ctx.metadata))
            .map((url) => ({ url, d: randomId(128), refetch: true })),
        );
      }
      const all = [...chosen.values()].flat();
      if (all.length === 0) {
        return chosen;
      }
      const yes = await Promise.resolve()
        .then(() =>
          opts.confirmSignatures({
            signatures: all.length,
            relays: [...new Set(all.map((r) => r.url))],
            reason: "switch",
          }),
        )
        .catch(() => false);
      return yes === true ? chosen : new Map();
    },

    async register(ctx: SwitchNip9aContext, { pubkey, signer }, asked, settings) {
      const relays = asked.flatMap(({ url, d }): Registration[] => {
        const callback = settings.callbacks?.[url];
        return usableCallback(callback) ? [{ url, d, callback }] : [];
      });
      if (relays.length > 0) {
        // Written first: what is signed goes out again from here, also after a reload.
        await editRecord(ctx.store, pubkey, () => ({
          on: { api: ctx.api, sub: settings.id, relays },
        }));
        const wanted = wantedOf(managedOf(settings.preferences), hasQuotes(settings.preferences));
        await signAndSend(
          {
            hooks: opts,
            fetch: ctx.fetch,
            now: () => ctx.now() * 1000,
            signal: ctx.signal,
            edit: async (fn) => (await editRecord(ctx.store, pubkey, fn)).written,
          },
          pubkey,
          bindSignerWith(
            {
              ...signer,
              getPublicKey: () => signer.getPublicKey(),
              signEvent: (t) =>
                withTimeout(signer.signEvent(t), opts.signTimeoutMs ?? SIGN_TIMEOUT_MS, "signer"),
            },
            pubkey,
            undefined,
            opts.verifier,
          ),
          relays,
          () => wanted,
        );
      } else {
        // The addresses at the old gateway end with its subscription.
        await ctx.store.deleteValue(recordKey(pubkey));
      }
      const after = (await readRecord(ctx.store, pubkey)).on?.relays ?? [];
      const done = after.filter((r) => r.taken).map((r) => r.url);
      return { done, missing: (had.get(pubkey) ?? []).filter((url) => !done.includes(url)) };
    },
  };
};
