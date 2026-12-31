# Running a push gateway for yourself

It rings your phone and your browsers, for you alone, and with your signer it can sign in to your relays as
you. What that means, what it can see and how to end it stands in the [README of the gateway](../../README.md),
"A gateway for one person". This page is about the machine.

It has to be awake all the time, because it keeps the connections to your relays: a computer that sleeps,
or a plan that puts a program to sleep when nobody visits it, will not do. It needs a name with `https:`, a
volume that stays, 256 MB of memory and hardly any processor (**What it costs**).

## On a machine of yours, with Docker

You need a server with Docker and Compose, a name that leads to it (an `A` record, and `AAAA` if it has
IPv6), and its ports 80 and 443 open.

```sh
git clone https://github.com/ikuradon/nostr-push && cd nostr-push/packages/gateway/examples/personal
cp .env.example .env                  # fill in three lines: DOMAIN, OWNER, CONTACT
docker compose up -d --build
docker compose logs gateway           # has a code
```

Then open `https://<your name>/setup`, enter the code and pair your signer. The page has the address of your
gateway as a code for your phone. That is all.

Two services run: the gateway, which only the other one reaches, and [Caddy](https://caddyserver.com), which gets
the certificate by itself and passes on what is meant for outside. Everything worth keeping is in one
volume (`nostr-push_data`); a second one has the certificate and nothing else, so that the program that
faces the Internet has no way to your gateway's keys. Do you run a proxy already? Leave `proxy` out, publish the
port to this machine alone (`ports: ["127.0.0.1:8080:8080"]`), and pass on the paths that stand in the
[`Caddyfile`](Caddyfile).

**A secret key instead of a signer** (`OWNER_KEY_FILE`) is not prepared here. Read first in the README of the
gateway what such a file means.

## At a hosting platform

You rent the machine from somebody who runs it. **They can read what the gateway can, and could sign in as you
while the pairing lasts.** So pair a signer there and never give such a platform your secret key: nothing here
asks for it. A name and a certificate come with the platform.

These two were chosen from what their documentation said on 2026-12-31. Nobody has started a gateway there with
these files yet; if you do, tell us what was wrong.

| | [Render](https://render.com) | [Fly.io](https://fly.io) |
| --- | --- | --- |
| File | [`render.yaml`](../../../../render.yaml) | [`fly.toml`](fly.toml) |
| How | in the browser | in a terminal |
| A month | $7.25: $7 for the smallest paid plan, $0.25 for 1 GB of disk ([prices](https://render.com/pricing)) | $2.34 in the cheapest regions, others cost more: $2.19 for the machine, $0.15 for 1 GB of volume. With a card in your account the first $5 of a month are free ([prices](https://docs.fly.io/about/pricing)) |
| Copies of the volume | one a day, kept for 7 days ([disks](https://render.com/docs/disks)) | one a day, kept for 5 days ([volumes](https://docs.fly.io/volumes/overview)) |
| Secrets as files | `/etc/secrets/<name>` | `[[files]]` in `fly.toml` |

**Render.** Open `https://render.com/deploy?repo=https://github.com/ikuradon/nostr-push`. It asks for `OWNER`, your
public key (`npub1…`), and for `OPERATOR_CONTACT`, an address for the operators of relays (`mailto:…`). When the
service runs, its log has the code, and its address is at the top of its page. New versions come when you
ask for them ("Manual Deploy").

**Fly.io.** With its [command line tool](https://docs.fly.io/flyctl/install):

```sh
git clone https://github.com/ikuradon/nostr-push && cd nostr-push
cp packages/gateway/examples/personal/fly.toml .     # change the first four values
fly launch --copy-config --ha=false                  # one machine: two would be two gateways
fly logs                                             # has a code
```

New versions: `git pull`, then `fly deploy --ha=false`.

At both, a new code for the setup page comes from `node /app/dist/admin-main.js setup-code` in the shell of the
service (Render: "Shell"; Fly.io: `fly ssh console`). Such a platform passes on everything that comes to your
address, not only what our Caddyfile lets through. So `/healthz` is open to anybody, who can read there how
many relays you have; `/metrics` stays closed unless you set `METRICS_TOKEN`.

**Free plans that will not do**: Render's sleeps after 15 minutes without a visitor and has no disk
([free](https://render.com/docs/free)), Koyeb's sleeps after an hour, and that cannot be turned off
([instances](https://www.koyeb.com/docs/reference/instances)), and Railway's is "for small apps that can sleep when idle"
([plans](https://docs.railway.com/reference/pricing/plans)). Railway's plan for $5 a month would do; there the image needs
`RAILWAY_RUN_UID=0` to write to its volume ([volumes](https://docs.railway.com/reference/volumes)), and gives up these
rights before the gateway begins. Services that only start a program for each request (functions,
"serverless") cannot run a gateway at all.

## Behind a home connection

A small computer that is always on is enough. Your phone has to reach it, but seldom: when it registers, when
you change something, and once in a few weeks to stay registered. The notifications go out from the gateway.
What it needs is a name, a certificate and a way in. If your router can pass on the ports 80 and 443, the
files above do the rest, with a name that follows your address (dynamic DNS). If it cannot, or your provider
shares one address among many, take a tunnel: a program beside the gateway that opens the way from inside.
Run `docker compose up -d gateway` without the proxy then, with its port published to this machine alone, and
give `DOMAIN` the name the tunnel has. Ask where the tunnel opens the encryption. With [Tailscale
Funnel](https://tailscale.com/kb/1223/funnel) that is your own machine; with a Cloudflare Tunnel it is Cloudflare,
which can then read who registers and with which relays. If your phone and the gateway are in one private
network (a VPN), nothing has to be open to the world at all; then only relays that call by themselves
(NIP-9A) cannot reach it.

## Updating, backup, moving

**Updating.** `git pull`, then `docker compose up -d --build`; for the proxy `docker compose pull proxy` before that. It
takes a few seconds. What relays got in between is read after the start, and your phone does not have to do
anything. Your signer is asked once for each relay that wants a sign-in. A new version may change the database
so that an older one cannot read it any more: make a backup first if you want to be able to go back. What is new
rings only once you have turned it on in your app.

**Backup.** The volume holds the registrations, the pairing and the gateway's keys. Copy it as a whole, with the
gateway stopped:

```sh
umask 077                             # the copy is for you alone
docker compose stop gateway
docker compose run --rm --no-deps -T --entrypoint tar gateway -c -f - -C /data . > gateway.tar
docker compose start gateway
```

Whoever has this file can sign in to relays as you until you end the pairing at your signer: keep it like a
password. Without a backup little is lost. A new gateway at the same address needs your signer paired and
each phone and browser registered once more, no more than that.

**Moving.** Stop the old gateway first, make the copy, and delete the old one's volumes with `docker compose down -v`: two
that run at once would ring twice. On the new machine, with the same `.env`:

```sh
docker compose build
docker compose run --rm --no-deps -T --entrypoint tar gateway -x -f - -C /data < gateway.tar
docker compose up -d
```

Then let the name lead to the new machine. Keep the name: a gateway with another one is another gateway for
your apps, and each of them has to register there. A copy brought back after days repeats some
notifications.

## What it costs

Measured with ten fake relays on the same machine, three of them with a sign-in, and three registered
devices (a laptop with an Apple chip; Linux in a container was not measured):

| | |
| --- | --- |
| Memory | 85 to 100 MB |
| Processor, waiting | 0.6 % of a core |
| Processor for one event that three relays bring, with its pushes | 3 ms |
| Database, after 300 events | 0.3 MB |
| From the start until it answers | 0.4 s |

The compose file gives it 256 MB. Making the image needs more for a minute than running it: on a very small
machine build it elsewhere, or add swap.
