# CCP v1 golden vectors

`noise-upstream.json` contains the two unmodified Cacophony vector objects
for the CCP suites, selected from
[snow 0.10.3's bundled corpus](https://github.com/mcginty/snow/blob/5916408bb44b1039dcaeb40cea08fd56fc0265b7/tests/vectors/cacophony.txt).
The [original Cacophony corpus](https://github.com/haskell-cryptography/cacophony/tree/master/vectors)
is released under the [Unlicense](https://github.com/haskell-cryptography/cacophony/blob/master/LICENSE)
(public domain). The six messages alternate directions starting with the
initiator; the first two (IK) or three (XXpsk3) are handshake flights.

The CCP transcripts use public synthetic X25519 inputs for reproducibility,
never for live sessions. Noise payloads, ciphertexts, and transcript hashes
are hex. In the IK transport array, directions alternate starting with the
initiator. Rekey both directions on both peers immediately before the indicated
zero-based transport index; do not reset the Noise nonces.

The signature fixtures contain only public verification material. Temporary
P-256 signing keys were generated with ring and discarded. Request messages
are the exact prefixed JCS bytes, not prehashed. WebAuthn signatures use DER;
request signatures use the 64-byte fixed format. All base64url is unpadded.
In the assertion cases, credential_id_b64url is the enrolled ID and
presented_id_b64url is the ID sent by the phone; credential_spki is base64url
DER. Fields after the WebAuthn counter are signed but not interpreted.

Default tests replay the frozen values. To deliberately regenerate only
deterministic CCP fixtures, run the crate tests with the filter
`regenerate_vectors -- --ignored` and review the resulting differences.
Never regenerate the upstream corpus or reissue signatures to fix a failed test.
