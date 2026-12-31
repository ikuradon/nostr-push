/** Somebody at the setup page, with a browser that keeps its cookie. */
import { finalizeEvent, signNip98 } from "@nostr-push/protocol";
import type { Gateway } from "../../src/gateway.ts";

export const ORIGIN = "https://push.example.com";

export interface Answer {
  status: number;
  text: string;
  headers: Headers;
}

export class Browser {
  cookie = "";
  readonly #gateway: () => Gateway;

  constructor(gateway: () => Gateway) {
    this.#gateway = gateway;
  }

  async #ask(path: string, init: RequestInit): Promise<Answer> {
    const res = await fetch(`http://127.0.0.1:${this.#gateway().port}${path}`, {
      redirect: "manual",
      ...init,
      headers: { ...(this.cookie ? { Cookie: this.cookie } : {}), ...init.headers },
    });
    const given = res.headers.get("set-cookie");
    if (given !== null) {
      this.cookie = given.includes("Max-Age=0") ? "" : (given.split(";")[0] as string);
    }
    return { status: res.status, text: await res.text(), headers: res.headers };
  }

  open(path = "/setup"): Promise<Answer> {
    return this.#ask(path, {});
  }

  /** Fills a form in and sends it, from this site or another. */
  press(what: string, form: Record<string, string> = {}, origin: string = ORIGIN): Promise<Answer> {
    const init = { method: "POST", headers: { Origin: origin }, body: new URLSearchParams(form) };
    return this.#ask(`/setup/${what}`, init);
  }

  /** With the signer in the browser (NIP-07). */
  async sign(sk: Uint8Array, url = `${ORIGIN}/setup/enter`): Promise<Answer> {
    const signer = {
      signEvent: async (t: Parameters<typeof finalizeEvent>[0]) => finalizeEvent(t, sk),
    };
    const Authorization = await signNip98(signer, { url, method: "POST" });
    return this.#ask("/setup/enter", {
      method: "POST",
      headers: { Origin: ORIGIN, Authorization },
    });
  }

  /** What the page says, without its style and script. */
  async reads(): Promise<string> {
    const { text } = await this.open();
    return text.replace(/<(style|script)>[\s\S]*?<\/\1>/g, "").replace(/\s+/g, " ");
  }
}
