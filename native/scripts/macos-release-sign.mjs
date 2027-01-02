// Sign, notarize and staple the macOS release archives on this Mac with a
// Developer ID, then optionally replace them on the native GitHub Release.
// CI builds the archives with ad-hoc signatures and never holds signing keys.
import {createHash} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {copyFileSync,existsSync,mkdirSync,readFileSync,readdirSync,rmSync,writeFileSync} from 'node:fs';
import {basename,dirname,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {checkArchiveEntries} from './sdk-archive.mjs';
import {viewerAppName} from './platform.mjs';

const root=resolve(dirname(fileURLToPath(import.meta.url)),'../..');
const args=process.argv.slice(2);
const upload=args.includes('--upload');
const fromIndex=args.indexOf('--from');
const from=fromIndex>=0?resolve(args[fromIndex+1]??''):undefined;
const tag=args.find((arg,i)=>!arg.startsWith('--')&&(fromIndex<0||i!==fromIndex+1));
if(process.platform!=='darwin')throw Error('Sign macOS release archives on macOS.');
if(!tag&&!from)throw Error('Usage: npm run native:release:sign -- native-vX.Y.Z [--upload] | --from DIRECTORY');
if(upload&&!tag)throw Error('--upload needs the release tag.');
const identity=process.env.MUTRACER_MACOS_SIGN_IDENTITY;
const profile=process.env.MUTRACER_NOTARY_PROFILE??'mutracer-notary';
if(!identity?.startsWith('Developer ID Application:'))
  throw Error('Set MUTRACER_MACOS_SIGN_IDENTITY to the full "Developer ID Application: NAME (TEAMID)" identity.');

function run(command,commandArgs,options={}) {
  const result=spawnSync(command,commandArgs,{encoding:'utf8',stdio:['ignore','pipe','pipe'],...options});
  if(result.error||result.status!==0)
    throw result.error??Error(`${command} ${commandArgs.join(' ')} failed:\n${result.stdout??''}${result.stderr??''}`);
  return result.stdout??'';
}
const sha256=file=>createHash('sha256').update(readFileSync(file)).digest('hex');

// Fail before downloading if the identity or the stored notary credentials are missing.
if(!run('security',['find-identity','-v','-p','codesigning']).includes(`"${identity}"`))
  throw Error(`Signing identity not found in the keychain: ${identity}`);
run('xcrun',['notarytool','history','--keychain-profile',profile]);

const work=resolve(root,'.native-build/macos-release-sign',tag??basename(from));
const input=resolve(work,'input'),staging=resolve(work,'staging'),dist=resolve(work,'dist');
// Keep dist: an archive finished by an earlier run is reused when its source is unchanged,
// because notarization can take hours.
for(const directory of [input,staging])rmSync(directory,{recursive:true,force:true});
for(const directory of [input,staging,dist])mkdirSync(directory,{recursive:true});
const patterns=['MuTracer-Viewer-*-macos-arm64.zip*','MuTracer-SDK-*-macos-arm64.zip*','mutracer-cli-*-darwin-arm64.tar.gz*'];
if(tag)run('gh',['release','download',tag,'--dir',input,...patterns.flatMap(pattern=>['--pattern',pattern])],{cwd:root});
else for(const name of readdirSync(from))if(/^(MuTracer-(SDK|Viewer)-.+-macos-arm64\.zip|mutracer-cli-.+-darwin-arm64\.tar\.gz)(\.sha256)?$/.test(name))
  copyFileSync(resolve(from,name),resolve(input,name));

function archive(pattern) {
  const names=readdirSync(input).filter(name=>pattern.test(name));
  if(names.length!==1)throw Error(`Expected one archive matching ${pattern}, found ${names.join(', ')||'none'}`);
  const file=resolve(input,names[0]);
  if(existsSync(file+'.sha256')&&!readFileSync(file+'.sha256','utf8').startsWith(sha256(file)))throw Error(`Checksum mismatch: ${names[0]}`);
  return file;
}
function sign(target) {
  // The timestamp service fails transiently, for example while the clock resyncs after sleep.
  for(let attempt=1;;attempt++) {
    try { run('codesign',['--force','--options','runtime','--timestamp','--sign',identity,target]); break; }
    catch(error) { if(attempt===3||!/timestamp/i.test(error.message))throw error; console.log(`Retrying the signature of ${basename(target)}: ${error.message.split('\n').at(-2)}`); spawnSync('sleep',['30']); }
  }
  run('codesign',['--verify','--strict','--verbose=2',target]);
  // codesign prints signature details on stderr.
  const info=spawnSync('codesign',['-dvv',target],{encoding:'utf8'}).stderr;
  if(!info.includes(`Authority=${identity}`)||!/flags=.*runtime/.test(info))throw Error(`Unexpected signature on ${target}:\n${info}`);
}
function notarize(zip) {
  const result=JSON.parse(run('xcrun',['notarytool','submit',zip,'--keychain-profile',profile,'--wait','--output-format','json']));
  if(result.status!=='Accepted') {
    const log=spawnSync('xcrun',['notarytool','log',result.id,'--keychain-profile',profile],{encoding:'utf8'}).stdout;
    throw Error(`Notarization ${result.status} for ${basename(zip)}:\n${log}`);
  }
  console.log(`Notarized ${basename(zip)} (${result.id})`);
}
// Run one archive's signing step unless an earlier run already produced it from the same source.
function step(pattern,produce) {
  const source=archive(pattern),output=resolve(dist,basename(source)),marker=output+'.source';
  const digest=sha256(source);
  if(existsSync(output)&&existsSync(marker)&&readFileSync(marker,'utf8')===digest) {
    console.log(`Reusing ${basename(output)} from an earlier run`);
    return output;
  }
  rmSync(marker,{force:true});
  produce(source,output);
  writeFileSync(output+'.sha256',`${sha256(output)}  ${basename(output)}\n`);
  writeFileSync(marker,digest);
  return output;
}

// App: sign the bundle, notarize it, staple the ticket, then archive the stapled bundle.
const appOutput=step(/^MuTracer-Viewer-.+-macos-arm64\.zip$/,(appArchive,appOutput)=>{
const appDirectory=resolve(staging,'app');
run('ditto',['-x','-k',appArchive,appDirectory]);
const app=resolve(appDirectory,viewerAppName('macos-arm64'));
sign(app);
const appSubmission=resolve(staging,'MuTracer-notarize.zip');
run('ditto',['-c','-k','--keepParent',app,appSubmission]);
notarize(appSubmission);
run('xcrun',['stapler','staple',app]);
run('xcrun',['stapler','validate',app]);
const assessment=spawnSync('spctl',['--assess','--type','execute','--verbose=2',app],{encoding:'utf8'}).stderr;
if(!assessment.includes('source=Notarized Developer ID'))throw Error(`Gatekeeper rejected the app:\n${assessment}`);
run('ditto',['-c','-k','--sequesterRsrc','--keepParent',app,appOutput]);
});

// SDK: sign the shared library; the archive is notarized but cannot carry a stapled ticket.
const sdkOutput=step(/^MuTracer-SDK-.+-macos-arm64\.zip$/,(sdkArchive,sdkOutput)=>{
const sdkDirectory=resolve(staging,'sdk');
run('ditto',['-x','-k',sdkArchive,sdkDirectory]);
const [sdkName]=readdirSync(sdkDirectory).filter(name=>!name.startsWith('.'));
sign(resolve(sdkDirectory,sdkName,'lib/libmutracer.dylib'));
run('ditto',['-c','-k','--norsrc','--noextattr','--noqtn','--keepParent',resolve(sdkDirectory,sdkName),sdkOutput]);
checkArchiveEntries(run('tar',['-tf',sdkOutput]));
notarize(sdkOutput);
});

// CLI: sign the executable and repack the tarball without macOS metadata; notarize a zip of the executable.
const cliOutput=step(/^mutracer-cli-.+-darwin-arm64\.tar\.gz$/,(cliArchive,cliOutput)=>{
const cliDirectory=resolve(staging,'cli');
mkdirSync(cliDirectory);
run('tar',['-xzf',cliArchive,'-C',cliDirectory]);
const [cliName]=readdirSync(cliDirectory).filter(name=>!name.startsWith('.'));
const cli=resolve(cliDirectory,cliName,'mutracer');
sign(cli);
const cliSubmission=resolve(staging,'mutracer-notarize.zip');
run('ditto',['-c','-k','--keepParent',cli,cliSubmission]);
notarize(cliSubmission);
run('tar',['--no-mac-metadata','--no-xattrs','-czf',cliOutput,'-C',cliDirectory,cliName],{env:{...process.env,COPYFILE_DISABLE:'1'}});
checkArchiveEntries(run('tar',['-tf',cliOutput]));
});

const outputs=[appOutput,sdkOutput,cliOutput];
const files=outputs.flatMap(file=>[file,file+'.sha256']);
if(upload) {
  run('gh',['release','upload',tag,...files,'--clobber'],{cwd:root});
  console.log(`Replaced ${outputs.length} archives and checksums on ${tag}.`);
} else console.log(`Signed archives:\n${files.join('\n')}${tag?`\nRun again with --upload to replace them on ${tag}.`:''}`);
