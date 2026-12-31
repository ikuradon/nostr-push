/** The one person of a personal gateway, with relays for posts and for messages (GUIDE §1.15). */
import { generateSecretKey, getPublicKey, unixNow } from "@nostr-push/protocol";
import { TEST_SECRET_KEYS } from "@nostr-push/protocol/fixtures";
import { note, waitFor } from "./harness.ts";
import { listOf, outsideWorld, type Person } from "./outside.ts";
import type { TestRelay } from "./relay.ts";

export const sk = TEST_SECRET_KEYS.alice;
export const pk = getPublicKey(sk);

type Group = "public" | "dm";

export const personalWorld = () => {
  const world = outsideWorld();
  const { relay, at, told } = world;

  const me = async (
    posts: TestRelay[],
    messages: TestRelay[],
    relays: Record<string, unknown> = {},
  ): Promise<Person> => {
    const device = `phone${world.next()}`;
    const s = await world.h.subscribe(sk, await world.h.push.device(device), {
      preferences: { categories: ["mention", "dm"], public_mute_list: false },
      relays: { nip65_read: posts.length > 0, dm_relays: messages.length > 0, ...relays },
      lists: [listOf(sk, posts), listOf(sk, messages, unixNow(), 10050)],
    });
    return { ...s, sk, pk, device };
  };
  const stateAt = async (p: Person, r: TestRelay, g: Group) => {
    const o = await at(p, r);
    return [o?.state[g], o?.message];
  };
  return {
    world,
    relay,
    diagnostics: world.diagnostics,
    at,
    told,
    me,
    /** A closed message to them. */
    wrap: () => note(generateSecretKey(), [["p", pk]], "sealed", unixNow() - 1000, 1059),
    stateAt,
    becomes: (p: Person, r: TestRelay, g: Group, state: string) =>
      waitFor(async () => (await stateAt(p, r, g))[0] === state, 8000, `${g} ${state}`),
    says: (p: Person, r: TestRelay, g: Group, message: string) =>
      waitFor(async () => (await stateAt(p, r, g))[1] === message, 8000, message),
    /** They tap "Send a test notification". */
    test: (p: Person) => world.h.bearer(p.token, "POST", `/subscriptions/${p.id}/test`),
    questions: (result: string): number =>
      Number(
        new RegExp(`nostr_push_signer_questions_total{result="${result}"} (\\d+)`).exec(
          world.h.gateway.metricsText(),
        )?.[1] ?? 0,
      ),
    /** Shows posts and messages only to whoever is signed in. */
    membersOnly: async (): Promise<TestRelay> => {
      const r = await relay();
      r.authRequiredForAll = true;
      return r;
    },
  };
};
