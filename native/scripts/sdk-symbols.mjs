import {stripVTControlCharacters} from 'node:util';

// Retain binary entry points that newer headers wrap with static inline functions.
// ABI 15 callers pass an uninitialized 128-byte record to the unsized entry point.
const binaryOnlySymbols = ['mt_render_options_default'];

export function sdkExports(headers) {
  return [...new Set([...publicApiSymbols(headers), ...binaryOnlySymbols])].sort();
}

// Include unavailable-platform stubs in the declared API.
// Do not use mt_* wildcards: private callbacks can use the same prefix.
export function publicApiSymbols(headers) {
  const symbols = new Set();
  for (const header of headers) {
    const source = header.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, '');
    for (const match of source.matchAll(/^[\t ]*(?!typedef\b|static\b)(?:[A-Za-z_]\w*[\t *]+)+(mt_\w+)\s*\([^;{}]*\)\s*;/gm)) {
      symbols.add(match[1]);
    }
  }
  if (!symbols.size) throw Error('No public C API declarations found');
  return [...symbols].sort();
}

export function checkSdkExports(expected, actual) {
  const wanted = new Set(expected), found = new Set(actual);
  const missing = expected.filter(name => !found.has(name));
  const extra = actual.filter(name => !wanted.has(name));
  if (missing.length || extra.length) {
    throw Error(`SDK export mismatch; missing: ${missing.join(', ') || 'none'}; extra: ${extra.join(', ') || 'none'}`);
  }
}

export function nativeLinkArguments(output, platform = process.platform) {
  const match = /native-static-libs: ([^\r\n]+)/.exec(stripVTControlCharacters(output));
  if (!match) throw Error('rustc did not report native-static-libs');
  // rustc emits linker arguments (including repeated framework/library flags).
  // Keep order and quoted Windows SDK paths; never send this text to a shell.
  return [...match[1].matchAll(/"([^"]*)"|'([^']*)'|([^\s]+)/g)]
    .map(part => {
      const value = part[1] ?? part[2] ?? part[3];
      if (platform !== 'win32' || !/^\/defaultlib:/i.test(value)) return value;
      // Rust's MSVC target uses the DLL CRT, matching the SDK's /MD consumers.
      // Convert only its known default-library directives to library inputs:
      // cl does not accept linker switches outside /link, and CMake needs a
      // relocatable library name. Reject other CRT modes and path directives.
      const name = /^\/defaultlib:(msvcrt|oldnames)(?:\.lib)?$/i.exec(value)?.[1];
      if (!name) throw Error(`Unsupported native SDK default library: ${value}`);
      return `${name.toLowerCase()}.lib`;
    });
}

// Dependencies can emit their own (different) native-static-libs note.
export function sdkLinkArguments(output) {
  const notes = [];
  for (const line of output.split('\n')) {
    if (!line.startsWith('{')) continue;
    const item = JSON.parse(line);
    if (item.reason === 'compiler-message' && item.target.name === 'mutracer_native')
      notes.push(item.message.message);
  }
  return nativeLinkArguments(notes.join('\n'));
}
