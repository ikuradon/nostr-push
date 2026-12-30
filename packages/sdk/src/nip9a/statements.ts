import type { Nip9aStatus } from "./types.ts";

/**
 * What the app shows (in its own words and language) before `connectRelays()`; ids are stable,
 * the English texts are defaults.
 */
export const NIP9A_STATEMENTS: readonly {
  id: "signatures" | "relayLearns" | "serverAsks";
  en: string;
}[] = [
  {
    id: "signatures",
    en: "Your signer is asked once for each relay, and twice for the push server. You see the number first.",
  },
  {
    id: "relayLearns",
    en: "Each of these relays learns which push server you use and which kinds of notifications you turned on. It sends the push server every event of those kinds that names you.",
  },
  {
    id: "serverAsks",
    en: "The push server may ask the relay, without signing in, whether everybody can read an event it was called about. Only then does the notification show a name and text.",
  },
];

/** The default sentence for each status. */
export const STATUS_TEXT: Record<Nip9aStatus, string> = {
  unknown: "Your relays have not been asked yet.",
  notOffered: "This push server does not take calls from relays. Notifications arrive as before.",
  noRelays:
    "None of your relays can call the push server by itself yet. Nothing is wrong: notifications arrive as before.",
  off: "Some of your relays can call the push server by themselves.",
  incomplete: "Not all of your relays call the push server yet.",
  on: "Your relays call the push server by themselves.",
};
