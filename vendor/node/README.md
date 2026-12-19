# Node.js license (vendored)

The installer ships `node.exe` (copied from the Node.js that builds it) with npm and npx in `runtime\`. Its license
is `runtime\LICENSE-node.txt`. A Node.js install on Windows does not always have the LICENSE file, so this folder
keeps the one for the version releases are built with:

| File | From | sha256 |
|---|---|---|
| LICENSE | [nodejs/node v24.20.0](https://github.com/nodejs/node/blob/v24.20.0/LICENSE) | `5888dbb9a1d2b18f2c3e6c5f6af1b39de658372b402a0577b002777f14c62ace` |

`scripts/release.mjs` uses the build Node's own LICENSE when its folder has one. Otherwise it uses this file, but only
when the build Node is v24.20.0 and the hash matches, and stops with an error for any other version: the file lists
the licenses of what that Node version bundles, so it has to match.

To build with another Node version, download `https://raw.githubusercontent.com/nodejs/node/<version>/LICENSE`, put
it here, and update the version and hash here and in `scripts/release.mjs`.
