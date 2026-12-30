# What an app behind a bridge meets

For the tests of a native app and its notification extension, in any language. Copy the files and
note the commit they are from. All keys are small numbers or hashes of words: never use them for
anything else.

| File | What is in it |
| --- | --- |
| `keys.json` | The phone: its account, device token, and for each of two gateways the key pair and secret that open a push, and the subscription's `sub`. `private_key` is the 32-byte P-256 scalar, all values are unpadded base64url |
| `pushes.json` | `apns` is the JSON Apple hands to the app: first the bridge's code, a background push, then one push of each type. `payload` is what stands in `wp`, `type` what the NIP's order makes of it, `gateway` whose keys open it |
| `documents.json` | The three an app reads to find a gateway: the relay's NIP-11, the gateway's, the bridge's |
| `answers.json` | What a gateway and a bridge answer when all goes well |
| `errors.json` | Every error of the NIP's table and two a gateway adds, and every error of the bridge the app can run into. Go by the status and `error`; `message` is for people |
| `proofs.json` | `bridge_proof` values with the request they came with, the time, and whether a gateway takes them; those with `blind` are a version 2. The first two are the vectors of GUIDE §3. `blinded` is the hash an app gives the bridge, and what it is made of |

Everything is about one phone, person, gateway and bridge, those of the vector in GUIDE §3. What a
server draws at random (handles, secrets, tokens, codes) has a fixed value here.

`pnpm fixtures` writes the files anew. A test compares them with what the code says today and with
what a gateway and a bridge really send.
