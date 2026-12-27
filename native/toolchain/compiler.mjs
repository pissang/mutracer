import {readFileSync} from 'node:fs';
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
export const scriptcVersion=JSON.parse(readFileSync(new URL('./package.json',import.meta.url),'utf8')).optionalDependencies[pkg];
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  const manifest=require.resolve(`${pkg}/package.json`);
  const suffix=process.platform==='win32'?'.exe':'';
  process.stdout.write(resolve(dirname(manifest),`dist/bin/scriptc${suffix}`));
}
