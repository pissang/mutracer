import {expect, it} from 'vitest';
import {mkdtempSync, rmSync, statSync, utimesSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {restoreCargoInputs} from '../../native/scripts/cargo-inputs.mjs';

it('restores checkout times only for the same SDK, archive and build environment', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cargo-inputs-'));
  try {
    const source = join(dir, 'lib.rs'), archive = join(dir, 'core.a');
    const files = [source, archive];
    const restore = (image = 'v1') => restoreCargoInputs(join(dir, 'target/inputs.json'), files, {image});
    files.forEach(file => { writeFileSync(file, 'initial'); utimesSync(file, 100, 100); });
    expect(restore()).toBe(false);
    files.forEach(file => utimesSync(file, 200, 200));
    expect(restore()).toBe(true);
    expect(files.map(file => statSync(file).mtimeMs)).toEqual([100000, 100000]);
    utimesSync(source, 300, 300);
    writeFileSync(archive, 'changed');
    expect(restore()).toBe(false);
    expect(statSync(source).mtimeMs).toBe(300000);
    expect(restore('v2')).toBe(false);
    writeFileSync(source, 'changed');
    expect(restore('v2')).toBe(false);
    files.pop();
    expect(restore('v2')).toBe(false);
  } finally {
    rmSync(dir, {recursive:true, force:true});
  }
});
