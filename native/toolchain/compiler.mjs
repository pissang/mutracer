import {chmodSync, readFileSync, statSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {createRequire} from 'node:module';
import {dirname,resolve} from 'node:path';
const require=createRequire(import.meta.url);
const target=process.platform==='darwin'&&['arm64','x64'].includes(process.arch)?`darwin-${process.arch}`:
  process.platform==='linux'&&process.arch==='x64'?'linux-x64-gnu':
  process.platform==='win32'&&process.arch==='x64'?'win32-x64-msvc':null;
if(!target)throw Error(`Unsupported native compiler platform: ${process.platform}/${process.arch}`);
const pkg=`@scriptc/cli-${target}`;
// 0.6.0 rejects the Windows runtime's weak scr_domex_new reference during
// COFF localization (SC3004). Keep isolation from OIDN on every platform.
const pins=JSON.parse(readFileSync(new URL('./package.json',import.meta.url),'utf8')).optionalDependencies;
export const scriptcVersion=pins[pkg];
if(!scriptcVersion || Object.values(pins).some(version=>version!==scriptcVersion)) {
  throw Error('Pin the same scriptc version on every native platform.');
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  const manifest=require.resolve(`${pkg}/package.json`);
  const installed=JSON.parse(readFileSync(manifest,'utf8')).version;
  if(installed!==scriptcVersion) {
    throw Error(`Found scriptc ${installed}, expected ${scriptcVersion}. Run npm ci --prefix native/toolchain --include=optional.`);
  }
  const dist=resolve(dirname(manifest),'dist');
  const binary=resolve(dist,process.platform==='win32'?'bin/scriptc.exe':'bin/scriptc');
  // The 0.4.4 platform tarballs store these programs as data. Restore only
  // missing execute bits, in the toolchain install, before handing off the path.
  if(process.platform!=='win32') {
    for(const file of [binary,resolve(dist,'lib/typescript/lib/tsc'),resolve(dist,'lib/tsc-ts/lib/tsc-ts'),
      resolve(dist,'lib/llvm/bin/scriptc-llvm-codegen'),resolve(dist,'lib/scriptc-comptime')]) {
      const {mode}=statSync(file);
      if((mode&0o111)!==0o111)chmodSync(file,mode|0o111);
    }
  }
  process.stdout.write(binary);
}
