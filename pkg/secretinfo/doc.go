// Package secretinfo describes what the value of some kinds of Secret says about itself without handing out the credential it holds: which registries a pull Secret has credentials for, and what a service account token claims.
//
// It is the sibling of `certinfo`, which does the same for certificates, and it holds to the same rule: what is described is public, and what is secret never leaves. No password, no `auth` value, no identity token, no registry token and no bearer token is in anything
// this package returns, in any encoding and in any error. The parsers read the secret in memory to say what it is (that a password exists, whose it is) and drop it when they return.
//
// Every string it returns is text a page can draw as it is: it has been through the same escaping as `certinfo`'s (a byte that is no text, a control character or one that reorders text is written as an escape).
package secretinfo
