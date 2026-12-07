/** DM consent (NIP-WP "Preferences": explicit consent before `dm`). */

declare const brand: unique symbol;

/**
 * Opaque token from `createDmConsent()`, bound to the account, the device gateway and the
 * account's epoch when it was made. A stale token (account switch, gateway change, a disable
 * in any tab) is refused with outcome `cancelled` (detail `staleConsent`).
 */
export interface DmConsent {
  readonly [brand]: true;
}

/**
 * What the app shows (in its own words and language) before `createDmConsent()`; ids are
 * stable, the English texts are defaults.
 */
export const DM_CONSENT_STATEMENTS: readonly {
  id: "generic" | "gatewaySeesWraps" | "ownSentDms";
  en: string;
}[] = [
  {
    id: "generic",
    en: "DM notifications are generic: they never show who wrote or what. DMs are all or none.",
  },
  {
    id: "gatewaySeesWraps",
    en: "The push gateway receives your DMs' encrypted gift wraps and learns that you receive DMs and when.",
  },
  {
    id: "ownSentDms",
    en: "DMs you send yourself can also notify your other devices.",
  },
];

export interface ConsentBinding {
  account: string;
  gateway: string | undefined;
  epoch: number;
}

const bindings = new WeakMap<object, ConsentBinding>();

export const makeConsent = (binding: ConsentBinding): DmConsent => {
  const token = Object.freeze({});
  bindings.set(token, binding);
  return token as unknown as DmConsent;
};

/** The binding of a token made here, or `undefined` for anything else. */
export const consentBinding = (token: unknown): ConsentBinding | undefined =>
  typeof token === "object" && token !== null ? bindings.get(token) : undefined;
