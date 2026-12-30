// Structural guards for the code structure rules in AGENTS.md. They read file
// structure (call sites, sizes, counts), not behavior, and every list below may
// only shrink.
import {execFileSync} from 'node:child_process';
import {readdirSync, readFileSync} from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {describe, expect, it} from 'vitest';

const root = fileURLToPath(new URL('../../', import.meta.url));

function list(dir: string, extension: string, skip: (file: string) => boolean = () => false): string[] {
  return (readdirSync(path.join(root, dir), {recursive: true}) as string[])
    .map(file => path.join(dir, file).split(path.sep).join('/'))
    .filter(file => file.endsWith(extension) && !file.includes('/target/') && !file.includes('/node_modules/') && !skip(file))
    .sort();
}

const read = (file: string) => readFileSync(path.join(root, file), 'utf8');
const isGenerated = (file: string) => file.endsWith('.d.ts') || file.includes('.generated.');
const isRustTest = (file: string) => /(^|\/|_)tests?(_support)?\.rs$/.test(file) || file.includes('/tests/');

// Library TypeScript: the web runtime and the shared native AOT core.
const typescript = [...list('src', '.ts', isGenerated), ...list('native/src', '.ts', isGenerated)];
const rust = list('native', '.rs', isRustTest);
const tests = list('tests', '.ts');

// Modules whose job is parsing or formatting external text data. Text rewriting
// is allowed in these files only; never add a renderer or shader module here.
const TEXT_DATA_MODULES = new Set([
  'src/materialx/xml.ts', // XML entity decoding
  'src/materialx/parse.ts', // MaterialX names and UI labels
  'src/scene/IESProfile.ts', // IES file lines
  'native/cli/src/materialx.rs', // MaterialX UI labels
  'native/cli/src/error.rs', // JSON Pointer escaping
  'native/webview-viewer/build.rs' // asset paths
]);

// Existing violations, matched by trimmed line content so they survive moves.
// Each entry stands for one occurrence. Remove an entry when its line is gone;
// never add one.
const TEXT_REWRITE_EXCEPTIONS = [
  // (a) Patches generated shader code. Replace with typed generator options.
  "${diagnostics ? startPostWGSL.replace('  let pos=', '  output[index+p.size.x*p.size.y]=vec4f(0);\\n  let pos=') : startPostWGSL}",
  "return `enable ${enable};\\n` + (source.slice(0, start) + sampling + source.slice(end)).replace(declarations, metadata)",
  ".replace(/mapInfo\\[([^\\]\\n]+) \\+ NUM_MAPS \\* 2\\]\\.x > 0\\.5/g, 'materialTextureInfo[$1].resources.z != 0u')",
  ".replace(/@group\\((\\d)\\) @binding\\((\\d+)\\)/g, (declaration, group: string, binding: string) => {",
  "return source.replace(new RegExp(`\\\\b(?:${WGPU_RUNTIME_VERTEX_CONSTANTS.join('|')})\\\\b`, 'g'), name => expressions[name]);",
  "const pattern = new RegExp(declaration.replace(/[.*+?^${}()|[\\]\\\\]/g, '\\\\$&').replace(/\\s+/g, '\\\\s*'));",
  "return aovCompactStorage + code.replace(pattern, `@group(0) @binding(0) var<storage,read> accumulation: array<u32>;",
  "}`).split(`let pixel=accumulation[source];`).join(`let pixel=loadAov(source);`).replace(`let pixel = accumulation[index];`, `let pixel = loadAov(index);`);",
  "${background.replace(",
  "return easuShader.replace(`@vertex fn vertex`, /* wgsl */ `",
  "@vertex fn vertex`).replace(`return clamp(result/total,lower,upper);`, /* wgsl */ `",
  ".replace('var sum=vec3f(0.0);', `let subsetSeed=sampleSeed(pixelSampleIndex,rtUniform.sequenceSeed^0x91e10da5u);",
  ".replace('let record=photonLoad(index);', `if(primary&&(sampleSeed(index,subsetSeed^0x02e5be93u)&3u)!=subsetGroup) { continue; }",
  ".replace('var flux=photonDecodeFlux(record.w)/emitted;', `var flux=photonDecodeFlux(record.w)/emitted;",
  "return 'var<private> photonQueryStats:vec3f;\\n' + source.replace('return sum/(PI*radius*radius);', `if(${selected}){photonQueryStats=${payload};}return sum/(PI*radius*radius);`);",
  ".replace('var sum=vec3f(0.0);', 'var sum=vec3f(0.0);var reads=0u;var passed=0u;')",
  ".replace('let index=photonIndexWord(indexStart+i);', 'reads++;let index=photonIndexWord(indexStart+i);')",
  ".replace(debugGroup === 73 ? 'var flux=photonDecodeFlux' : 'let directions=photonIndexWord',",
  ".replace('return sum/(PI*radius*radius);', `if(${selected}){photonQueryStats${debugGroup === 72 ? '+' : ''}=vec3f(f32(reads),f32(passed),1.0);}return sum/(PI*radius*radius);`);",
  "specializedSource = specializedSource.replace(",
  "specializedSource = specializedSource.replace(",
  "new RegExp(`\\\\b(?:${Object.keys(WGPU_SCENE_FEATURE_BITS).join('|')})\\\\b`, 'g'),",
  "return source.replace('let record=bvhBuffer[u32(si.triangleIndex)];\\n    let indices=bitcast<vec3u>(record.xyz);',",
  "BLIT.replace(\"rgba8unorm\", \"rgba16float\").into(),",
  "Ok(patched.replace(anchor, &lookup))",
  // (b) Formats data inside a renderer or host module. Move into a data module or a table.
  "[name.replace(/([a-z0-9])([A-Z])/g, '$1_$2').replace(/([A-Z])([A-Z][a-z])/g, '$1_$2').toUpperCase(), view.byteOffset]));",
  "let message = message.map(|m| CString::new(m.replace('\\0', \" \")).unwrap());",
  // (c) Unclear: names mapped to swizzles in a generator; a vendored C++ header patched at build time.
  "const ref = (i: number, output: string) => output === 'out' ? refs[i] : `(${refs[i]}).${(output === 'outcolor' ? 'rgb' : output.slice(3)).replace('r', 'x').replace('g', 'y').replace('b', 'z').replace('a', 'w')}`;",
  "source = source.replace(original, \"struct PoolAtExit { ~PoolAtExit() { if (!::mt_native_process_terminating()) tinybvh_shutdown_builtin_pool(); } };\");",
];

const TS_TEXT_REWRITE = /\.(replace|replaceAll|exec)\(|new RegExp\(|\.split\([^)]*\)\.join\(/;

/** Lines that call `str::replace`/`replacen` (two or more arguments) or build a `Regex`.
 * `Option::replace`, `Cell::replace` and `mem::replace`-style calls take one argument. */
function rustTextRewrites(text: string): number[] {
  const lines: number[] = [];
  const lineOf = (index: number) => text.slice(0, index).split('\n').length;
  for (const match of text.matchAll(/Regex::new\(/g)) lines.push(lineOf(match.index));
  for (const match of text.matchAll(/\.replacen?\(/g)) {
    let depth = 1, commas = 0, i = match.index + match[0].length;
    while (i < text.length && depth > 0) {
      const char = text[i];
      const raw = /^r(#*)"/.exec(text.slice(i, i + 8));
      if (raw) {
        const end = text.indexOf(`"${raw[1]}`, i + raw[0].length);
        i = end + 1 + raw[1].length;
        continue;
      }
      if (char === '"') {
        i++;
        while (i < text.length && text[i] !== '"') i += text[i] === '\\' ? 2 : 1;
      } else if (char === '\'' && /^'(\\.[^']*|[^\\'])'/.test(text.slice(i, i + 12))) {
        i = text.indexOf('\'', i + 2);
      } else if ('([{'.includes(char)) depth++;
      else if (')]}'.includes(char)) depth--;
      else if (char === ',' && depth === 1) commas++;
      i++;
    }
    if (commas >= 1) lines.push(lineOf(match.index));
  }
  return lines;
}

describe('code structure rules (AGENTS.md)', () => {
  it('does not rewrite text with replace or regular expressions outside data modules', () => {
    const found = new Map<string, string[]>();
    const add = (file: string, line: number, content: string) => {
      const key = content.trim();
      found.set(key, [...found.get(key) ?? [], `${file}:${line}`]);
    };
    for (const file of typescript) {
      if (TEXT_DATA_MODULES.has(file)) continue;
      read(file).split('\n').forEach((line, index) => {
        if (TS_TEXT_REWRITE.test(line)) add(file, index + 1, line);
      });
    }
    for (const file of rust) {
      if (TEXT_DATA_MODULES.has(file)) continue;
      const text = read(file), lines = text.split('\n');
      for (const line of rustTextRewrites(text)) add(file, line, lines[line - 1]);
    }
    const allowed = new Map<string, number>();
    for (const entry of TEXT_REWRITE_EXCEPTIONS) allowed.set(entry, (allowed.get(entry) ?? 0) + 1);
    const added: string[] = [], stale: string[] = [];
    for (const [key, sites] of found) {
      if (sites.length > (allowed.get(key) ?? 0)) added.push(`${sites.join(', ')}: ${key}`);
    }
    for (const [key, count] of allowed) {
      if ((found.get(key)?.length ?? 0) < count) stale.push(key);
    }
    expect(added, 'Generate shader variants from typed generator options instead of patching text (AGENTS.md, Code structure rules).').toEqual([]);
    expect(stale, 'Remove the stale text-rewrite exceptions.').toEqual([]);
    for (const file of TEXT_DATA_MODULES) expect([...typescript, ...rust], `Remove the missing data module ${file}`).toContain(file);
  });

  const MAX_FILE_LINES = 800;
  // Files above the limit may shrink but not grow. Lower a cap when a file
  // shrinks and delete it once the file is at or under the limit; never raise one.
  const FILE_LINE_CAPS: Record<string, number> = {
    'native/host/src/api/render.rs': 4591,
    'native/host/src/context.rs': 3220,
    'src/renderer/WGPURayTracePass.ts': 3112,
    'native/host/src/scene.rs': 3282,
    'native/host/src/api/abi.rs': 2922,
    'native/host/src/lib.rs': 2067,
    'src/renderer/WGPURenderingPipeline.ts': 1962,
    'native/src/scene-core.ts': 2029,
    'native/host/src/scene_api/mod.rs': 1778,
    'src/renderer/wgsl/chunks/openPbrBsdf.wgsl.ts': 1756,
    'src/renderer/wgsl/chunks/intersect.wgsl.ts': 1660,
    'native/host/src/hardware.rs': 1634,
    'native/host/src/scene_api/abi.rs': 1536,
    'native/cli/src/materialx.rs': 1506,
    'native/host/src/scene_api/gltf/model.rs': 1449,
    'src/util/fromTHREE.ts': 1259,
    'src/renderer/wgsl/rayTrace.compute.ts': 1255,
    'native/cli/src/stdio.rs': 1098,
    'native/cli/src/run.rs': 868,
    'native/host/src/display.rs': 1090,
    'native/cli/src/shot.rs': 942,
    'src/Render.ts': 1042,
    'native/host/src/api/d3d12_export.rs': 1091,
    'src/renderer/temporalWindowShader.ts': 841,
    'native/host/src/api/abi_vulkan.rs': 971,
    'native/host/src/api/render_loop.rs': 890,
    'src/renderer/openPbrEnergyLut.ts': 937,
    'native/host/src/scene_api/encoder.rs': 929,
    'native/host/src/commit_plan.rs': 809,
    'src/renderer/bvhAccel.ts': 892,
    'native/host/src/scene_api/gltf/decode.rs': 868,
    'src/renderer/materialGraph/state.ts': 849,
    'native/host/src/api/engine.rs': 809
  };

  it('keeps library files within their line limits', () => {
    const over: string[] = [], loose: string[] = [];
    const counted = new Map<string, number>();
    for (const file of [...typescript, ...rust]) {
      const text = read(file);
      counted.set(file, text.split('\n').length - (text.endsWith('\n') ? 1 : 0));
    }
    for (const [file, lines] of counted) {
      const cap = FILE_LINE_CAPS[file] ?? MAX_FILE_LINES;
      if (lines > cap) over.push(`${file}: ${lines} lines (limit ${cap})`);
      else if (file in FILE_LINE_CAPS && lines < cap) loose.push(`${file}: lower the cap to ${Math.max(lines, MAX_FILE_LINES)}`);
    }
    expect(over, 'Split the file by concern (AGENTS.md, Code structure rules).').toEqual([]);
    expect(loose, 'Lower the line caps of files that shrank.').toEqual([]);
    for (const file of Object.keys(FILE_LINE_CAPS)) expect(counted.has(file), `Remove the cap of the missing file ${file}`).toBe(true);
  });

  // Assignments to underscore-prefixed fields from tests. Lower when tests move
  // to public APIs or seams; never raise.
  const MAX_PRIVATE_FIELD_ASSIGNMENTS = 97;

  it('does not add private-field assignments in tests', () => {
    let count = 0;
    for (const file of tests) count += read(file).match(/\b[a-zA-Z]+\._[a-zA-Z]\w*\s*=[^=]/g)?.length ?? 0;
    expect(count, 'Test through public APIs or an injected seam (AGENTS.md, Code structure rules).').toBeLessThanOrEqual(MAX_PRIVATE_FIELD_ASSIGNMENTS);
    expect(count, `Lower MAX_PRIVATE_FIELD_ASSIGNMENTS to ${count}.`).toBe(MAX_PRIVATE_FIELD_ASSIGNMENTS);
  });

  it('keeps native scene encoding and word-span transport in the shared modules', () => {
    const sources = [...list('native/src', '.ts'), ...list('viewer/src', '.ts'), ...list('cli/src', '.mjs')];
    expect(sources.filter(file => /\bclass NativeSceneEncoder\b/.test(read(file)))).toEqual(['native/src/scene-descriptor.ts']);
    expect(sources.filter(file => /\bfunction descriptorUpdate\b/.test(read(file)))).toEqual(['native/src/descriptor-transport.ts']);
    for (const file of ['cli/src/shot.mjs', 'viewer/src/engine/NativeRenderHost.ts']) {
      expect(read(file)).toMatch(/encoder\.prepare\(/);
      expect(read(file)).not.toMatch(/encoder\.encode\(/);
    }
  });

  it('ships only the license files linked from the Web SDK notices', () => {
    // npm can implicitly include files such as a nested README even with an explicit files list.
    const output = execFileSync('npm', ['pack', '--dry-run', '--ignore-scripts', '--json'], {
      cwd: root, encoding: 'utf8', shell: process.platform === 'win32', stdio: ['ignore', 'pipe', 'pipe']
    });
    const [{files}] = JSON.parse(output) as {files: {path: string}[]}[];
    const paths = files.map(file => file.path);
    const links = read('THIRD_PARTY_NOTICES.md').matchAll(/\]\((?:\.\/)?(LICENSES\/[^)]+)\)/g);
    const licenses = new Set(Array.from(links, match => match[1]));
    expect(paths.filter(file => file.startsWith('LICENSES/')).sort()).toEqual([...licenses].sort());
    for (const file of licenses) expect(read(file).trim()).not.toBe('');
    // The SDK already ships these texts alongside the weights and WASM.
    expect(paths).toEqual(expect.arrayContaining(['LICENSE', 'oidn/weights/LICENSE.txt', 'THIRD_PARTY_NOTICES.md']));
    if (paths.includes('lib/tinybvh/tinybvh.wasm')) expect(paths).toContain('lib/tinybvh/LICENSE');
    expect(read('oidn/weights/LICENSE.txt')).toBe(read('LICENSES/Apache-2.0.txt'));
    expect(read('src/tinybvh/LICENSE')).toBe(read('LICENSES/TinyBVH-MIT.txt'));
  }, 20_000);

  it('keeps GPL code and the legacy sketch service out of MuTracer', () => {
    const sources = ['.ts', '.tsx', '.js', '.mjs', '.rs', '.json', '.html', '.toml', '.c', '.h', '.py']
      .flatMap(extension => ['src', 'viewer', 'native', 'examples'].flatMap(dir => list(dir, extension)));
    const references = sources.filter(file => /SPDX-License-Identifier:.*GPL|sketch-runtime/i.test(read(file)));
    expect(references, 'Use only permissively licensed modeling code (AGENTS.md, Rules).').toEqual([]);
    const manifest = JSON.parse(read('package.json')) as Record<string, Record<string, string> | undefined>;
    const copyleft = Object.keys({...manifest.dependencies, ...manifest.peerDependencies})
      .map(name => `${name}: ${(JSON.parse(read(`node_modules/${name}/package.json`)) as {license?: string}).license}`)
      .filter(entry => /GPL/i.test(entry));
    expect(copyleft, 'Package dependencies must use permissive licenses.').toEqual([]);
  });
});
