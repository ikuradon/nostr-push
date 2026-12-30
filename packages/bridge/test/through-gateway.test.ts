/**
 * End to end with the reference gateway: delivery through the bridge, a vendor `410`, the
 * token change with its possession check, and the documented recovery (fresh proof +
 * PUT /endpoint), after which delivery resumes on the new device token.
 */
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { createHarness, type Harness, note, sleep, waitFor } from "@nostr-push/gateway/testing";
import { base64urlEncode, getPublicKey, utf8Decode } from "@nostr-push/protocol";
import { TEST_SECRET_KEYS } from "@nostr-push/protocol/fixtures";
import { decryptAes128gcm } from "@nostr-push/protocol/webpush";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type Ctx, call, DEVICE_TOKEN, newDevice, setup, verify, wpOf } from "./support/bridge.ts";

const freePort = async (): Promise<number> => {
  const s = createServer();
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", () => r()));
  const port = (s.address() as AddressInfo).port;
  await new Promise<void>((r) => s.close(() => r()));
  return port;
};

const alice = TEST_SECRET_KEYS.alice;
const bob = TEST_SECRET_KEYS.bob;

let ctx: Ctx;
let h: Harness;
beforeEach(async () => {
  const port = await freePort();
  ctx = await setup({ origin: `http://127.0.0.1:${port}` }, port);
  // The gateway signs VAPID and checks proofs on the real clock.
  ctx.now.t = Math.floor(Date.now() / 1000);
  h = await createHarness();
  await h.start({ pushOrigins: [{ origin: ctx.base, proof: true }] });
});
afterEach(async () => {
  await h.close();
  await ctx.close();
});

describe("bridge behind the reference gateway", () => {
  it("recovers from a vendor 410 with a verified token change, a fresh proof and PUT /endpoint", async () => {
    const device = await newDevice();
    const keys = { p256dh: device.p256dh, auth: base64urlEncode(device.auth) };
    const recipient = getPublicKey(alice);
    const issued = await call(
      ctx,
      "POST",
      "/v1/handles",
      { device_token: DEVICE_TOKEN, vapid_public_key: h.vapid.publicKey },
      { authorization: "Bearer app-token-for-tests-only" },
    );
    const handle = issued.body as { handle: string; handle_secret: string; endpoint: string };
    const v = await verify(ctx, handle, { recipient, p256dh: device.p256dh });
    const created = await h.nip98(alice, "POST", "/subscriptions", {
      endpoint: handle.endpoint,
      keys,
      vapid_public_key: h.vapid.publicKey,
      bridge_proof: (v.body as { bridge_proof: unknown }).bridge_proof,
    });
    expect(created.status).toBe(201);
    expect(created.body?.status).toBe("active");
    const id = created.body?.id as string;
    await h.ready();

    const alerts = () => ctx.apns.sent.filter((r) => r.headers["apns-push-type"] === "alert");
    h.relay.publish(note(bob, [["p", recipient]], "one"));
    await waitFor(() => alerts().length === 1, 8000, "first alert");

    // APNs reports the token unregistered: the bridge answers 410, the gateway marks gone.
    ctx.apns.answers.push({ status: 410, reason: "Unregistered" });
    h.relay.publish(note(bob, [["p", recipient]], "two"));
    await waitFor(() => h.gateway.store.getSubscription(id)?.status === "gone", 8000, "gone");

    // The app registers a new token and answers the challenge sent to it.
    const newToken = "cd".repeat(32);
    const bearer = { authorization: `Bearer ${handle.handle_secret}` };
    expect(
      (
        await call(
          ctx,
          "PUT",
          `/v1/handles/${handle.handle}/token`,
          { device_token: newToken },
          bearer,
        )
      ).status,
    ).toBe(202);
    const fresh = await verify(ctx, handle, { recipient, p256dh: device.p256dh });
    expect(fresh.status).toBe(200);

    // The bridge mapping is fixed, but the gateway still holds the subscription gone.
    h.relay.publish(note(bob, [["p", recipient]], "three"));
    await sleep(300);
    expect(alerts()).toHaveLength(2);

    // Recovery: PUT /endpoint (same endpoint, bearer: same origin) with the fresh proof.
    const revived = await h.bearer(
      created.body?.token as string,
      "PUT",
      `/subscriptions/${id}/endpoint`,
      {
        endpoint: handle.endpoint,
        keys,
        vapid_public_key: h.vapid.publicKey,
        bridge_proof: (fresh.body as { bridge_proof: unknown }).bridge_proof,
      },
    );
    expect(revived.status).toBe(200);
    expect(revived.body?.status).toBe("active");
    // A revived subscription starts from a fresh baseline; wait until its REQ is caught up.
    await waitFor(
      async () => {
        const d = await h.bearer(
          created.body?.token as string,
          "GET",
          `/subscriptions/${id}/relays`,
        );
        const relays = d.body?.relays as { state: Record<string, string> }[] | undefined;
        return relays?.[0]?.state.public === "caught-up";
      },
      8000,
      "revived subscription caught up",
    );
    const four = note(bob, [["p", recipient]], "four");
    h.relay.publish(four);
    // Events missed while gone but inside the catch-up window may arrive too ("three").
    const ids = async () => {
      const out: string[] = [];
      for (const r of alerts().slice(2)) {
        const plain = await decryptAes128gcm(wpOf(r), device.ua, device.auth);
        out.push((JSON.parse(utf8Decode(plain)) as { id?: string }).id ?? "");
      }
      return out;
    };
    await waitFor(async () => (await ids()).includes(four.id), 8000, "resumed alert");
    expect(
      alerts()
        .slice(2)
        .every((r) => r.deviceToken === newToken),
    ).toBe(true);
  });
});
