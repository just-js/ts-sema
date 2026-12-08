# @beardsoft/ts-sema

[![npm version](https://img.shields.io/npm/v/@beardsoft/ts-sema)](https://www.npmjs.com/package/@beardsoft/ts-sema)
[![CI](https://github.com/just-js/ts-sema/actions/workflows/push.yml/badge.svg)](https://github.com/just-js/ts-sema/actions/workflows/push.yml)
[![OpenSSF Scorecard](https://api.scorecard.dev/projects/github.com/just-js/ts-sema/badge)](https://scorecard.dev/viewer/?uri=github.com/just-js/ts-sema)
[![Socket Badge](https://badge.socket.dev/npm/package/@beardsoft/ts-sema/0.0.1)](https://badge.socket.dev/npm/package/@beardsoft/ts-sema/0.0.1)
[![types](https://img.shields.io/npm/types/@beardsoft/ts-sema)](https://www.npmjs.com/package/@beardsoft/ts-sema)
[![node](https://img.shields.io/node/v/@beardsoft/ts-sema)](https://www.npmjs.com/package/@beardsoft/ts-sema)
[![license](https://img.shields.io/npm/l/@beardsoft/ts-sema)](https://github.com/just-js/ts-sema/blob/main/LICENSE)

A fast TypeScript type checker for Node and Bun: Bun's checker (the engine of `bun check`, a native port of
Microsoft's typescript-go) as a native addon. Check a project from JavaScript, in-process, without `tsc`, without a
TypeScript install, and without node-gyp or any install script: npm downloads one prebuilt binary for your platform.

- **TypeScript 7.0.2** semantics and diagnostics, with all of its `lib.*.d.ts` files built in
- **Async or sync**: `check()` runs on a worker thread; `checkSync()` on the calling one
- **Your own lib files**: limit a process to the standards you support (say ES2022 without DOM), from memory
- **Also a C library**: the same binary works with `node:ffi`, `bun:ffi`, Python ctypes or C (`bun_sema_*`)
- **Verifiable**: no install scripts; npm provenance on every package, signed build attestations, an SBOM (see Security)

## Install

```sh
npm install @beardsoft/ts-sema        # or: bun add @beardsoft/ts-sema
```

npm (and Bun) install only the package for your machine, chosen by `os`/`cpu`/`libc`:

| platform | package |
| --- | --- |
| Linux x64, glibc | `@beardsoft/ts-sema-linux-x64` |
| Linux x64, musl (Alpine) | `@beardsoft/ts-sema-linux-x64-musl` |
| Linux arm64, glibc | `@beardsoft/ts-sema-linux-arm64` |
| Linux arm64, musl (Alpine) | `@beardsoft/ts-sema-linux-arm64-musl` |
| macOS arm64 (Apple silicon) | `@beardsoft/ts-sema-darwin-arm64` |
| macOS x64 (Intel) | `@beardsoft/ts-sema-darwin-x64` |
| Windows x64 | `@beardsoft/ts-sema-win32-x64` |

Not yet: Windows arm64. Requires Node 18+ or Bun (on Windows tested with Node only). Each platform package is one ~15 MB file
(`ts_sema.node`, ~6 MB to download), with no dependencies and no install scripts. Don't install with
`--omit=optional` (`--no-optional`): the binary comes as an optional dependency.

## Usage

```js
import { check, checkSync } from '@beardsoft/ts-sema'

// A tsconfig.json, or a directory that has one. On a worker thread: the event loop keeps running.
const report = await check('./tsconfig.json')
if (!report.ok) {
  console.error(report.output)          // the diagnostics, as `tsc --pretty false` would print them
  process.exitCode = 1
}

// The same on the calling thread, here with 2 checker threads (default: one per core).
const again = checkSync('./my-project', { threads: 2 })
console.log(`${again.errors} errors, ${again.files_checked} files checked in ${again.check_ms} ms`)
```

The report:

```ts
interface Report {
  ok: boolean           // no errors
  errors: number
  files_loaded: number  // files read: sources, declaration files, lib files
  files_checked: number
  load_ms: number       // reading and parsing
  check_ms: number      // binding and checking
  output: string        // the diagnostics and a summary line
}
```

`check(project, options?)` and `checkSync(project, options?)` take `options.libDir` (a directory of `lib.*.d.ts` files
to use instead of the built-in ones) and `options.threads` (a non-negative integer; 0 or unset: one per core; more
than the core count counts as the core count). Arguments are validated, not coerced: a non-string project or `libDir`, or a path with a NUL character, is a
`TypeError`; any other `threads` (negative, fractional, a string) is a `RangeError` (from 0.0.4: before, `threads: -1`
aborted the process). Checks run one at a time within a process.

### Choosing the standards a project may use

The built-in lib files are TypeScript 7.0.2's. `setLibs()` replaces them for the whole process, once, before the
first check. Only the files you register then exist, so a tsconfig that asks for another lib fails the check:

```js
import { checkSync, setLibs, builtinLibSet } from '@beardsoft/ts-sema'

// ES2022 and everything it references (es2021, ..., es5): no DOM, so `document`, `fetch` and even `console` are
// errors unless the project declares them itself.
setLibs(builtinLibSet(['es2022']))
console.log(checkSync('./server').output)
```

- `builtinLibSet(names)`: built-in lib files by tsconfig `lib` name (`'es2022'`, `'dom'`, `'webworker'`, ...) plus
  every file they reference, as `{ 'lib.es2022.d.ts': text, ... }`.
- `setLibs(files)`: any `{ name: text }` set, including your own versions of the files.
- `builtinLib(name)` (`'es2022'` or `'lib.es2022.d.ts'`) returns one file's text, `builtinLibNames()` all 108 names.

### As a shared library, through FFI

`libraryPath` is the path of the installed binary. It is also a plain shared library exporting the C API, so any
FFI can call it (this one needs Node 26.1+'s `node:ffi`):

```js
import { libraryPath } from '@beardsoft/ts-sema'
import { dlopen, toString } from 'node:ffi'

const { functions: ts } = dlopen(libraryPath, {
  bun_sema_check: { arguments: ['string', 'pointer', 'uint32', 'buffer'], return: 'pointer' },
  bun_sema_free: { arguments: ['pointer'], return: 'void' }
})
const report = ts.bun_sema_check('./tsconfig.json', null, 0, new BigUint64Array(1))
console.log(JSON.parse(toString(report)).output)
ts.bun_sema_free(report)
```

The C API (`ts_sema.h`) and examples for `bun:ffi` and Deno are in the
[repository](https://github.com/just-js/ts-sema/tree/main/bindings).

### ESM and CommonJS

The package is ESM. From CommonJS, use `await import('@beardsoft/ts-sema')`, or `require()` it on Node 20.19+/22.12+,
which can load ES modules. TypeScript types are included.

## Versions

| @beardsoft/ts-sema | TypeScript | Bun's checker |
| --- | --- | --- |
| 0.0.5 | 7.0.2 | Bun 1.4.6, before its release (`7b6f749`) |
| 0.0.1 - 0.0.4 | 7.0.2 | Bun 1.4.4 (`1917b1a`) |

Diagnostics are those of `bun check` at that Bun version (a port of typescript-go at that TypeScript version).

## Security

- **No install scripts, no dependencies**: installing runs no code; npm only downloads the one platform package
  for your machine, a prebuilt `ts_sema.node`.
- **Built in public CI**: every binary is built by GitHub Actions in [just-js/ts-sema](https://github.com/just-js/ts-sema)
  from the tagged commit, never on a developer machine.
- **Provenance**: each version of each package is published from that release workflow with npm trusted
  publishing (no npm tokens) and carries an npm provenance attestation linking it to the commit and the run; the
  release assets it is made from carry signed GitHub build attestations and are checked against the release's
  `SHA256SUMS` before publishing.
- **Immutable releases**: the GitHub release a version is made from is published only with all its assets and
  can't be changed afterwards (from 0.0.3); the release workflow verifies it before staging anything on npm.
- **Human approval**: CI can only stage a version; a maintainer approves each one with 2FA before it is public.
- **SBOM**: every package carries `sbom.cdx.json` (CycloneDX 1.6, from 0.0.3): a platform package lists every crate
  compiled into its `ts_sema.node`, with licenses and checksums, and the bundled C libraries (the same file as
  `ts-sema-<target>.cdx.json` on the [GitHub release](https://github.com/just-js/ts-sema/releases)); this package
  lists its platform packages and the tools that built and published it, pinned by hash.
- **Debug symbols**: the addon ships without debug info (function names kept); the split-off debug files are a
  release asset of their own (`ts-sema-<target>-debug.tar.gz`) for debugging a crash offline.
- **Scanned**: CodeQL and OpenSSF Scorecard run on the repository; vulnerabilities can be reported privately
  ([SECURITY.md](https://github.com/just-js/ts-sema/blob/main/SECURITY.md)).

### Verifying what you installed

```sh
npm audit signatures        # registry signatures and provenance attestations of what you installed
gh release verify <version> -R just-js/ts-sema                      # the GitHub release (0.0.3+)
gh attestation verify ts-sema-<target>.tar.gz -R just-js/ts-sema    # a release asset you downloaded
```

Or everything at once from a clone of [just-js/ts-sema](https://github.com/just-js/ts-sema):
`node verify.js <version> --npm`.

0.0.1 was published by hand and has registry signatures only; 0.0.2 and later have provenance.

### Scores and public records

- [OpenSSF Scorecard](https://scorecard.dev/viewer/?uri=github.com/just-js/ts-sema): the repository's security practices
- [deps.dev](https://deps.dev/npm/%40beardsoft%2Fts-sema): dependencies, advisories, provenance, Scorecard
- [Socket](https://socket.dev/npm/package/@beardsoft/ts-sema): supply-chain analysis of the package
- [GitHub attestations](https://github.com/just-js/ts-sema/attestations): the build attestations of the release assets

## License

MIT for ts-sema's own code. The binary contains Bun's checker (MIT), which is a port of typescript-go and carries
TypeScript's messages and lib files (Apache-2.0), plus mimalloc (MIT), code derived from zstd (BSD-3-Clause) and, on musl, LLVM's
libunwind; `NOTICE` and the `LICENSE*` files in each package list them. Source, build and issues:
[github.com/just-js/ts-sema](https://github.com/just-js/ts-sema).
