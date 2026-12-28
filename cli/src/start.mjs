import {constants} from 'node:fs';
import {createRequire} from 'node:module';
import {copyFile, mkdir, readFile, writeFile} from 'node:fs/promises';
import {dirname, join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {NativeError} from './worker.mjs';

const pkg = createRequire(import.meta.url)('../package.json');
const root = new URL('../',import.meta.url);
const skill = 'skills/mutracer-render/';
const references = ['simulation','materials','lighting','motion'];
const defaultTemplate = 'studio';
const templates = createRequire(import.meta.url)('../templates.json');
export const demo = fileURLToPath(new URL('examples/' + templates.product.scene,root));

export const help = `Usage: mutracer-node COMMAND [options]
  doctor [--json]                  Check native GPU, memory, weights, MP4 and disk
  guide [skill|${references.join('|')}]  Read offline
  demo -o demo.png
  demo --preset draft -o demo.mp4
  init my-scene [--template ${Object.keys(templates).join('|')}] (default ${defaultTemplate})
  still model.glb -o image.png
  render model.glb --motion turntable --duration 5 --preset balanced -o video.mp4
  validate|still|preview|render|capture SHOT.mjs [-o FILE] [--set NAME=VALUE]
Use --size WxH, --spp N, --fps N or --frames N|A-B (zero-based, inclusive).
Use --t SECONDS for a still. Use --preset draft|fast|balanced|high|final with
validate, render or MP4 demo. render and preview accept --png-compression fast|balanced|high|none.
capture --region x,y,width,height selects a top-left rectangle within --size.
Exit 0 success, 2 input, 3 asset/output/dependency, 4 budget, 5 GPU/worker.`;

export async function guide(topic) {
  const path = topic === undefined ? 'README.md' : topic === 'skill' ? skill + 'SKILL.md'
    : references.includes(topic) ? skill + 'references/' + topic + '.md' : undefined;
  if (!path) throw Error('Use guide with skill or one of ' + references.join(', '));
  process.stdout.write(await readFile(new URL(path,root)));
}

export async function init(folder,template = defaultTemplate) {
  if (!folder || !Object.hasOwn(templates,template)) throw Error('Use init DIRECTORY --template ' + Object.keys(templates).join('|'));
  const destination = resolve(folder);
  const {shot,assets = [],model:sculta,simulation:mode,scene,dependencies:extra} = templates[template];
  const dependencies = {[pkg.name]:pkg.version, three:pkg.peerDependencies.three,...extra};
  const scripts = {still:'mutracer-node still scene.mjs -o still.png',
    draft:'mutracer-node render scene.mjs --preset draft -o draft.mp4'};
  const files = new Map();
  if (shot) {
    const prefix = skill + 'assets/studio/';
    files.set('scene.mjs',prefix + shot);
    for (const name of ['materials.mjs', ...assets]) files.set(name,prefix + name);
    for (const path of pkg.files) {
      if (path.startsWith(prefix + 'materials/')) files.set(path.slice(prefix.length),path);
    }
    if (sculta) {
      files.set(sculta,skill + 'assets/' + sculta);
      scripts.model = `sculta eval --strict --scene --out model.glb ${sculta}`;
      scripts.still = 'npm run model && ' + scripts.still;
      scripts.draft = 'npm run model && ' + scripts.draft;
    }
  } else if (mode) {
    const render = 'node render.mjs --simulation ' + mode;
    scripts.still = render + ' still.png 32';
    scripts.draft = render + ' draft.mp4 draft';
    const helpers = ['render.mjs','physics.mjs','simulation.mjs'];
    if (mode === 'rigid') helpers.push('drop.mjs','sculta.mjs');
    for (const name of helpers) {
      files.set(name,skill + 'assets/' + name);
    }
  } else {
    files.set('scene.mjs','examples/' + scene);
    files.set('demo-stage.js','examples/demo-stage.js');
  }
  try {
    await mkdir(destination);
    for (const [name,source] of files) {
      const target = join(destination,name);
      if (dirname(target) !== destination) await mkdir(dirname(target),{recursive:true});
      await copyFile(new URL(source,root),target,constants.COPYFILE_EXCL);
    }
    await writeFile(join(destination,'package.json'),
      JSON.stringify({private:true,type:'module',scripts,dependencies},null,2) + '\n',{flag:'wx'});
  } catch (error) {
    throw new NativeError(`${error.message}. Choose a new directory under a writable parent.`,3);
  }
  if (sculta) console.log('Install the Sculta CLI on PATH before rendering.');
  const quoted = process.platform === 'win32' ? JSON.stringify(destination) : "'" + destination.replaceAll("'", "'\\''") + "'";
  console.log(`cd ${quoted}\nnpm install\nnpm run still\nnpm run draft`);
}
