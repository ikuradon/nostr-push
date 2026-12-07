/**
 * Local Web Push service for tests: verifies VAPID, decrypts `aes128gcm` bodies with the
 * subscription's private key and records the payloads. Responses are configurable.
 */
import http from "node:http";
import type { AddressInfo } from "node:net";
import { base64urlEncode, utf8Decode } from "@nostr-push/protocol";
import {
  decryptAes128gcm,
  generateP256KeyPair,
  type P256KeyPair,
  verifyVapidAuthorization,
} from "@nostr-push/protocol/webpush";

export interface Device {
  id: string;
  endpoint: string;
  keys: { p256dh: string; auth: string };
  keyPair: P256KeyPair;
  authSecret: Uint8Array;
}

export interface Delivery {
  device: string;
  payload: Record<string, unknown>;
  headers: http.IncomingHttpHeaders;
  bodyLength: number;
}

export class PushService {
  readonly devices = new Map<string, Device>();
  readonly deliveries: Delivery[] = [];
  /** Status to answer per device (default 201). */
  readonly status = new Map<string, number>();
  readonly attempts: { device: string; status: number }[] = [];
  #server: http.Server | undefined;
  port = 0;

  get origin(): string {
    return `http://127.0.0.1:${this.port}`;
  }

  async start(): Promise<void> {
    this.#server = http.createServer((req, res) => {
      void this.#handle(req, res);
    });
    await new Promise<void>((resolve) => this.#server?.listen(0, "127.0.0.1", resolve));
    this.port = (this.#server.address() as AddressInfo).port;
  }

  async stop(): Promise<void> {
    await new Promise<void>((resolve) =>
      this.#server ? this.#server.close(() => resolve()) : resolve(),
    );
  }

  async device(id: string): Promise<Device> {
    const keyPair = await generateP256KeyPair();
    const authSecret = crypto.getRandomValues(new Uint8Array(16));
    const d: Device = {
      id,
      endpoint: `${this.origin}/push/${id}`,
      keys: { p256dh: base64urlEncode(keyPair.publicKey), auth: base64urlEncode(authSecret) },
      keyPair,
      authSecret,
    };
    this.devices.set(id, d);
    return d;
  }

  for(device: string): Record<string, unknown>[] {
    return this.deliveries.filter((d) => d.device === device).map((d) => d.payload);
  }

  async #handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const chunks: Buffer[] = [];
    for await (const c of req as AsyncIterable<Buffer>) {
      chunks.push(c);
    }
    const id = (req.url ?? "").split("/").pop() ?? "";
    const device = this.devices.get(id);
    const vapid = await verifyVapidAuthorization(req.headers.authorization, {
      audience: this.origin,
    });
    if (!vapid.ok || req.headers["content-encoding"] !== "aes128gcm") {
      this.attempts.push({ device: id, status: 401 });
      res.writeHead(401).end();
      return;
    }
    const status = this.status.get(id) ?? (device ? 201 : 404);
    this.attempts.push({ device: id, status });
    if (status === 201 && device) {
      const body = Buffer.concat(chunks);
      const plain = await decryptAes128gcm(new Uint8Array(body), device.keyPair, device.authSecret);
      this.deliveries.push({
        device: id,
        payload: JSON.parse(utf8Decode(plain)) as Record<string, unknown>,
        headers: req.headers,
        bodyLength: body.length,
      });
    }
    res.writeHead(status).end();
  }
}
