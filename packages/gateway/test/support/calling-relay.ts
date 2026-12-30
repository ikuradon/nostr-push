/**
 * A relay that calls (NIP-9A at revision 8034a82), as plain as it can be: it takes a
 * `kind:30390`, asks the callback for the challenge, posts what matches, tries again after an
 * error and forgets the registration at a `404`. The fields below make it one of those that do
 * less, or worse. What it answers to questions is a `TestRelay`'s matter.
 */
import { randomBytes } from "node:crypto";
import {
  finalizeEvent,
  firstTag,
  KIND,
  type NostrEvent,
  tagValues,
  unixNow,
} from "@nostr-push/protocol";

/** The event with which a user registers `callback` at the relay `url`. */
export const registration = (
  sk: Uint8Array,
  user: string,
  url: string,
  d: string,
  callback: string,
): NostrEvent =>
  finalizeEvent(
    {
      kind: KIND.nip9aSubscription,
      created_at: unixNow(),
      content: "",
      tags: [
        ["d", d],
        ["relay", url],
        ["filter", JSON.stringify({ kinds: [1059, 4], "#p": [user] })],
        ["filter", JSON.stringify({ kinds: [1, 1111, 6, 16, 7, 30023], "#p": [user] })],
        ["ignore_self"],
        ["include_event"],
        ["callback", callback],
      ],
    },
    sk,
  );

export class CallingRelay {
  readonly url: string;
  /** What it holds, by author and `d`. */
  readonly registrations = new Map<string, NostrEvent>();
  /** The status of every answer to a `POST`, in order. */
  readonly answers: number[] = [];
  /** How often it posts an event that is answered with an error, and how long it waits (ms). */
  tries = 5;
  waitMs = 50;
  /** An older revision: it asks for no challenge. */
  skipsChallenge = false;
  /** It calls with the user's own events too, whatever `ignore_self` says. */
  ignoresSelf = false;
  /** It leaves the event out, whatever `include_event` says. */
  leavesOut = false;
  /** The name it gives itself in a call. */
  name: string;
  /** It posts something else than the event. */
  forge: (e: NostrEvent) => unknown = (e) => e;
  /** It posts each event this often. */
  times = 1;
  readonly #reach: (callback: string) => string;

  /** `reach`: where a callback address is served in the test. */
  constructor(url: string, reach: (callback: string) => string) {
    this.url = url;
    this.name = url;
    this.#reach = reach;
  }

  /** Takes a registration, if its callback answers the challenge. */
  async take(e: NostrEvent): Promise<{ ok: boolean; message: string }> {
    if (!this.skipsChallenge) {
      const challenge = randomBytes(24).toString("base64url");
      const callback = this.#reach(firstTag(e, "callback")?.[1] ?? "");
      const res = await fetch(`${callback}?challenge=${challenge}`);
      if (!res.ok || (await res.text()) !== challenge) {
        return { ok: false, message: "error: the callback did not answer the challenge" };
      }
    }
    this.registrations.set(`${e.pubkey}:${firstTag(e, "d")?.[1]}`, e);
    return { ok: true, message: "" };
  }

  /** Events arrive: each goes to everybody whose filter it matches, one after the other. */
  async publish(...events: NostrEvent[]): Promise<void> {
    for (const event of events.flatMap((e) => Array<NostrEvent>(this.times).fill(e))) {
      for (const [key, registered] of this.registrations) {
        if (this.#wants(registered, event)) {
          const status = await this.post(firstTag(registered, "callback")?.[1] ?? "", {
            id: event.id,
            relay: this.name,
            ...(this.leavesOut ? {} : { event: this.forge(event) }),
          });
          if (status === 404) {
            this.registrations.delete(key);
          }
        }
      }
    }
  }

  /** Posts until the answer is `200` or `404`, or the tries are used up. */
  async post(callback: string, body: unknown): Promise<number> {
    for (let i = 1; ; i++) {
      const res = await fetch(this.#reach(callback), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      await res.arrayBuffer();
      this.answers.push(res.status);
      if (res.status === 200 || res.status === 404 || i >= this.tries) {
        return res.status;
      }
      await new Promise((r) => setTimeout(r, this.waitMs));
    }
  }

  #wants(registered: NostrEvent, event: NostrEvent): boolean {
    if (event.pubkey === registered.pubkey) {
      return this.ignoresSelf || !firstTag(registered, "ignore_self");
    }
    return tagValues(registered, "filter").some((f) => {
      const filter = JSON.parse(f) as { kinds: number[]; "#p": string[] };
      return (
        filter.kinds.includes(event.kind) &&
        tagValues(event, "p").some((p) => filter["#p"].includes(p))
      );
    });
  }
}
