import {createRequire} from 'node:module';
import {dirname,resolve} from 'node:path';
const require=createRequire(import.meta.url);
const target=process.platform==='darwin'&&['arm64','x64'].includes(process.arch)?`darwin-${process.arch}`:
  process.platform==='linux'&&process.arch==='x64'?'linux-x64-gnu':
  process.platform==='win32'&&process.arch==='x64'?'win32-x64-msvc':null;
if(!target)throw Error(`Unsupported native compiler platform: ${process.platform}/${process.arch}`);
const manifest=require.resolve(`@scriptc/cli-${target}/package.json`);
const suffix=process.platform==='win32'?'.exe':'';
const binary=resolve(dirname(manifest),`dist/bin/scriptc${suffix}`);
process.stdout.write(binary);
