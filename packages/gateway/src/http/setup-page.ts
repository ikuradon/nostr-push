/**
 * The setup page of a personal gateway (GUIDE §1.15), for somebody who runs their first server: plain
 * HTML and one short script of its own, which only the signer in a browser needs. Nothing is loaded
 * from elsewhere, and the headers see to that.
 */
import { createHash } from "node:crypto";
import { qrSvg } from "../qr.ts";
import type { SetupRelay, SetupState } from "../setup.ts";
import { escaped } from "./page.ts";

/** Seconds until a page that waits for the signer looks again. */
const LOOK_AGAIN = 4;

const STYLE = `
:root{color-scheme:light dark;--soft:#5b616b;--line:#d5d8dd;--good:#17653a;--bad:#a3271d;--act:#1f5fbf}
@media(prefers-color-scheme:dark){:root{--soft:#a5abb5;--line:#3d4249;--good:#7fd3a0;--bad:#ff9d92;--act:#2f6fd0}}
*{box-sizing:border-box}
body{font:1rem/1.5 system-ui,sans-serif;max-width:38rem;margin:0 auto;padding:1.25rem 1rem 4rem}
h1{font-size:1.5rem;line-height:1.25;margin:.5rem 0}
h2{font-size:1.2rem;margin:0 0 .5rem}
h3{font-size:1rem;margin:1.5rem 0 .25rem}
section{border-top:1px solid var(--line);margin-top:1.75rem;padding-top:1.5rem}
p{margin:.5rem 0}
code{font:.9em ui-monospace,Menlo,Consolas,monospace;overflow-wrap:anywhere}
label{display:block;font-weight:600;margin:.75rem 0 .25rem}
input[type=text]{font:1rem ui-monospace,Menlo,Consolas,monospace;width:100%;min-height:2.75rem;padding:.5rem .6rem;border:1px solid var(--soft);border-radius:.5rem}
button{font:600 1rem system-ui,sans-serif;min-height:2.75rem;margin:.75rem 0 0;padding:.5rem 1.1rem;border:0;border-radius:.5rem;background:var(--act);color:#fff}
button.plain{background:none;color:inherit;border:1px solid var(--soft)}
button.end{background:#b3261e}
.soft{color:var(--soft)}
.said{border:1px solid;border-radius:.5rem;padding:.6rem .8rem}
.good{color:var(--good)}
.bad{color:var(--bad)}
.qr{display:block;width:100%;max-width:19rem;height:auto;margin:1rem 0;border-radius:.5rem}
ul{padding:0;margin:.5rem 0;list-style:none}
li{border-top:1px solid var(--line);padding:.6rem 0}
summary{font-weight:600;padding:.6rem 0;cursor:pointer}
.check{display:flex;gap:.6rem;align-items:center;font-weight:400;min-height:2.75rem}
.check input{width:1.25rem;height:1.25rem;flex:none}
`;

/** Has the signer in the browser (NIP-07) sign one request, in place of the code. */
const SCRIPT = `
const button = document.getElementById("signer");
const said = document.getElementById("signer-said");
button.hidden = false;
button.addEventListener("click", async () => {
  said.textContent = "";
  if (!window.nostr) {
    said.textContent = "This browser has no signer. Take a code.";
    return;
  }
  try {
    const event = await window.nostr.signEvent({
      kind: 27235,
      created_at: Math.floor(Date.now() / 1000),
      tags: [["u", location.origin + "/setup/enter"], ["method", "POST"], ["d", crypto.randomUUID()]],
      content: "",
    });
    const answer = await fetch("/setup/enter", {
      method: "POST",
      headers: { Authorization: "Nostr " + btoa(JSON.stringify(event)) },
    });
    if (answer.ok) {
      location.assign("/setup");
    } else {
      said.textContent = (await answer.json()).message;
    }
  } catch {
    said.textContent = "Your signer did not sign.";
  }
});
`;

const hashed = (text: string): string =>
  `'sha256-${createHash("sha256").update(text).digest("base64")}'`;

/** For every answer under `/setup`. */
export const PAGE_HEADERS: Record<string, string> = {
  "Content-Security-Policy": [
    "default-src 'none'",
    `style-src ${hashed(STYLE)}`,
    `script-src ${hashed(SCRIPT)}`,
    "connect-src 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
    "base-uri 'none'",
  ].join("; "),
  "X-Content-Type-Options": "nosniff",
  // Not "no-referrer": a browser then sends a form without the origin that is looked at.
  "Referrer-Policy": "same-origin",
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cache-Control": "no-store",
};

const page = (title: string, body: string, refresh = false): string => `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width">
${refresh ? `<meta http-equiv="refresh" content="${LOOK_AGAIN}">\n` : ""}<title>${escaped(title)}</title>
<style>${STYLE}</style>
${body}
</html>
`;

const COMMAND = "node /app/dist/admin-main.js setup-code";

/** Before anybody has shown who they are: nothing here says whose gateway it is. */
export const enterPage = (name: string, problem?: string): string =>
  page(
    `${name}: setup`,
    `<h1>${escaped(name)}</h1>
<p>This page sets the server up. It is for the one person the server belongs to.</p>
${problem === undefined ? "" : `<p class="said bad" role="alert">${escaped(problem)}</p>\n`}<form method="post" action="/setup/enter">
<label for="code">The code</label>
<input type="text" id="code" name="code" required autocomplete="off" autocapitalize="none" spellcheck="false">
<button>Open</button>
</form>
<h3>Where the code is</h3>
<p>The server prints it when it starts, until a signer is paired. With Docker you see it with
<code>docker compose logs gateway</code>, at a hosting platform in the log of the service.</p>
<p>Later, or if it does not work any more, ask for a new one on the machine the server runs on. It is good
for one hour and for one time:</p>
<p><code>docker compose exec gateway ${COMMAND}</code></p>
<p>At a hosting platform that is <code>${COMMAND}</code> in the shell of the service.</p>
<h3>Without a code</h3>
<p>If this browser has a signer with your key (an extension, for example), sign in with that.</p>
<button id="signer" class="plain" type="button" hidden>Sign in with my signer</button>
<p id="signer-said" class="bad" role="alert"></p>
<script>${SCRIPT}</script>`,
  );

const button = (action: string, text: string, kind = ""): string =>
  `<form method="post" action="/setup/${action}"><button${kind ? ` class="${kind}"` : ""}>${text}</button></form>`;

const time = (seconds: number): string =>
  `${new Date(seconds * 1000).toISOString().slice(0, 16).replace("T", " ")} UTC`;

/** The signer sent this address. Whoever reads the page decides whether to open it. */
const signersPage = (url: string | undefined): string =>
  url === undefined
    ? ""
    : `<p class="said">Your signer wants you to confirm something on a page of its own. Open it only if you know it:<br>
<a href="${escaped(url)}" rel="noreferrer noopener" target="_blank"><code>${escaped(url)}</code></a></p>\n`;

const waiting = ({ address, page: url }: SetupState): string =>
  `<section>
<h2>Waiting for your signer</h2>
${signersPage(url)}${
  address === undefined
    ? "<p>Open your signer now. It may ask you whether this server may connect.</p>"
    : `<p>Scan this with your signer, and allow it to connect.</p>
${qrSvg(address, "The address for your signer")}
<p>Is the signer on this device? <a href="${escaped(address)}">Open it here</a>, or copy the address into it:</p>
<p><code>${escaped(address)}</code></p>
<p class="soft">The address is good for one signer. Show it to nobody else.</p>`
}
<p class="soft">This page looks again every ${LOOK_AGAIN} seconds.</p>
${button("stop", "Stop", "plain")}
</section>`;

const PAIR = (proposed: readonly string[]): string => `<h3>Your signer shows an address</h3>
<p>It begins with <code>bunker://</code>. Your signer makes one when you add an app or a connection.</p>
<form method="post" action="/setup/pair">
<label for="address">Address of your signer</label>
<input type="text" id="address" name="address" required autocomplete="off" autocapitalize="none" spellcheck="false" placeholder="bunker://…">
<button>Pair</button>
</form>
<h3>Your signer scans a code</h3>
<p>Then the two need a relay to meet at. Take one that your signer uses; its settings show them.</p>
<form method="post" action="/setup/offer">
<label for="relays">Relay</label>
<input type="text" id="relays" name="relays" required autocomplete="off" autocapitalize="none" spellcheck="false" placeholder="wss://relay.example.com" value="${escaped(proposed.join(" "))}">
<button>Show the code</button>
</form>`;

const signer = (s: SetupState): string => {
  if (s.signer === "other") {
    return `<p class="good">This server signs in with the key file you gave it (<code>OWNER_KEY_FILE</code>).</p>
<p>Whoever gets that file is you, for ever. A signer is the better way: take the setting and the file away,
start the server again, and pair one here. Messages that come before you have paired it do not ring at relays
that want a sign-in, so have the signer ready.</p>`;
  }
  if (s.signer === "remote") {
    return `<p class="good">Paired since ${time(s.since ?? 0)}.</p>
${
  s.reachable
    ? ""
    : `<p class="bad">None of your signer's relays answers at the moment. What is signed in stays so, and this
server goes on trying.</p>\n`
}${signersPage(s.page)}<p>Let your signer always allow this server to sign in at relays (kind 22242). Otherwise it asks you
for each relay, and again whenever a connection was lost.</p>
${button("unpair", "End the pairing", "plain")}
<p class="soft">The server then signs in nowhere any more, at once. Public posts go on ringing.</p>
<details><summary>Pair another signer in its place</summary>
${PAIR(s.proposed)}
</details>`;
  }
  return `<p>Most relays show your private messages to you alone. To ring for them, this server has to sign in
there as you. It never gets your secret key: it asks your <strong>signer</strong>, an app that keeps the key
and can sign for others (“remote signer”, “bunker” or NIP-46 in its description).</p>
<p><strong>It asks for one thing:</strong> to sign in at your relays (kind 22242). Not to write posts, and not
to open messages. If your signer offers to allow more, say no.</p>
<p>Without a signer the server works too, but only for what everybody can read.</p>
${PAIR(s.proposed)}`;
};

const relay = ({ url, posts, messages, calls, note }: SetupRelay): string => {
  const parts = [
    posts && `Posts: ${posts}`,
    messages && `Messages: ${messages}`,
    calls && `It ${calls}`,
  ];
  const words = parts.filter(Boolean).join(". ");
  return `<li><code>${escaped(url)}</code><br>${words}.${note === undefined ? "" : `<br><span class="soft">${escaped(note)}</span>`}</li>`;
};

const relays = (s: SetupState): string => {
  if (s.devices === 0) {
    return "<p>None yet. They come with the first phone or browser, which says where you read.</p>";
  }
  const stuck = s.relays.some((r) => r.needsYou);
  return `<ul>${s.relays.map(relay).join("\n")}</ul>
${
  stuck
    ? s.signer === "none"
      ? "<p><strong>Needs you</strong> means that the relay asks for a sign-in. Pair a signer above.</p>"
      : `<p><strong>Needs you</strong> means that the relay asks for a sign-in and your signer has not given one. Have
it open, then:</p>
${button("ask", "Ask my signer again")}`
    : ""
}`;
};

const devices = (count: number): string =>
  count === 0
    ? "No phone or browser is registered yet."
    : count === 1
      ? "One phone or browser is registered."
      : `${count} phones and browsers are registered.`;

export const setupPage = (s: SetupState): string => {
  const said = s.said
    ? `<p class="said ${s.said.ok ? "good" : "bad"}" role="status">${escaped(s.said.text)}</p>\n`
    : "";
  const head = `<h1>${escaped(s.name)}</h1>
<p>This server is for <code>${escaped(s.owner)}</code>, and for nobody else.</p>
${said}`;
  if (s.trying) {
    return page(`${s.name}: setup`, head + waiting(s), true);
  }
  return page(
    `${s.name}: setup`,
    `${head}<section>
<h2>Your signer</h2>
${signer(s)}
</section>
<section>
<h2>Your phone or browser</h2>
<p>In your Nostr app choose a push server of your own, and scan this or type the address:</p>
${qrSvg(s.origin, "The address of this server")}
<p><code>${escaped(s.origin)}</code></p>
<p class="soft">There is no secret in it. Your app then asks you to sign, and that is how this server knows that
it is you. Anybody else is turned away.</p>
<p>${devices(s.devices)}</p>
</section>
<section>
<h2>Relays</h2>
${relays(s)}
</section>
<section>
<h2>If this machine is lost or somebody gets into it</h2>
<p>End the pairing in your signer, in its list of apps or connections. That counts wherever this server is.
Whoever has its data can sign in to relays as you until you do.</p>
</section>
<section>
<details><summary>Delete everything</summary>
<p>This ends the pairing and deletes the registrations of your phones and browsers and the keys this
server made for itself. Then it stops. If it is started again it is a new server, with a new code.</p>
<p>It cannot delete your backups, nor what you wrote into its settings.</p>
<form method="post" action="/setup/delete">
<label class="check"><input type="checkbox" name="sure" value="yes" required> Yes, delete everything</label>
<button class="end">Delete everything</button>
</form>
</details>
${button("leave", "Close this page for this browser", "plain")}
</section>`,
  );
};

export const deletedPage = (name: string): string =>
  page(
    name,
    `<h1>Everything is deleted</h1>
<p>The server stops now. If it is started again, by Docker or by you, it is a new one: its output has a new
code for its setup page.</p>
<p>Look into your signer too, and take the right to sign in away if this server is still in its list.</p>`,
  );
