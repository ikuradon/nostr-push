# Hosting personal gateways for others

For somebody who wants to run gateways for other people, each of whom gets notifications of their own messages
and of relays that only members can read. The program serves one person and no more: **nothing here is a
feature of it yet.** There is no list of customers, no payment and no page to order one. What follows is
what you have to do yourself, and what you have to tell the people you do it for.

A gateway for many people in one process exists too ("Running a general gateway" in its
[README](../packages/gateway/README.md)). It never signs in as anybody, so it brings neither messages nor what only
members may read.

## One person, one gateway

Each person gets an instance with `MODE=personal`: a container of its own, a volume of its own, keys of its own (it
makes them at its first start) and an address of its own. Never two people in one database, and never one
volume in two containers. What one person's gateway reads at a protected relay must not be able to reach
another's.

- **Limits by the container.** 256 MB of memory for each (it takes about 100), a bound on the processor, a
  read-only root, no rights: the [compose file](../packages/gateway/examples/personal/compose.yml) for one's own gateway
  shows them. One proxy in front can serve all of them, if it passes on the paths of the
  [`Caddyfile`](../packages/gateway/examples/personal/Caddyfile) there and nothing else.
- **Addresses.** Every name with a certificate becomes public in the lists of certificates. So take a name
  that says nothing, neither the person's nor a piece of their public key. The gateway itself names its
  user to nobody.
- **Contact.** `OPERATOR_CONTACT` is yours, not the customer's: operators of relays write to you.
- **When a relay's operator says no**, put the relay into `BLOCKED_RELAYS` of every instance. To a relay all of
  them come from your address: ten customers who read there are ten connections or twenty, and it may take
  them for one visitor who asks too much.

## Only a signer, never a secret key

**Do not take a customer's secret key**, not in a form, not in a message, not as `OWNER_KEY_FILE`, and not if they
offer it. Whoever has it is that person for ever, and you could never prove that you deleted it. A gateway
you host is paired with the customer's own signer (NIP-46), by the customer:

1. You make the instance with their public key as `OWNER`.
2. They open its `/setup`, with the signature of their key in a browser that has a signer, or with a code that you
   send them. A code from its log is good until they have paired; one from `setup-code` for one hour and once.
3. They pair their signer there. It is asked for one thing, to sign in at relays (`kind:22242`). Only a signer
   of `OWNER` can be paired, so you cannot do it for them, and nobody else can.

## What you can see, and what you could do

Say this to your customers before they pair, in your own words and in full. No setting takes it away: you have
the machine.

| You can see | You cannot see |
| --- | --- |
| their public key, and that they are your customer | their secret key |
| the relays they read, and when they are signed in there | what their messages say, and in most cases who sent them |
| posts of protected relays that name them, in plain text, as they arrive | what they write, and what they read elsewhere |
| when a message comes for them, and at which relay (an old one, `kind:4`, shows from whom) | |
| whom they follow and mute, as far as their settings need it | |
| whose new posts they want to hear of, if they turned that on: it stands in no public list | |
| the addresses of their devices at the push services, and from where they registered | |

**You could sign in at relays as the customer for as long as the pairing lasts**, and so read what they may read
there, also at relays they never turned on. The program does not do that; a changed one could. Whoever breaks
into your machine or gets a copy of a volume could do it too. A signer that shows which relay it signs for
lets the customer notice. You could also open their setup page with a code of your own, and end or delete
everything. You could not write posts as them, open their messages, or keep the right once they take
it back.

A copy of a volume is as good as the pairing. Make copies only if you need them (without one the customer pairs
and registers once more, and that is all), keep them encrypted, and say for how long.

## What the customer ends, without asking you

- **At their signer**: they take the right away from the gateway in its list of apps. This counts always, also
  against you. Tell them where it is before they need it.
- **On the setup page**: "End the pairing", and "Delete everything", which deletes the registrations, the pairing
  and the keys and ends the program.
- **In their app**: turning the notifications off takes that device out.

Your part comes after that. A container that starts again by itself is a new, empty gateway that still has the
customer's public key in its settings. So when somebody leaves, stop it, delete its volume, its settings,
its log and your copies of all of these, and tell them that it is done.

## Before you begin

- Run one for yourself for some weeks, with your own signer.
- Look up the law that holds for you: what stands in the table is personal data, and some of it says a lot about a
  person.
- Decide who gets an answer when notifications stop. The gateway shows each relay's state on the setup page and in
  the app, so most questions have their answer there.
