# CRR1-k8s: a connection the host refused on its credential says why, and offers the Credentials page

Branch `fix/connection-credential-refusal`, cut from `feature/ui-next` at c5cdc702. Host: omniviewdev/omniview#1027 and #1029, vendored from `main` at the merge commit `d366b2fe7`. Status of the host side: its `docs/ui-next/status/CRR1.md`.

## What the owner saw

The landing drew a connection the host refused for a credential as "Needs sign-in" with a **Sign in** button and "The provider requires authentication." (an issuer that refused for good), or as "Connection failed" with "The connection did not start." (a server mismatch). The cause was only on the credential's page.

## What it does

- The landing draws what the host tells it: `word`, `reason` and `state` are the host's, and since the host's words name the six credential refusals (`failed`, with one line of the cause) the row says "Connection failed" and why, and offers **Retry**, never **Sign in**.
- `ConnectionV1.credentialRefused` (vendored contract, host `d366b2fe7`) becomes `ConnectionRow.credentialRefused`. Where the host has `ConnectionsHostV1.openCredentials`:
  - the notice of "Couldn't open <name>." (and of the other verbs) has a **Credentials** button beside Dismiss while the connection is one the host refused on its credential, read from the list NOW (the refusal reaches the list after the answer does);
  - the notice on the connection's own page has the same button;
  - the connection's menu has **Open Credentials** after **Connect**.
- A host that predates the members, or a failure that is no refusal of the credential, shows none of it.

## What ran

- `vitest run` in `ui`: 191 files, 6,266 tests pass; new: the row, the page's notice and button, the answer's button (read from the live list), and the absence of both (an ordinary failure, a host without `openCredentials`). `tsc` (`pnpm run typecheck`) and `eslint src/`: 0 errors (3 warnings, none in the files changed).
- Negative control: with `hooks.ts` as on `feature/ui-next` the new page test fails; restored it passes.
- WebKit 1440x900 of the real `ConnectionsList` over the vendored kit and the real runtime, with a stand-in host (a scratch Vite page, deleted): `CRR1-k8s/landing-before-webkit-1440x900.png` (the old words: Needs sign-in and Sign in for the refused connection), `landing-after-webkit-1440x900.png` (Connection failed, the cause, Retry), `landing-after-couldnt-open-webkit-1440x900.png` (after Retry: the notice with Credentials). The row of a real 401 is still "Needs sign-in" in the same pictures.

## Not verified

- Not run against the live demo or a real host (it is in use). The words the landing draws come from the host's PR; here the host is a stand-in that answers with them.
- A start that fails because a credential cannot be served (a recipe refused for good, an input gone or rejected, a locked keychain at use) is now `CREDENTIAL_UNUSABLE` in the host (#1029), so the landing draws "Connection failed", the cause and Credentials for it; a credential gone or of another type at the attach is still `UNAUTHORIZED` (a class shared with a plugin that lost its bind).

## Vendoring

`hack/vendor-host.sh` at host `d366b2fe7`: `ui/src/contract/v1.ts` (the two members), `page.ts` (the commit in its header), `HOST_COMMIT`, the kit pack and the runtime pack (`omniviewdev-kit-0.7.4.tgz`, `omniviewdev-runtime-0.7.4.tgz`, rebuilt from the host's stack) and the lockfile lines. Vendor again if the host commit changes before the merge.
