/**
 * The smoke's second page: the same app on `@nostr-push/sdk/nip9a`, whose relay calls the
 * gateway. The app's part is what is here: publishing to one relay over a socket, and asking the
 * user (who always agrees).
 */
import { finalizeEvent, getPublicKey, hexToBytes, type Nip07Signer } from "@nostr-push/protocol";
import { createNostrPush, type Nip9aHooks, type SignatureAsk } from "@nostr-push/sdk/nip9a";
import { verifyEvent } from "@nostr-push/sdk/verify";

const config = (
  globalThis as unknown as { __smoke: { gateway: string; relay9a: string; keys: string[] } }
).__smoke;

const signers = new Map<string, Nip07Signer>(
  config.keys.map((hex) => {
    const sk = hexToBytes(hex);
    const pubkey = getPublicKey(sk);
    return [
      pubkey,
      { getPublicKey: async () => pubkey, signEvent: async (t) => finalizeEvent(t, sk) },
    ];
  }),
);

const asks: SignatureAsk[] = [];
const published: string[] = [];

const publish: Nip9aHooks["publish"] = (relay, event, { signal }) =>
  new Promise((resolve, reject) => {
    published.push(relay);
    const ws = new WebSocket(relay);
    ws.onopen = () => ws.send(JSON.stringify(["EVENT", event]));
    ws.onmessage = ({ data }) => {
      const [type, id, ok, message] = JSON.parse(String(data)) as [string, string, boolean, string];
      if (type === "OK" && id === event.id) {
        resolve({ ok, message });
        ws.close();
      }
    };
    ws.onerror = () => reject(new Error("no connection"));
    signal.addEventListener("abort", () => ws.close());
  });

const push = createNostrPush({
  gateway: config.gateway,
  relays: [config.relay9a],
  signer: (account) => signers.get(account),
  verifier: verifyEvent,
  nip9a: true,
  publish,
  confirmSignatures: (ask) => {
    asks.push(ask);
    return true;
  },
});

const smoke9a = { push, asks, published };
(globalThis as unknown as { smoke9a: typeof smoke9a }).smoke9a = smoke9a;
export type Smoke9a = typeof smoke9a;
