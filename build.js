// Builds the C-ABI static library from capi/ and vendor/, into dist/:
//   libts_sema.a   the library (with mimalloc.o added for the mimalloc variant)
//   ts_sema.h      its header
//   build.json     what was built: variant, target, RUSTFLAGS, the Bun commit, rustc's version, link flags
//   libts_sema.so  with --shared (libts_sema.dylib on macOS): exports only the C ABI, for dlopen / any FFI
//   ts_sema.node   with --napi: the N-API addon (bindings/napi) for Node, Bun and Deno
//   debug/         the debug info split off the archive, the shared library and the addon, which are shipped
//                  without it (symbols kept): libts_sema.a as built, <file>.debug (Linux, found through the binary's
//                  gnu-debuglink or build-id) or <file>.dSYM (macOS)
//   sbom.cdx.json  the CycloneDX SBOM of what dist/ contains (sbom.js)
// On Windows (MSVC targets; experimental): ts_sema.lib, ts_sema.dll and its import library
// ts_sema.dll.lib, debug info not split off. Needs CC=clang and AR=llvm-ar.
//
//   node build.js [--variant mimalloc|plain] [--target <triple>] [--toolchain <rustup toolchain>] [--jobs <n>]
//                 [--nice <n>] [--cpus <taskset list>] [--mem-floor <MB>] [--native] [--lto off|thin|fat]
//                 [--pgo-gen <dir>] [--pgo-use <file.profdata>] [--no-builtin-libs] [--shared] [--napi] [--test]
//
// --test links test/check.c against the result with build.json's link flags and runs it on test/fixture.
// Needs a nightly Rust toolchain with cargo, and a C compiler (CC, default cc; CFLAGS are added) and ar (AR, default
// ar) for mimalloc, LDFLAGS for --shared and --test; objcopy (OBJCOPY) on Linux and dsymutil + strip on macOS for
// --shared and --napi.
// rustc peaks at about 3 GB for the bun_sema crate. --jobs 1 keeps it to one rustc. --nice, --cpus (taskset) and
// --mem-floor (Linux: kill the build when MemAvailable drops below it, or on heavy major-fault thrash) are for small
// machines. Each variant/flag set is a full rebuild in target/.
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { copyFileSync, createWriteStream, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = dirname(fileURLToPath(import.meta.url))
const target = join(root, 'target')
const dist = join(root, 'dist')
const work = join(target, 'ts-sema')

const args = process.argv.slice(2)
const opt = (name, fallback) => {
  const i = args.indexOf(name)
  return i === -1 ? fallback : args[i + 1]
}
const flag = name => args.includes(name)
const variant = opt('--variant', 'mimalloc')
if (!['mimalloc', 'plain'].includes(variant)) throw new Error(`unknown --variant ${variant}`)
const jobs = opt('--jobs')
const niceness = opt('--nice')
const cpus = opt('--cpus')
const memFloor = Number(opt('--mem-floor', 0))
const pgoGen = opt('--pgo-gen')
const pgoUse = opt('--pgo-use')
// The C ABI (capi/include/ts_sema.h): the only symbols the shared library and the addon export.
const SYMBOLS = ['bun_sema_check', 'bun_sema_free', 'bun_sema_set_libs', 'bun_sema_builtin_lib']
const CC = process.env.CC || 'cc'
const AR = process.env.AR || 'ar'
const OBJCOPY = process.env.OBJCOPY || 'objcopy'
// Extra C flags for mimalloc, e.g. "-arch x86_64" when building for Intel macOS on Apple silicon.
const CFLAGS = (process.env.CFLAGS || '').split(' ').filter(Boolean)
// Extra linker flags for --shared, --napi and --test, e.g. "-L<dir>" for libunwind.
const LDFLAGS = (process.env.LDFLAGS || '').split(' ').filter(Boolean)

const env = { ...process.env }
if (opt('--toolchain')) env.RUSTUP_TOOLCHAIN = opt('--toolchain')
const run = (cmd, argv, opts = {}) => execFileSync(cmd, argv, { encoding: 'utf8', env, ...opts })
const log = s => console.log(`build: ${s}`)
// The limits apply to every compiler this script starts.
const limited = (cmd, argv) => {
  let pre = []
  if (cpus) pre = ['taskset', '-c', cpus]
  if (niceness) pre = ['nice', '-n', niceness, ...pre]
  return pre.length ? [pre[0], [...pre.slice(1), cmd, ...argv]] : [cmd, argv]
}

const rustcInfo = run('rustc', ['-vV'])
const triple = opt('--target', rustcInfo.match(/^host: (.+)$/m)[1])
const musl = triple.includes('musl')
const windows = triple.includes('windows')
const lto = opt('--lto', 'off')
// clang for MSVC targets: the DLL C runtime, which Rust's MSVC targets use, and lld.
const msvcCompile = windows ? ['-fms-runtime-lib=dll'] : []
// clang's driver (not clang-cl) links the static runtime, libcmt, whatever -fms-runtime-lib says.
const msvcLink = windows ? ['-fuse-ld=lld', '-Wl,/nodefaultlib:libcmt', '-lmsvcrt', '-lucrt', '-lvcruntime'] : []
log(`${variant} for ${triple}, ${rustcInfo.split('\n')[0]}`)

// Newer nightlies split `allocator_api`, and Bun (pinned to an older nightly) only enables the old feature. A rustc
// that knows `allocator_ext` gets it enabled in every crate; one that doesn't never needed it.
// The probe's output goes to a scratch file, never /dev/null: rustc writes a temporary file and renames it over its
// output path, so as root `-o /dev/null` replaces the device with a regular file (found 2026-10-24).
function knowsFeature (name) {
  mkdirSync(work, { recursive: true })
  const out = join(work, 'probe.rmeta')
  try {
    run('rustc', [`-Zcrate-attr=feature(${name})`, '--crate-type=lib', '--emit=metadata', '-o', out, '-'],
      { input: '', stdio: ['pipe', 'ignore', 'ignore'] })
    return true
  } catch {
    return false
  } finally {
    rmSync(out, { force: true })
  }
}
// --print=native-static-libs: rustc lists the system libraries the staticlib needs (into the cargo log), for build.json.
const rustflags = ['--cap-lints=warn', '--print=native-static-libs']
// --no-builtin-libs: no TypeScript lib files in the library; embedders supply them (bun_sema_set_libs or a directory).
if (flag('--no-builtin-libs')) rustflags.push('--cfg', 'ts_sema_no_builtin_libs')
if (knowsFeature('allocator_ext')) rustflags.push('-Zcrate-attr=feature(allocator_ext)')
if (variant === 'mimalloc') rustflags.push('--cfg', 'bun_sema_mimalloc')
// macOS: LLVM merges identical functions into one plus aliases, and an alias of a weak function (Bun's stand-ins in
// sema/standalone) comes out as a private symbol in a Mach-O object: "Undefined symbols" when linking (found
// 2026-12-08, nightly-2026-11-14). Trampolines keep every symbol.
if (triple.includes('apple')) rustflags.push('-Zmerge-functions=trampolines')
if (flag('--native')) rustflags.push('-C', 'target-cpu=native')
if (pgoGen) rustflags.push(`-Cprofile-generate=${resolve(pgoGen)}`)
if (pgoUse) rustflags.push(`-Cprofile-use=${resolve(pgoUse)}`)

mkdirSync(work, { recursive: true })
const extraObjects = []

// Bun's mimalloc fork, compiled as C with Bun's defines (Bun's scripts/build/deps/mimalloc.ts) but without the malloc
// override: the embedder keeps its own allocator, and only this library uses mimalloc. Bun compiles it as C++ for its
// C++ code, which would pull in libstdc++ (new handler, bad_alloc).
if (variant === 'mimalloc') {
  const object = join(work, 'mimalloc.o')
  const defines = ['MI_STATIC_LIB', 'MI_SKIP_COLLECT_ON_EXIT=1', 'MI_NO_PROCESS_DETACH=1', 'MI_FREE_USE_PAGEMAP=1',
    'MI_BUILD_RELEASE', 'MI_CMAKE_BUILD_TYPE=release']
  // musl: local-dynamic TLS, as Bun does.
  if (musl) defines.push('MI_LIBC_MUSL=1')
  const ccArgs = ['-x', 'c', '-O3', '-g1', ...(windows ? msvcCompile : ['-fPIC']), '-fvisibility=hidden', ...(musl ? ['-ftls-model=local-dynamic'] : []),
    '-Wno-deprecated', ...CFLAGS, ...defines.map(d => `-D${d}`), `-I${join(root, 'vendor/mimalloc/include')}`,
    '-c', join(root, 'vendor/mimalloc/src/static.c'), '-o', object]
  run(...limited(CC, ccArgs), { stdio: 'inherit' })
  extraObjects.push(object)
  log('mimalloc.o built')
}

// cargo, logged to target/ts-sema/cargo.log, with a status line every 20 s.
const cargoArgs = ['build', '--release', '--locked', '-p', 'ts_sema', '--manifest-path', join(root, 'capi/Cargo.toml'),
  '--target-dir', target, '--target', triple, ...(jobs ? ['-j', jobs] : [])]
const cargoEnv = {
  ...env,
  RUSTFLAGS: rustflags.join(' '),
  BUN_CODEGEN_DIR: join(root, 'codegen'),
  CARGO_PROFILE_RELEASE_LTO: lto
}
log(`RUSTFLAGS=${cargoEnv.RUSTFLAGS} LTO=${lto}`)
const logFile = join(work, 'cargo.log')
const status = await new Promise(done => {
  const [cmd, argv] = limited('cargo', cargoArgs)
  const child = spawn(cmd, argv, { env: cargoEnv, stdio: ['ignore', 'pipe', 'pipe'], detached: true })
  const out = createWriteStream(logFile)
  let last = ''
  const onData = chunk => {
    out.write(chunk)
    const compiling = String(chunk).match(/Compiling (\S+)/g)
    if (compiling) last = compiling.at(-1).slice(10)
  }
  child.stdout.on('data', onData)
  child.stderr.on('data', onData)
  const started = Date.now()
  const meminfo = () => {
    try {
      const avail = readFileSync('/proc/meminfo', 'utf8').match(/MemAvailable:\s+(\d+)/)
      const faults = readFileSync('/proc/vmstat', 'utf8').match(/pgmajfault (\d+)/)
      return { avail: avail ? Number(avail[1]) >> 10 : null, faults: faults ? Number(faults[1]) : null }
    } catch {
      return { avail: null, faults: null }
    }
  }
  let prevFaults = meminfo().faults
  const timer = setInterval(() => {
    const { avail, faults } = meminfo()
    const delta = faults === null || prevFaults === null ? 0 : faults - prevFaults
    prevFaults = faults
    const secs = Math.round((Date.now() - started) / 1000)
    log(`${secs}s ${last}${avail === null ? '' : `, ${avail} MB available, +${delta} major faults`}`)
    if (memFloor > 0 && avail !== null && (avail < memFloor || delta > 50000)) {
      log(`watchdog: stopping cargo (${avail} MB available, +${delta} major faults)`)
      process.kill(-child.pid, 'SIGKILL')
    }
  }, 20000)
  child.on('close', code => {
    clearInterval(timer)
    out.end()
    done(code)
  })
})
if (status !== 0) {
  const tail = readFileSync(logFile, 'utf8').split('\n').slice(-30).join('\n')
  console.error(tail)
  throw new Error(`cargo failed (${status}), full log: ${logFile}`)
}

// dist/
rmSync(dist, { recursive: true, force: true })
mkdirSync(dist)
const archiveName = windows ? 'ts_sema.lib' : 'libts_sema.a'
const archive = join(dist, archiveName)
copyFileSync(join(target, triple, 'release', archiveName), archive)
if (extraObjects.length) run(AR, ['rs', archive, ...extraObjects])
copyFileSync(join(root, 'capi/include/ts_sema.h'), join(dist, 'ts_sema.h'))
// What an embedder links besides the archive: dead-code elimination, which is required (the archive refers to ~760
// symbols of Bun's C/C++ side, uWebSockets, BoringSSL, ..., from code the checker never reaches; rustc itself always
// links with it), and rustc's native-static-libs.
const darwin = triple.includes('apple')
const nativeLibs = readFileSync(logFile, 'utf8').match(/native-static-libs: (.*)$/m)?.[1].trim().split(/\s+/) || []
// As clang arguments: on Windows rustc prints "kernel32.lib" and "/defaultlib:msvcrt". mimalloc needs the last four.
const link = windows
  ? ['-Wl,/OPT:REF', ...nativeLibs.map(l => l.startsWith('/') ? `-Wl,${l}` : `-l${l.replace(/\.lib$/, '')}`),
      '-ladvapi32', '-lbcrypt', '-lshell32', '-luser32']
  : [darwin ? '-Wl,-dead_strip' : '-Wl,--gc-sections', ...nativeLibs]

// Windows linkers resolve every symbol before they drop unused functions, so the references to Bun's C++ side fail the
// link even though the checker never gets there (LTO doesn't help: Bun's #[no_mangle] functions count as used in a
// staticlib). So: link once to list what is missing, add an object with a trapping stub for each, every one in a COMDAT
// section that /OPT:REF can drop, and link again. A stub that is still in the map is reachable from the C ABI and needs a
// real definition (capi/lib.rs has two), so that fails the build, as an undefined symbol does on Linux and macOS.
if (windows) {
  const dll = join(work, 'stubs-check.dll')
  const map = join(work, 'stubs-check.map')
  const tryLink = () => {
    const [cmd, argv] = limited(CC, [...CFLAGS, ...msvcCompile, ...msvcLink, '-shared', '-o', dll, archive,
      ...SYMBOLS.map(name => `-Wl,/EXPORT:${name}`), `-Wl,/MAP:${map}`, '-Wl,/errorlimit:0', ...LDFLAGS, ...link,
      '-Wl,/OPT:NOICF'])
    const r = spawnSync(cmd, argv, { encoding: 'utf8', env, maxBuffer: 256 << 20 })
    if (r.error) throw r.error
    return { ok: r.status === 0, text: r.stdout + r.stderr }
  }
  const first = tryLink()
  const missing = [...new Set([...first.text.matchAll(/undefined symbol: (.+)/g)].map(m => m[1].trim()))]
  if (!first.ok && !missing.length) throw new Error(`link failed:\n${first.text.slice(0, 20000)}`)
  const odd = missing.filter(name => !/^[\w.$]+$/.test(name))
  if (odd.length) throw new Error(`undefined symbols that are not plain C names:\n${odd.join('\n')}`)
  if (missing.length) {
    const trap = triple.startsWith('aarch64') ? 'brk #1' : 'ud2'
    const source = join(work, 'stubs.s')
    const object = join(work, 'stubs.o')
    writeFileSync(source, missing.map(name =>
      `.section .text,"xr",discard,"${name}"\n.globl "${name}"\n.p2align 4\n"${name}":\n  ${trap}\n`).join(''))
    run(CC, [`--target=${triple}`, '-c', source, '-o', object], { stdio: 'inherit' })
    run(AR, ['rs', archive, object])
    const second = tryLink()
    if (!second.ok) throw new Error(`link with stubs failed:\n${second.text.slice(0, 20000)}`)
    const left = readFileSync(map, 'utf8').split('\n').filter(line => /stubs\.o\s*$/.test(line))
      .map(line => line.trim().split(/\s+/)[1])
    if (left.length) throw new Error(`missing symbols the C ABI can reach:\n${left.join('\n')}`)
    log(`stubs for ${missing.length} missing symbols, none reachable`)
  }
}

// Debug info: line tables for everything (capi/Cargo.toml's debug = "line-tables-only", Bun's; -g1 for the C), so a
// crash in a release build maps to file:line with the debug asset. The shared library and the addon ship without
// it; it goes to dist/debug/ (a release asset of its own). Linux: objcopy --only-keep-debug, then --strip-debug with a gnu-debuglink to it (gdb also finds it by build-id, as
// /usr/lib/debug/.build-id/xx/rest.debug); macOS: dsymutil, then strip -S. Both keep the symbol table, so backtraces
// and profilers still show function names without the debug files. The static archive is split last (below).
const debugDir = join(dist, 'debug')
const debugIds = {}
function splitDebug (file) {
  mkdirSync(debugDir, { recursive: true })
  const name = basename(file)
  if (darwin) {
    // clang runs dsymutil itself when one command compiles and links with -g (the addon: .c + link), leaving
    // <file>.dSYM next to the output, in dist/; the one in dist/debug/ is the one that ships.
    rmSync(`${file}.dSYM`, { recursive: true, force: true })
    run('dsymutil', [file, '-o', join(debugDir, `${name}.dSYM`)], { stdio: 'inherit' })
    run('strip', ['-S', file])
    debugIds[name] = run('dwarfdump', ['--uuid', file]).match(/UUID: (\S+)/)?.[1] ?? null
  } else {
    const debug = join(debugDir, `${name}.debug`)
    run(OBJCOPY, ['--only-keep-debug', file, debug])
    run(OBJCOPY, ['--strip-debug', `--add-gnu-debuglink=${debug}`, file])
    debugIds[name] = run('readelf', ['-n', file]).match(/Build ID: ([0-9a-f]+)/)?.[1] ?? null
  }
  log(`${name}: debug info split off (${darwin ? 'UUID' : 'build-id'} ${debugIds[name]})`)
}

// --shared: a shared library from the whole archive (mimalloc included) that exports only the C ABI, for dlopen and
// any FFI. libts_sema.so on Linux, libts_sema.dylib (install name @rpath/libts_sema.dylib) on macOS.
const sharedName = windows ? 'ts_sema.dll' : darwin ? 'libts_sema.dylib' : 'libts_sema.so'
const shared = join(dist, sharedName)
if (flag('--shared') && windows) {
  // /IMPLIB: the import library's default name is ts_sema.lib, the static library's.
  run(...limited(CC, [...CFLAGS, ...msvcCompile, ...msvcLink, '-shared', '-o', shared, archive,
    ...SYMBOLS.map(name => `-Wl,/EXPORT:${name}`), `-Wl,/IMPLIB:${join(dist, 'ts_sema.dll.lib')}`, ...LDFLAGS, ...link]),
  { stdio: 'inherit' })
  log(`${sharedName} linked`)
} else if (flag('--shared') && darwin) {
  const list = join(work, 'ts_sema.exports')
  writeFileSync(list, SYMBOLS.map(name => `_${name}\n`).join(''))
  run(...limited(CC, [...CFLAGS, '-dynamiclib', '-o', shared, '-Wl,-all_load', archive,
    `-Wl,-exported_symbols_list,${list}`, '-Wl,-install_name,@rpath/libts_sema.dylib', ...LDFLAGS, ...link]),
  { stdio: 'inherit' })
  log(`${sharedName} linked`)
  splitDebug(shared)
} else if (flag('--shared')) {
  const map = join(work, 'ts_sema.map')
  const exported = [...SYMBOLS]
  const extra = []
  if (pgoGen) {
    // A Rust staticlib doesn't carry the LLVM profiler runtime (rustc adds it only to final binaries): link the
    // sysroot's profiler_builtins rlib, and export __llvm_profile_write_file so a trainer can flush the profile.
    const sysroot = run('rustc', ['--print', 'sysroot']).trim()
    const libdir = join(sysroot, 'lib/rustlib', triple, 'lib')
    const rlib = run('ls', [libdir]).split('\n').find(f => f.startsWith('libprofiler_builtins-'))
    extra.push('-Wl,-u,__llvm_profile_runtime', '-Wl,-u,__llvm_profile_write_file', join(libdir, rlib))
    exported.push('__llvm_profile_write_file')
  }
  writeFileSync(map, `{ global: ${exported.join('; ')}; local: *; };\n`)
  // Instrumentation keeps every function alive, including Bun code that refers to Bun's runtime: no --no-undefined.
  run(...limited(CC, [...CFLAGS, '-shared', '-o', shared, '-Wl,-soname,libts_sema.so', '-Wl,--whole-archive',
    archive, ...extra, '-Wl,--no-whole-archive', `-Wl,--version-script=${map}`,
    ...(pgoGen ? [] : ['-Wl,--no-undefined']), ...LDFLAGS, ...link]), { stdio: 'inherit' })
  log(`${sharedName} linked`)
  splitDebug(shared)
}

// --napi: bindings/napi/ts_sema_napi.c as dist/ts_sema.node, an N-API addon for Node, Bun and Deno, with the archive
// linked in. No node-gyp: plain cc against vendor/node-api-headers. The napi_* functions stay undefined and resolve
// from the host process at load time (macOS: -undefined dynamic_lookup). On musl, LLVM's
// libunwind goes in statically when the .a can be found (UNWIND_STATIC, the compiler's search path, or LDFLAGS' -L
// directories), so the addon needs nothing installed; else the -l flag, with a warning.
function findStatic (name, env) {
  if (process.env[env]) return process.env[env]
  try {
    const found = run(CC, [...CFLAGS, `-print-file-name=${name}`]).trim()
    if (found.startsWith('/') && existsSync(found)) return found
  } catch {}
  for (const flag of LDFLAGS) {
    if (flag.startsWith('-L') && existsSync(join(flag.slice(2), name))) return join(flag.slice(2), name)
  }
  return null
}
// Which package installed a static library ts_sema.node links in, for the SBOM: Alpine's apk database, dpkg, or a
// Homebrew Cellar path. Null fields when none of them knows the file.
function ownerPackage (path) {
  const real = (() => { try { return realpathSync(path) } catch { return resolve(path) } })()
  const cellar = real.match(/\/Cellar\/([^/]+)\/([^/]+)\//)
  if (cellar) return { package: cellar[1], version: cellar[2], manager: 'brew' }
  if (existsSync('/lib/apk/db/installed')) {
    for (const block of readFileSync('/lib/apk/db/installed', 'utf8').split('\n\n')) {
      let dir = ''
      const fields = { files: [] }
      for (const line of block.split('\n')) {
        if (line.startsWith('P:')) fields.package = line.slice(2)
        else if (line.startsWith('V:')) fields.version = line.slice(2)
        else if (line.startsWith('F:')) dir = line.slice(2)
        else if (line.startsWith('R:')) fields.files.push(`/${dir}/${line.slice(2)}`)
      }
      if (fields.files.includes(real) || fields.files.includes(resolve(path))) {
        return { package: fields.package, version: fields.version, manager: 'apk' }
      }
    }
  }
  for (const candidate of [real, resolve(path)]) {
    try {
      const pkg = run('dpkg', ['-S', candidate], { stdio: ['ignore', 'pipe', 'ignore'] }).split(':')[0]
      const version = run('dpkg-query', ['-W', '-f=${Version}', pkg]).trim()
      return { package: pkg, version, manager: 'dpkg' }
    } catch {}
  }
  return { package: null, version: null, manager: null }
}
const linkedStatic = {}
const addon = join(dist, 'ts_sema.node')
if (flag('--napi')) {
  const statics = { '-lunwind': findStatic('libunwind.a', 'UNWIND_STATIC') }
  for (const [lib, path] of Object.entries(statics)) {
    if (!path && link.includes(lib)) log(`warning: no static ${lib.slice(2)} found, ts_sema.node will need the system's`)
  }
  const napiLink = link.map(l => statics[l] || l)
  // The N-API entry points, and the C ABI: the addon doubles as the shared library for FFI (its napi_* imports are weak).
  const exported = ['napi_register_module_v1', 'node_api_module_get_api_version_v1', ...SYMBOLS]
  const sources = [`-I${join(root, 'vendor/node-api-headers/include')}`, `-I${join(root, 'capi/include')}`,
    join(root, 'bindings/napi/ts_sema_napi.c'), archive]
  if (windows) {
    // /IMPLIB: clang's default would be dist/ts_sema.lib, over the static library.
    run(...limited(CC, [...CFLAGS, ...msvcCompile, ...msvcLink, '-O2', '-shared', '-o', addon, ...sources,
      ...exported.map(name => `-Wl,/EXPORT:${name}`), `-Wl,/IMPLIB:${join(work, 'ts_sema.node.lib')}`, ...LDFLAGS,
      ...napiLink]), { stdio: 'inherit' })
  } else if (darwin) {
    const list = join(work, 'napi.exports')
    writeFileSync(list, exported.map(e => `_${e}`).join('\n') + '\n')
    run(...limited(CC, [...CFLAGS, '-O2', '-g1', '-bundle', '-undefined', 'dynamic_lookup', '-o', addon, ...sources,
      `-Wl,-exported_symbols_list,${list}`, ...LDFLAGS, ...napiLink]), { stdio: 'inherit' })
  } else {
    const map = join(work, 'napi.map')
    writeFileSync(map, `{ global: ${exported.join('; ')}; local: *; };\n`)
    run(...limited(CC, [...CFLAGS, '-O2', '-g1', '-fPIC', '-shared', '-o', addon, ...sources, `-Wl,--version-script=${map}`,
      ...LDFLAGS, ...napiLink]), { stdio: 'inherit' })
  }
  log(`ts_sema.node linked (static: ${Object.values(statics).filter(Boolean).join(' ') || 'none'})`)
  if (!windows) splitDebug(addon)
  for (const [lib, path] of Object.entries(statics)) {
    if (path && link.includes(lib)) linkedStatic[lib.slice(2)] = { path, ...ownerPackage(path) }
  }
}

// The static archive too: dist/libts_sema.a without debug info (symbols kept), the archive as built in
// dist/debug/libts_sema.a, for an embedder that wants line tables in its own binaries. Only now, after every link
// (and dsymutil) above used the archive with its debug info; the tests below link the stripped one, as shipped.
if (!windows) {
  mkdirSync(debugDir, { recursive: true })
  copyFileSync(archive, join(debugDir, 'libts_sema.a'))
  if (darwin) run('strip', ['-S', archive])
  else run(OBJCOPY, ['--strip-debug', archive])
  run(AR, ['s', archive])
  log('libts_sema.a: debug info split off (dist/debug/libts_sema.a keeps it)')
}

const upstream = JSON.parse(readFileSync(join(root, 'upstream.json'), 'utf8'))
const info = {
  variant, target: triple, rustc: rustcInfo.split('\n')[0], rustflags: cargoEnv.RUSTFLAGS, lto,
  bun: upstream.bun.commit, bun_version: upstream.bun.version, typescript: upstream.typescript,
  builtin_libs: !flag('--no-builtin-libs'), symbols: SYMBOLS, link,
  // ts_sema.node: the static libraries linked into it, and each stripped binary's build-id (macOS: UUID)
  static: linkedStatic, debug_ids: debugIds
}
writeFileSync(join(dist, 'build.json'), JSON.stringify(info, null, 2) + '\n')
run(process.execPath, [join(root, 'sbom.js')], { stdio: 'inherit' })

// --test: link test/check.c against the archive the way an embedder would, and check test/fixture (one TS2322). With
// --shared, also a build of it that loads the shared library with dlopen + dlsym, the way an FFI does.
if (flag('--test')) {
  const exe = join(work, windows ? 'check.exe' : 'check')
  run(...limited(CC, [...CFLAGS, ...msvcCompile, ...msvcLink, `-I${dist}`, join(root, 'test/check.c'), archive, ...LDFLAGS, ...link, '-o', exe]),
    { stdio: 'inherit' })
  run(exe, [join(root, 'test/fixture')], { stdio: 'inherit' })
  log('test passed (static)')
  if (existsSync(shared)) {
    const dl = join(work, windows ? 'check-dl.exe' : 'check-dl')
    run(CC, [...CFLAGS, ...msvcCompile, ...msvcLink, '-DTS_SEMA_DLOPEN', `-I${dist}`, join(root, 'test/check.c'),
      ...(darwin || windows ? [] : ['-ldl']), '-o', dl],
      { stdio: 'inherit' })
    run(dl, [join(root, 'test/fixture'), shared], { stdio: 'inherit' })
    log(`test passed (${sharedName} through dlopen)`)
  }
  if (existsSync(addon)) {
    run(process.execPath, [join(root, 'bindings/napi/test.mjs'), addon], { stdio: 'inherit' })
    log('test passed (ts_sema.node)')
  }
}
log(`done: ${archive}${existsSync(shared) ? ` and ${sharedName}` : ''}`)
