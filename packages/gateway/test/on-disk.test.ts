/** What was deleted is gone from the folder, the write-ahead log beside the database included. */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { NostrEvent } from "@nostr-push/protocol";
import { TEST_PUBKEYS, TEST_SECRET_KEYS } from "@nostr-push/protocol/fixtures";
import { afterEach, beforeEach, expect, it } from "vitest";
import { runAdmin } from "../src/admin.ts";
import { createHarness, type Harness, note, waitFor } from "./support/harness.ts";

const { alice, bob } = TEST_SECRET_KEYS;
const RELAY = "wss://one.example.com/";

let h: Harness;
beforeEach(async () => {
  h = await createHarness();
  await h.start({ acceptNip9a: true });
});
afterEach(async () => {
  await h.close();
});

/** Whether any file has it, as whoever copies the folder would find it. */
const onDisk = (needle: string): boolean =>
  readdirSync(h.dir).some((name) => readFileSync(join(h.dir, name)).includes(needle));

const subscribe = async (name: string) =>
  h.subscribe(alice, await h.push.device(name), {
    label: `label-of-${name}`,
    relays: { nip9a: [{ url: RELAY, d: name }] },
  });

const post = (callback: string, event: NostrEvent) =>
  fetch(callback.replace("https://push.example.com", `http://127.0.0.1:${h.gateway.port}`), {
    method: "POST",
    body: JSON.stringify({ id: event.id, relay: RELAY, event }),
  });

it("an event a relay posted is gone with the next clean-up after it was told", async () => {
  const s = await subscribe("phone");
  const event = note(bob, [["p", TEST_PUBKEYS.alice], ["-"]], "a very private sentence");
  expect((await post(s.callbacks[RELAY] as string, event)).status).toBe(200);
  await waitFor(() => h.push.for("phone").length === 1 && h.gateway.store.queueDepth() === 0);
  expect(onDisk("a very private sentence")).toBe(true);
  h.gateway.maintenance();
  expect(onDisk("a very private sentence")).toBe(false);
});

it("a registration is gone as soon as it is deleted, by its user or by the operator", async () => {
  const [one, two] = [await subscribe("one"), await subscribe("two")];
  expect([onDisk("label-of-one"), onDisk("label-of-two")]).toEqual([true, true]);
  expect((await h.bearer(one.token, "DELETE", `/subscriptions/${one.id}`)).status).toBe(204);
  expect([onDisk("label-of-one"), onDisk("label-of-two")]).toEqual([false, true]);
  const io = { out: () => {}, err: () => {}, env: { DB_PATH: h.dbPath } };
  expect(runAdmin(["delete", two.id], io)).toBe(0);
  expect(onDisk("label-of-two")).toBe(false);
});

it("while a backup is read nobody waits, and the next clean-up does it", async () => {
  const s = await subscribe("phone");
  const backup = new DatabaseSync(h.dbPath);
  backup.exec("BEGIN");
  backup.prepare("SELECT * FROM subscriptions").all();
  const began = performance.now();
  expect((await h.bearer(s.token, "DELETE", `/subscriptions/${s.id}`)).status).toBe(204);
  expect(performance.now() - began).toBeLessThan(1000);
  backup.exec("COMMIT");
  backup.close();
  h.gateway.maintenance();
  expect(onDisk("label-of-phone")).toBe(false);
});
