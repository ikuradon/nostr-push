/**
 * The page at the origin of a gateway that reads relays it does not belong to (GUIDE §1.14): whoever
 * runs one of them and looks up the user agent finds here what this is, and how to be left out.
 */
import type { GatewayConfig } from "../config.ts";

export const escaped = (text: string): string =>
  text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** A contact that can be followed becomes a link. */
const linked = (contact: string): string =>
  /^(?:mailto:|https:\/\/)/.test(contact)
    ? `<a href="${escaped(contact)}">${escaped(contact.replace(/^mailto:/, ""))}</a>`
    : escaped(contact);

export const operatorPage = (config: GatewayConfig): string => {
  const { name, userAgent = "", operatorContact = "", guest, owner, zaps, posts } = config;
  const contact = linked(operatorContact);
  // Whose it is stands nowhere here: the relays they sign in at know, and nobody else has to.
  const personal = owner !== undefined;
  return `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width">
<title>${escaped(name)}</title>
<style>body{font:1rem/1.5 system-ui,sans-serif;max-width:40rem;margin:2rem auto;padding:0 1rem}</style>
<h1>${escaped(name)}</h1>
<p>This is a push gateway for <a href="https://nostr.com">Nostr</a>. It watches relays for ${
    personal
      ? "one person, who runs it or had it set up, and rings their phone or browser when something comes for them"
      : `people who
asked for that in their app, and rings their phone or browser when somebody replies to them, mentions,
reposts or reacts to them${zaps ? ", or sends them a zap" : ""}${
          posts ? ", or when somebody they chose writes something new" : ""
        }`
  }.</p>
<h2>If you run a relay and found this in your log</h2>
<p>${
    personal
      ? "This person uses your relay."
      : `Somebody who uses your relay turned notifications on here, or it is one of the well-known relays this
server watches.`
  } It introduces itself as</p>
<p><code>${escaped(userAgent)}</code></p>
<ul>
${
  personal
    ? `<li>It keeps one or two connections to your relay, and asks only for new posts and messages that name this
person (<code>#p</code>)${
        posts ? ", for new posts of a few people whom they chose (<code>authors</code>)" : ""
      }, and once a day for their own public lists.</li>
<li>Where your relay asks for a sign-in, it may sign in as this person, who gave it the right to, on a
connection of its own. It never signs in as anybody else, writes no posts to your relay, and passes nothing
on but a notification to this person.</li>
<li>If this is a relay of their remote signer (NIP-46), it writes there too: sealed questions for that signer
(<code>kind:24133</code>), a few a day, on one connection that stays open.</li>`
    : `<li>It keeps one connection to your relay for all its users together, and asks only for new posts that
name one of them (<code>#p</code>)${
        posts ? ", for new posts of people whom one of them chose (<code>authors</code>)" : ""
      }, and once a day for their own public lists.</li>
<li>It never signs in, writes nothing to your relay, and passes nothing on but a notification to the
person a post names${posts ? " or who chose its author" : ""}.</li>`
}
<li>It keeps to the limits in your relay's description (NIP-11), and heeds <code>rate-limited:</code>,
<code>blocked:</code>, <code>restricted:</code>, HTTP 403 and 429 with <code>Retry-After</code>, and the
close codes 1008 and 1013: it waits 30 seconds, then twice as long each time, and after ten refusals in a
row it asks once a day.</li>
<li>It opens at most ${guest.connectionsPerHost} connections to one host, whatever names lead there.</li>
</ul>
<p><strong>To have your relay left out</strong>, write to ${contact} with its address. It is then never
asked again, whoever names it.${
    personal
      ? ""
      : ` <code>auth_required</code> in its description does the same for everybody
who does not sign in.`
  }</p>
<h2>If you use it</h2>
<p>${
    personal
      ? "This server is for one person, and nobody else can register here."
      : `Whoever runs this server can see your public key, the relays you read, whom you follow and mute as far
as your settings need it, and when something came for you. The relays see that this server watches your
key.${
          posts
            ? ` If you have it tell you of new posts by people you choose, whoever runs it can see whom you chose, and
the relays see that somebody here did.`
            : ""
        }`
  } Questions go to ${contact} too.</p>
</html>
`;
};
