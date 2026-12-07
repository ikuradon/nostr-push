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
