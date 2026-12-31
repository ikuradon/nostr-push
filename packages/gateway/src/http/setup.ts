/**
 * The way into the setup page of a personal gateway, and what its buttons do (GUIDE §1.15). The admin tool
 * uses the same addresses.
 */
import type { GatewayConfig } from "../config.ts";
import type { Store } from "../db.ts";
import type { Logger } from "../log.ts";
import type { Setup } from "../setup.ts";
import {
  closeSession,
  hasSession,
  openSession,
  SESSION_SECONDS,
  takeCode,
} from "../setup-access.ts";
import { signerOf } from "./routes.ts";
import {
  type Admission,
  clientKey,
  type Request,
  type Response,
  type Router,
  rateLimiter,
} from "./server.ts";
import { deletedPage, enterPage, PAGE_HEADERS, setupPage } from "./setup-page.ts";

export const SETUP_PATH = "/setup";

/** Codes that one client may try in a minute. */
const TRIES = 5;

/** Only over `https:`, and for no other host. Without it (development) a browser would drop such a one. */
export const cookieName = (origin: string): string =>
  origin.startsWith("https:") ? "__Host-setup" : "setup";

export interface SetupRoutesDeps {
  config: GatewayConfig;
  owner: string;
  store: Store;
  setup: Setup;
  logger: Logger;
  now: () => number;
  /** Deletes everything and ends. */
  wipe: () => void;
}

const html = (status: number, text: string, headers: Record<string, string> = {}): Response => ({
  status,
  text,
  contentType: "text/html; charset=utf-8",
  headers: { ...PAGE_HEADERS, ...headers },
});

export const addSetup = (router: Router, d: SetupRoutesDeps): void => {
  const { config, owner, store, setup, logger, now } = d;
  const { origin, name } = config;
  const cookie = cookieName(origin);

  const setCookie = (secret: string, seconds: number): Record<string, string> => ({
    "Set-Cookie": `${cookie}=${secret}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${seconds}${origin.startsWith("https:") ? "; Secure" : ""}`,
  });
  const secretOf = ({ headers }: Request): string =>
    (headers.cookie ?? "")
      .split(/;\s*/)
      .find((c) => c.startsWith(`${cookie}=`))
      ?.slice(cookie.length + 1) ?? "";
  const isIn = (req: Request): boolean => hasSession(store, secretOf(req), now());
  const back = (headers: Record<string, string> = {}): Response => ({
    status: 303,
    headers: { ...PAGE_HEADERS, Location: SETUP_PATH, ...headers },
  });
  const json = (status: number, body: unknown, headers: Record<string, string> = {}): Response => ({
    status,
    body,
    headers: { ...PAGE_HEADERS, ...headers },
  });

  const mayTry = rateLimiter(TRIES);

  const enter = async (req: Request, code: string): Promise<Response> => {
    const by = req.headers.authorization === undefined ? "code" : "signature";
    if (by === "signature") {
      if ((await signerOf(req, store, now())) !== owner) {
        return json(403, { error: "closed", message: "This server belongs to another key." });
      }
    } else if (!mayTry(clientKey(req.ip))) {
      const problem = "Too many tries. Wait a minute, then enter the code once more.";
      return html(429, enterPage(name, problem), { "Retry-After": "60" });
    } else if (!takeCode(store, code, now())) {
      const problem = "This is not the code, or it is not good any more.";
      return html(403, enterPage(name, problem));
    }
    logger.info("setup page opened", { reason: by });
    const session = setCookie(openSession(store, now()), SESSION_SECONDS);
    return by === "code" ? back(session) : json(200, {}, session);
  };

  const actions: Record<string, (form: URLSearchParams) => void> = {
    pair: (form) => setup.pair(form.get("address") ?? ""),
    offer: (form) => setup.offer(form.get("relays") ?? ""),
    stop: () => setup.stopTrying(),
    unpair: () => setup.unpair(),
    ask: () => setup.askAgain(),
  };

  const admission: Admission = { admit: (_head, countClient) => countClient(), maxBodyBytes: 8192 };

  router.add(
    "GET",
    SETUP_PATH,
    (req) => {
      const wantsJson = req.headers.accept === "application/json";
      if (!isIn(req)) {
        return wantsJson ? json(401, { error: "auth" }) : html(200, enterPage(name));
      }
      if (wantsJson) {
        return json(200, setup.state());
      }
      setup.cameBy();
      return html(200, setupPage(setup.state()));
    },
    admission,
    true,
  );

  router.add(
    "POST",
    `${SETUP_PATH}/:what`,
    (req) => {
      const { what = "" } = req.params;
      // A form on another site would come with that site's origin.
      if (req.headers.origin !== origin) {
        return html(403, enterPage(name, `Open this page at ${origin}${SETUP_PATH}`));
      }
      const form = new URLSearchParams(req.body);
      if (what === "enter") {
        return enter(req, form.get("code") ?? "");
      }
      if (!isIn(req)) {
        return html(401, enterPage(name, "An hour has passed. Show once more that it is you."));
      }
      if (what === "leave") {
        closeSession(store, secretOf(req));
        return back(setCookie("", 0));
      }
      if (what === "delete" && form.get("sure") === "yes") {
        return { ...html(200, deletedPage(name), setCookie("", 0)), onSent: d.wipe };
      }
      const action = Object.hasOwn(actions, what) ? actions[what] : undefined;
      action?.(form);
      return back();
    },
    admission,
    true,
  );
};
