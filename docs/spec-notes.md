# Spec notes from the reference implementation

Points where `spec/NIP-WP.md` (wire version 1) or `spec/GUIDE.md` is ambiguous, or where the
implementation had to pick a reading. None of these invent wire behaviour; each states the
reading the code uses so it can be confirmed or corrected in the NIP.

## Protocol (`packages/protocol`)

1. **Padded base64url.** The NIP says `vapid_public_key`, `p256dh` and `auth` are unpadded
   base64url and gateways compare decoded bytes. GUIDE §3 requires a *padded* key to
   canonicalise and verify. The decoder therefore tolerates trailing `=` everywhere and all
   comparisons use decoded bytes; the encoder always emits unpadded.
2. **NIP-98 `d` tag entropy.** "At least 64 random bits" does not fix an encoding, so a
   verifier cannot measure it. The verifier requires a `d` tag of at least 11 characters
   (64 bits in unpadded base64url); the SDK sends 128 bits (22 characters).
3. **NIP-98 `payload` on bodyless requests.** The NIP requires the tag "whenever there is a
   body". For requests without a body the verifier accepts the tag absent or equal to the
   SHA-256 of the empty string.
4. **`from` map entry for `dm`.** `dm` "takes no sender filter", but the NIP does not say
   whether a `from` map containing `dm` is an error. The checker ignores such an entry
   rather than answering `400 preference`.
5. **kind:1111 `a` parent hint.** GUIDE §1.3 says the parent's "pubkey element" is the hint.
   For an `a` parent the pubkey is taken from the address coordinate (`kind:pubkey:d`).
6. **GUIDE §3 vector.** The bridge_proof vector is now checked by a second implementation
   (`@noble/curves` BIP-340 with all-zero auxiliary randomness): the serialised array, its
   SHA-256 and the signature all match the published values.

## SDK and Service Worker (`packages/sdk`, `packages/sw`)

7. **Gateway of the receiving endpoint.** A Service Worker cannot tell which endpoint a push
   arrived on. Following GUIDE §5 ("a web origin has one endpoint, so its gateway is the
   selected one"), the worker routes by the selected gateway stored by the SDK. It never
   matches, or uses the token of, a record of another gateway: retired records left by a
   gateway switch are deleted by the page (`retryRetiredDeletes`), not from a push.
8. **"Current subscription" for `expiring`.** The worker treats every non-retired record of
   the selected gateway as the current subscription of its account.
9. **`pushsubscriptionchange` across origins.** A worker holds no signer, so an endpoint
   replacement that changes origin (`401 origin_change_requires_nip98`), a `404`, or a
   network failure is flagged on the record for the page to finish with NIP-98 in the
   foreground (re-creation is foreground-only per the NIP).
10. **Generic text for an unmatched activation push.** The NIP keeps early activation codes
    "with its `sub` and `to`"; the worker shows generic text and stores the code under
    (selected gateway, `sub`, `to`) until the create returns (dropped after 10 minutes).
    The SDK saves the record before it scans for codes, and the worker stores the code before
    it looks for the record again, so whichever runs second posts the code.
11. **Gateway switch step 5** (fresh `kind:30390` per NIP-9A relay) is out of scope until
    stage 2 (NIP-9A ingest); `switchGateway` performs the other steps.
