import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {mkdtemp, readFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';
import {promisify} from 'node:util';
import {Mesh} from 'three';
import {applySurfaceFrame} from '../skills/mutracer-render/assets/simulation.mjs';

async function bake(t, name, variant) {
  const dir = await mkdtemp(join(tmpdir(), 'mutracer-skill-'));
  t.after(() => rm(dir, {recursive: true, force: true}));
  const script = new URL(`../skills/mutracer-render/assets/bakes/${name}.mjs`, import.meta.url);
  const target = join(dir, 'cache');
  await promisify(execFile)(process.execPath, [fileURLToPath(script), target, variant]);
  return file => readFile(join(target, file));
}

test('the liquid sequence replays with changing surface sizes', async t => {
  const frame = await bake(t, 'liquid', '40');
  const mesh = new Mesh(), counts = new Set();
  for (let i = 1; i <= 48; i++) {
    applySurfaceFrame(mesh, await frame(i + '.bin'));
    assert.ok(mesh.visible);
    counts.add(mesh.geometry.attributes.position.count);
  }
  assert.ok(counts.size > 1);
});

test('a solid obstacle excludes smoke where the clear plume rises', async t => {
  const [clear, block] = await Promise.all(['clear', 'block'].map(async variant => {
    const frame = await bake(t, 'gas', variant);
    const data = await frame('48.raw');
    assert.equal(data.length, 48 ** 3 * 4);
    const density = (x, y, z) => data.readFloatLE(4 * (x + 48 * (y + 48 * z)));
    assert.ok(density(24, 24, 5) > 0);
    let sum = 0;
    for (let z = 18; z < 30; z++) for (let y = 18; y < 30; y++) {
      for (let x = 18; x < 30; x++) sum += density(x, y, z);
    }
    return sum;
  }));
  assert.ok(clear > 0);
  assert.equal(block, 0);
});
