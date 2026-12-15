// Package certinfo describes what a value holds of X.509 material: the certificates of a PEM or DER chain or bundle, certificate requests (PKCS#10), public keys and private keys, as plain data a page can draw.
//
// It is the one parser of the plugin's certificate viewer (the Overview cards of a Secret and the viewer's General and Details tabs) and is written to be reused by anything else that holds PEM: a cert-manager Certificate's Secret, an Ingress
// TLS Secret, a webhook's caBundle, the certificates of a kubeconfig. It knows nothing of Kubernetes: its input is bytes.
//
// What it holds to, and what its tests pin:
//
//   - A private key is identified and never carried. A block that holds one answers its format, whether it is encrypted, its algorithm, size and curve, and the hash of the PUBLIC key it belongs to (which ties it to a certificate); no byte of it,
//     in any encoding, is in any value this package makes, and an error never carries input bytes.
//   - Only public material is exported: a certificate, a request and a public key come with their PEM, so that a person can copy or save them.
//   - No trust is claimed. Nothing here consults a trust store, a clock, a revocation list or the network. A chain is checked as the bundle holds it: each certificate's signature against the key of the certificate that names it as its issuer, and whether
//     that certificate may sign certificates. It never says a chain is trusted, valid or complete for anyone; it says what is in the bundle and how the certificates in it relate. A moment (the validity of a certificate) is an instant, and what it
//     means now is for the caller's clock.
//   - Every string is valid UTF-8 that a page can draw as it is: a byte that is not text, a control character and a character that reorders text are written as an escape, so a name cannot hide what it says.
//   - Malformed input is an answer and not a failure: a block that does not parse is a block with an error in fixed words, and a value with no block at all has none. Nothing here panics on any input.
package certinfo
