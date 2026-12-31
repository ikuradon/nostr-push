/**
 * `zap`, `quote` and `post` for a site that asks for them (`optInCategories`). The site hands it in,
 * so no bundle carries it that does not use it, and without it every request stays as it is. With it
 * only creates and changes the user makes anyway carry the categories.
 *
 * The app keeps the choice, as it has to show it (a switch, a bell in a profile), and the manager
 * asks for it. `preferences` is replaced as a whole, so whatever sends it has to name them again.
 */
import {
  dropLegacyOff,
  fillPreferences,
  type GatewayMetadata,
  OPT_IN_CATEGORIES,
  type OptInCategory,
  type Preferences,
  postType,
  type Settings,
} from "@nostr-push/protocol";
import type { NostrPushClient } from "../client.ts";
import { checkTappedPost, optInOffered, updateAuthors } from "../opt-in.ts";
import { classifyError, safeSummary } from "../outcome.ts";
import type { Manager } from "./core.ts";
import type { NostrPushOptions, OptInCategories, OptInChoice, OptInSource } from "./types.ts";

type Filter = Preferences["from"];
const has = (list: readonly string[], c: string): boolean => list.includes(c);

/** What is on now, in the form of a choice. */
const held = ({ categories, from }: Preferences): OptInChoice => {
  const zap = typeof from === "object" ? from.zap : undefined;
  return {
    categories: categories.filter((c): c is OptInCategory => has(OPT_IN_CATEGORIES, c)),
    ...(zap === "follows" ? { zapFrom: zap } : {}),
  };
};

/**
 * The sender filter with the opt-in categories in it. A quote is a mention to whoever has `quote`
 * off, so turning it on must not let in strangers that `mention` keeps out. One value for
 * everything stands for these as well.
 */
const filterWith = (from: Filter, on: readonly OptInCategory[], zapFrom: unknown): Filter => {
  if (typeof from === "string" && from !== "all") {
    return from;
  }
  const { zap: _z, quote: _q, post: _p, ...map } = typeof from === "string" ? {} : from;
  const all: Exclude<Filter, string> = {
    ...map,
    ...(has(on, "quote") && map.mention ? { quote: map.mention } : {}),
    ...(has(on, "zap") && zapFrom === "follows" ? { zap: zapFrom } : {}),
  };
  return Object.keys(all).length > 0 ? all : "all";
};

/** `prefs` with the chosen categories in place of those it names, as far as the gateway has them. */
const withChoice = (prefs: Preferences, choice: OptInChoice, meta: GatewayMetadata) => {
  const on = optInOffered(meta).filter((c) => has(choice.categories, c));
  // An older gateway may have `zap` among the ordinary ones: that one is the manager's.
  const ordinary = (c: string) => has(meta.preferences.categories, c) || !has(OPT_IN_CATEGORIES, c);
  return {
    ...prefs,
    categories: [...prefs.categories.filter(ordinary), ...on],
    from: filterWith(
      prefs.from,
      on,
      has(meta.preferences.from, "follows") ? choice.zapFrom : undefined,
    ),
  };
};

/** Whether both turn on the same, for the same senders. */
const same = (a: Preferences, b: Preferences): boolean => {
  const key = ({ categories, from }: Preferences) =>
    JSON.stringify([
      [...categories].sort(),
      typeof from === "string" ? from : Object.entries(from).sort(),
    ]);
  return key(a) === key(b);
};

/**
 * Makes `client` carry `account`'s choice, and its list of people to where `post` is on. `leftOver`: a
 * change was made, and the list did not arrive with it.
 */
const carry = (
  client: NostrPushClient,
  meta: GatewayMetadata,
  choiceOf: () => Promise<OptInChoice | undefined>,
  log: (e: unknown) => void,
  leftOver: () => void,
): NostrPushClient => {
  const create = client.create.bind(client);
  const modify = client.modify.bind(client);
  const read = client.read.bind(client);
  const reconcile = client.reconcile.bind(client);

  /** `fresh`: a create, after which the gateway may hold an older list with as many people. */
  const sendAuthors = async (c: OptInChoice | undefined, s: Settings, fresh = false) => {
    const count = new Set(c?.authors?.authors).size;
    // `author_count` is there only while `post` is on.
    if (
      c?.authors &&
      s.author_count !== undefined &&
      (s.author_count !== count || (fresh && count > 0))
    ) {
      await updateAuthors(client, s.id, c.authors);
    }
  };

  client.create = async (input, opts) => {
    const c = await choiceOf();
    const wanted = c && withChoice(fillPreferences(input.preferences, meta.preferences), c, meta);
    const result = await create(
      wanted?.categories.some((x) => has(OPT_IN_CATEGORIES, x))
        ? {
            ...input,
            preferences: {
              ...input.preferences,
              categories: wanted.categories,
              from: wanted.from,
            },
          }
        : input,
      opts,
    );
    try {
      await sendAuthors(c, result.settings, true);
    } catch (error) {
      // Nobody of the list rings yet. As a step left over the manager shows it as `pending`, and
      // `repair()` or the next change brings the list.
      result.incomplete.push({ stage: "settings", change: {}, error });
    }
    return result;
  };

  let modifying = false;
  client.modify = async (id, edit, ...rest) => {
    const c = await choiceOf();
    modifying = true;
    let changed = false;
    let settings: Settings;
    try {
      settings = await modify(
        id,
        (cur) => {
          const now = dropLegacyOff(cur.preferences);
          // The manager does not know these categories: it would take them for a difference.
          const change = edit({ ...cur, preferences: withChoice(now, { categories: [] }, meta) });
          const asked = change?.preferences;
          const next = withChoice(
            asked ? fillPreferences(asked, meta.preferences) : now,
            c ?? held(now),
            meta,
          );
          const all = asked || !same(next, now) ? { ...change, preferences: next } : change;
          changed = all !== undefined;
          return all;
        },
        ...rest,
      );
    } finally {
      modifying = false;
    }
    try {
      await sendAuthors(c, settings);
    } catch (error) {
      if (!changed) {
        throw error;
      }
      // The gateway has the change. Reported as failed, it would be asked for and signed again, and so
      // would every other one for as long as the list is refused.
      log(error);
      leftOver();
    }
    return settings;
  };

  client.read = async (id, opts) => {
    const settings = await read(id, opts);
    if (!modifying) {
      // Beside the reading, which does not depend on it: the next one tries again.
      await choiceOf()
        .then((c) => sendAuthors(c, settings))
        .catch(log);
    }
    return settings;
  };

  // It re-creates by itself, with the preferences of the record and so with these categories.
  client.reconcile = async (opts) => {
    const result = await reconcile(opts);
    for (const r of result.recreated) {
      await choiceOf()
        .then((c) => sendAuthors(c, r.settings, true))
        .catch((error) => {
          r.preferences = "failed";
          r.error ??= error;
        });
    }
    return result;
  };
  return client;
};

/** Makes `m` carry what `source` says, show what the gateway offers, and open these clicks. */
const attach = (m: Manager, source: OptInSource, log: NostrPushOptions["log"]): void => {
  const note = (summary: string) => {
    try {
      log?.("optIn", summary);
    } catch {
      // The log sink's error is its own.
    }
  };
  /** An app that cannot say now leaves everything as it is. */
  const choiceOf = async (account: string): Promise<OptInChoice | undefined> => {
    try {
      return await source(account);
    } catch {
      note("failed");
      return undefined;
    }
  };

  const describe = m.describe;
  m.describe = (origin, meta) => {
    const gw = describe(origin, meta);
    gw.info.optIn = optInOffered(meta);
    return gw;
  };

  /** Accounts whose list did not arrive with a change that is not written down yet. */
  const owing = new Set<string>();
  const commit = m.commit.bind(m);
  m.commit = (account, epoch, mode, patch, device) => {
    const owes = owing.delete(account);
    return commit(
      account,
      epoch,
      mode,
      (cur) => {
        const next = patch(cur);
        // As after a create: `pending` until `repair()` or the next change brings the list.
        return owes && !next.pending
          ? { ...next, pending: { kind: "followUp", fields: [] } }
          : next;
      },
      device,
    );
  };

  const plain = m.client.bind(m);
  m.client = (signer, gw, account) => {
    const client = plain(signer, gw, account);
    // Without an account it renews and moves in the background, which changes no settings.
    return account === undefined
      ? client
      : carry(
          client,
          gw.meta,
          () => choiceOf(account),
          (e) => note(safeSummary(classifyError(e))),
          () => owing.add(account),
        );
  };

  const { tapTakes, tapCheck, tapTarget } = m;
  m.tapTakes = (c): c is string =>
    tapTakes(c) || (typeof c === "string" && has(OPT_IN_CATEGORIES, c));
  m.tapCheck = async (routing, event, opts, verify) =>
    routing.category === "post"
      ? checkTappedPost(routing, event, {
          ...opts,
          authors: (await choiceOf(routing.to as string))?.authors?.authors ?? [],
          verify,
        })
      : tapCheck(routing, event, opts, verify);
  m.tapTarget = (event, category) =>
    category === "quote" || (category === "post" && postType(event) !== "repost")
      ? { id: event.id, relation: "self" }
      : tapTarget(event, category === "post" ? "repost" : category);
};

/**
 * For the option `optIn` of `createNostrPush` (`@nostr-push/sdk/manager/core`, `/nip9a`): the site
 * offers `zap`, `quote` or `post`. `source` is asked before every create and every change, and what
 * the user has on goes along, with the people for `post`.
 *
 * Call `setCategories` with the categories as they are once the user has turned one on or off, and
 * `updateAuthors` in `withClient` once they have changed the people, which needs no signature.
 */
export const optInCategories = (source: OptInSource): OptInCategories => {
  if (typeof source !== "function") {
    throw new TypeError("optInCategories takes a function");
  }
  return { attach: (m, log) => attach(m as Manager, source, log) };
};
