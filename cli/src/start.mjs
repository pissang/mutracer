import {constants} from 'node:fs';
import {createRequire} from 'node:module';
import {copyFile, mkdir, readFile, writeFile} from 'node:fs/promises';
import {join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {NativeError} from './worker.mjs';

const pkg = createRequire(import.meta.url)('../package.json');
const root = new URL('../',import.meta.url);
const skill = 'skills/mutracer-render/';
const references = ['simulation','materials','lighting','motion','blender'];
export const demo = fileURLToPath(new URL('examples/crema.mjs',root));

export const help = `Usage: mutracer-node COMMAND [options]
  doctor [--json]                  Check native GPU, memory, weights, MP4 and disk
  guide [skill|${references.join('|')}]  Read offline
  demo -o demo.png                 Render the Crema espresso machine
  demo --preset draft -o demo.mp4
  init my-scene                    Create a minimal scene and material library
  still model.glb -o image.png
  render model.glb --motion turntable --duration 5 --preset balanced -o video.mp4
  validate|still|preview|render|capture SHOT.mjs [-o FILE] [--set NAME=VALUE]
  still scene.mjs --remote colab --gpu L4 --include exported -o image.png
  still scene.mjs --remote runpod --gpu 4090 --include exported --max-minutes 120 -o image.png
  render scene.mjs --remote runpod --pod ID --include exported --preset draft -o clip.mp4
  render scene.mjs --remote notebook --preset draft -o job.ipynb
Use --size WxH, --spp N, --fps N or --frames N|A-B (zero-based, inclusive).
Use --t SECONDS for a still. Use --preset draft|fast|balanced|high|final with
validate, render or MP4 demo. render and preview accept --png-compression fast|balanced|high|none.
Use --cache-dir DIR [--refresh-cache] with still, render or preview to reuse verified frames.
capture --region x,y,width,height selects a top-left rectangle within --size.
Exit 0 success, 2 input, 3 asset/output/dependency, 4 budget, 5 GPU/worker.`;

export async function guide(topic) {
  const path = topic === undefined ? 'README.md' : topic === 'skill' ? skill + 'SKILL.md'
    : references.includes(topic) ? skill + 'references/' + topic + '.md' : undefined;
  if (!path) throw Error('Use guide with skill or one of ' + references.join(', '));
  process.stdout.write(await readFile(new URL(path,root)));
}

export async function init(folder) {
  if (!folder) throw Error('Use init DIRECTORY');
  const destination = resolve(folder);
  const dependencies = {[pkg.name]:pkg.version, three:pkg.peerDependencies.three};
  const scripts = {still:'mutracer-node still scene.mjs -o still.png',
    draft:'mutracer-node render scene.mjs --preset draft -o draft.mp4'};
  const prefix = skill + 'assets/studio/';
  try {
    await mkdir(destination);
    await mkdir(join(destination,'materials'));
    for (const source of pkg.files) {
      if (!source.startsWith(prefix)) continue;
      const name = source.slice(prefix.length);
      if (name === 'scene.mjs' || name === 'materials.mjs' || name.startsWith('materials/')) {
        await copyFile(new URL(source,root),join(destination,name),constants.COPYFILE_EXCL);
      }
    }
    await writeFile(join(destination,'package.json'),
      JSON.stringify({private:true,type:'module',scripts,dependencies},null,2) + '\n',{flag:'wx'});
  } catch (error) {
    throw new NativeError(`${error.message}. Choose a new directory under a writable parent.`,3);
  }
  const quoted = process.platform === 'win32' ? JSON.stringify(destination) : "'" + destination.replaceAll("'", "'\\''") + "'";
  console.log(`cd ${quoted}\nnpm install\nnpm run still\nnpm run draft`);
}
