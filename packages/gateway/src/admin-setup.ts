/**
 * The commands of the admin tool for a personal gateway (GUIDE §1.15): the setup page without a browser.
 * They ask the gateway that runs, at its own address on this machine, with a session they make themselves
 * in its database. Whoever can do that has the machine.
 */
import { existsSync } from "node:fs";
import { DEFAULT_DB_PATH } from "./config.ts";
import { Store } from "./db.ts";
import { cookieName, SETUP_PATH } from "./http/setup.ts";
import { qrText } from "./qr.ts";
import type { SetupState } from "./setup.ts";
import { CODE_SECONDS, closeSession, issueCode, openSession } from "./setup-access.ts";

export const SETUP_COMMANDS = ["pair", "unpair", "status", "setup-code"];

export interface SetupIo {
  out: (line: string) => void;
  err: (line: string) => void;
  env: Record<string, string | undefined>;
  /** Somebody looks at the output: a code to scan is of use to them. */
  terminal: boolean;
}

/** A session for the few minutes of one command. */
const SESSION = 900;
/** Milliseconds between two looks at a pairing. */
const LOOK_AGAIN = 500;

/** Where the gateway listens, for a caller on the same machine. */
const local = (env: SetupIo["env"]): string => {
  const host = env.LISTEN_HOST ?? "";
  const any = ["", "0.0.0.0", "::"].includes(host);
  return `http://${any ? "127.0.0.1" : host.includes(":") ? `[${host}]` : host}:${env.PORT || 8080}`;
};

class Running {
  readonly #at: string;
  readonly #headers: Record<string, string>;

  constructor(env: SetupIo["env"], origin: string, session: string) {
    this.#at = `${local(env)}${SETUP_PATH}`;
    this.#headers = { Cookie: `${cookieName(origin)}=${session}`, Origin: origin };
  }

  /** Undefined if nobody is there, or somebody else. */
  async state(): Promise<SetupState | undefined> {
    try {
      const headers = { ...this.#headers, Accept: "application/json" };
      const res = await fetch(this.#at, { headers, signal: AbortSignal.timeout(5000) });
      return res.ok ? ((await res.json()) as SetupState) : undefined;
    } catch {
      return undefined;
    }
  }

  async press(button: string, form: Record<string, string> = {}): Promise<void> {
    await fetch(`${this.#at}/${button}`, {
      method: "POST",
      headers: this.#headers,
      body: new URLSearchParams(form),
      redirect: "manual",
      signal: AbortSignal.timeout(5000),
    });
  }
}

const statusLines = (s: SetupState): string[] => {
  const since = new Date((s.since ?? 0) * 1000).toISOString().slice(0, 16).replace("T", " ");
  const signer = {
    none: "none: it signs in nowhere as you",
    other: "the key file it was given",
    remote: `paired since ${since} UTC${s.reachable ? "" : ", but none of its relays answers"}`,
  }[s.signer];
  return [
    `Address:  ${s.origin}`,
    `For:      ${s.owner}`,
    `Signer:   ${signer}`,
    ...(s.page ? [`          it wants you to open ${s.page}`] : []),
    `Devices:  ${s.devices}`,
    `Relays:   ${s.relays.length === 0 ? "none yet: they come with the first device" : ""}`.trimEnd(),
    ...s.relays.map(({ url, posts, messages, calls, note }) =>
      [
        `  ${url}`,
        ...(posts ? [`posts: ${posts}`] : []),
        ...(messages ? [`messages: ${messages}`] : []),
        ...(calls ? [calls] : []),
        // A relay's own words may hold what a terminal takes for orders.
        ...(note ? [`(${note.replace(/\p{Cc}/gu, " ")})`] : []),
      ].join("  "),
    ),
  ];
};

/** Follows a pairing to its end. */
const follow = async (running: Running, io: SetupIo): Promise<number> => {
  let shown: string | undefined;
  for (;;) {
    const state = await running.state();
    if (!state) {
      io.err("the gateway has stopped");
      return 1;
    }
    if (state.page !== undefined && state.page !== shown) {
      shown = state.page;
      io.out(
        `Your signer wants you to confirm something here. Open it only if you know it: ${shown}`,
      );
    }
    if (!state.trying) {
      (state.said?.ok ? io.out : io.err)(state.said?.text ?? "Stopped.");
      return state.said?.ok ? 0 : 1;
    }
    await new Promise((resolve) => setTimeout(resolve, LOOK_AGAIN));
  }
};

const pair = async (running: Running, how: string[], io: SetupIo): Promise<number> => {
  const [first = "", ...rest] = how;
  if (first !== "--relay") {
    await running.press("pair", { address: first });
    io.out("Asking your signer. Open it: it may want you to allow this.");
    return follow(running, io);
  }
  await running.press("offer", { relays: rest.join(" ") });
  const address = (await running.state())?.address;
  if (address !== undefined) {
    io.out("Open this address in your signer, or scan the code. It is good for one signer.");
    io.out(address);
    for (const line of io.terminal ? qrText(address) : []) {
      io.out(line);
    }
  }
  return follow(running, io);
};

/** The pairing of a gateway that does not answer. */
const unpairAlone = (store: Store, io: SetupIo): number => {
  const [paired] = store.pairedPubkeys();
  if (paired === undefined) {
    io.err("no signer is paired");
    return 1;
  }
  store.deletePairing(paired);
  io.out(
    "The gateway does not answer, so the pairing was deleted from its database. If it runs all the",
  );
  io.out(
    "same, it notices within a minute. Your signer was not told: take the right away there too.",
  );
  return 0;
};

/** Runs a command; returns the exit code (0 ok, 1 it did not work, 2 usage or setup). */
export const runSetup = async (
  argv: readonly string[],
  io: SetupIo,
  usage: string,
): Promise<number> => {
  const args = [...argv];
  const { env, out, err } = io;
  let db = env.DB_PATH ?? DEFAULT_DB_PATH;
  const dbAt = args.indexOf("--db");
  if (dbAt >= 0) {
    db = args.splice(dbAt, 2)[1] ?? "";
  }
  const [command = "", ...rest] = args;
  const wants = command === "pair" ? rest.length === (rest[0] === "--relay" ? 2 : 1) : !rest.length;
  if (!wants || db === "") {
    err(usage);
    return 2;
  }
  if (env.MODE !== "personal" || !env.GATEWAY_ORIGIN || !env.OWNER) {
    err("this is for a gateway with MODE=personal: run it with the settings of the gateway");
    return 2;
  }
  if (!existsSync(db)) {
    err(`no database at ${db}: start the gateway first`);
    return 2;
  }
  const { origin } = new URL(env.GATEWAY_ORIGIN);
  const now = Math.floor(Date.now() / 1000);
  const store = new Store(db);
  const session = openSession(store, now, SESSION);
  try {
    if (command === "setup-code") {
      const code = issueCode(store, now + CODE_SECONDS);
      out(
        `Open ${origin}${SETUP_PATH} and enter this code within an hour. It is good for one time:`,
      );
      out(code);
      return 0;
    }
    const running = new Running(env, origin, session);
    const state = await running.state();
    if (command === "unpair" && !state) {
      return unpairAlone(store, io);
    }
    if (!state) {
      err(`the gateway does not answer at ${local(env)}: is it running?`);
      return 1;
    }
    if (command === "pair") {
      return await pair(running, rest, io);
    }
    if (command === "unpair") {
      if (state.signer !== "remote") {
        err("no signer is paired");
        return 1;
      }
      await running.press("unpair");
      out((await running.state())?.said?.text ?? "The pairing has ended.");
      return 0;
    }
    for (const line of statusLines(state)) {
      out(line);
    }
    return 0;
  } catch (e) {
    err(`it did not work: ${e instanceof Error ? e.message : String(e)}`);
    return 1;
  } finally {
    closeSession(store, session);
    store.close();
  }
};
