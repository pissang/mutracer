import {createHash} from 'node:crypto';
import {createReadStream} from 'node:fs';
import {copyFile,lstat,mkdir,open,readFile,readdir,stat,writeFile} from 'node:fs/promises';
import {dirname,extname,join} from 'node:path';

const root = new URL('../',import.meta.url);

// Group corresponding bytes of adjacent floats or RGBA pixels before gzip.
// No quantization: the runner interleaves the same bytes before Node reads them.
const blockSize = 1024 * 1024;
const widths = new Map([['.f32rgba',16],['.bin',4]]);
async function stageBinary(source,target,width,size) {
  const input = await open(source,'r');
  try {
    const output = await open(target,'w');
    try {
      const block = Buffer.allocUnsafe(Math.min(size,blockSize));
      const planes = Buffer.allocUnsafe(block.length);
      for (let offset = 0; offset < size; offset += blockSize) {
        const length = Math.min(blockSize,size-offset);
        let filled = 0;
        while (filled < length) {
          const {bytesRead} = await input.read(block,filled,length-filled);
          if (!bytesRead) throw Error('Asset changed during packaging: '+source);
          filled += bytesRead;
        }
        let index = 0;
        for (let lane = 0; lane < width; lane++) {
          for (let i = lane; i < length; i += width) planes[index++] = block[i];
        }
        await output.writeFile(planes.subarray(0,length));
      }
    } finally { await output.close(); }
  } finally { await input.close(); }
}

async function stage(source,folder,path,planes,cache) {
  const target = join(folder,'scene',path);
  const info = await lstat(source);
  if (info.isFile()) {
    await mkdir(dirname(target),{recursive:true});
    if (cache) {
      const hash = createHash('sha256');
      for await (const chunk of createReadStream(source)) hash.update(chunk);
      const digest = hash.digest('hex');
      cache.files[path] = digest;
      if (cache.known.has(digest)) return;
    }
    const width = widths.get(extname(path));
    if (width && info.size && info.size % width === 0) {
      await stageBinary(source,target,width,info.size);
      planes[path] = width;
    } else await copyFile(source,target);
  } else if (info.isDirectory()) {
    await mkdir(target,{recursive:true});
    for (const name of await readdir(source)) {
      if (!name.startsWith('.') && name !== 'node_modules') await stage(join(source,name),folder,path+'/'+name,planes,cache);
    }
  } else throw Error('Cannot upload links or special files: '+source);
}

export async function archiveJob(dir,file,job,paths,run,cached) {
  const folder = join(dir,'project');
  await mkdir(join(folder,'dist'),{recursive:true});
  const manifest = JSON.parse(await readFile(new URL('package.json',root),'utf8'));
  // Source checkouts have no platform pins. Keep the development worker explicit.
  job.version = manifest.optionalDependencies?.['@meimu/mutracer-node-linux-x64'] ?? '0.1.0-alpha.1';
  await copyFile(new URL('dist/main.mjs',root),join(folder,'dist/main.mjs'));
  await writeFile(join(folder,'package.json'),JSON.stringify({name:manifest.name,version:manifest.version,type:'module',private:true}));
  const planes = Object.create(null);
  const cache = cached && {known:cached,files:Object.create(null)};
  const base = dirname(file);
  for (const path of paths) {
    let parent = dirname(path);
    while (parent !== '.') {
      if ((await lstat(join(base,parent))).isSymbolicLink()) throw Error('Cannot upload through a link: '+parent);
      parent = dirname(parent);
    }
    await stage(join(base,path),folder,path,planes,cache);
  }
  await writeFile(join(folder,'job.json'),JSON.stringify({...job,blockSize,planes,assets:cache?.files}));
  const archive = join(dir,'mutracer-job.tgz');
  await run('tar',['-czf',archive,'-C',folder,'.'],{env:{...process.env,COPYFILE_DISABLE:'1'}});
  console.error('Compressed job: '+(await stat(archive)).size+' bytes');
  return archive;
}
