// Opt-in real-window evidence driver. Uses the same public viewer actions as UI.
import {Vector3} from 'three';
import {DEFAULT_TEMPORAL_EXPORT} from '../engine/temporalExport';
import {unzipSync} from 'fflate';
import type {WebEngine} from '../engine/WebEngine';
import {NativeRenderHost} from '../engine/NativeRenderHost';
import {setSettings,setUi,useViewer} from '../store';
import type {TreeNode} from '../store';
import {undo,redo} from '../history';
import {NativeSceneEncoder} from '../engine/nativeScene';
import { nativeSceneBrowserPixels } from '../engine/nativeSceneBrowserPixels';
import {SceneChangeDetector} from '../../../src/renderer/sceneChangeDetector';
const pause=(ms:number)=>new Promise<void>(resolve=>setTimeout(resolve,ms));
export async function run(engine:WebEngine,sketches:boolean){
 if(!(engine.engine instanceof NativeRenderHost))throw Error('Native workflow needs the native host');
 const host=engine.engine,results:string[]=[],started=performance.now(),metrics:{materialEditFirstSampleMs?:number}={};
 let benchmark: {target?:number;editOnly?:boolean;captureScene?:boolean;size:[number,number];camera:{matrix:number[];target:[number,number,number];groundOffset:[number,number,number];fov:number}}|undefined;
 const settled=async()=>{await new Promise(requestAnimationFrame);await new Promise(requestAnimationFrame);await host.flush();for(let i=0;i<1200;i++){if(await host.transport.request<boolean>('settled'))return;await pause(50);}throw Error('Scene did not settle');};
 const artifact=async(label:string,kind:'png'|'f32'|'json'|'mp4',data:Uint8Array)=>host.transport.request('artifact',{label,kind,blob:await host.upload(data)});
 const capture=async(label:string)=>{await settled();const image=await engine.readPixels('hdr');if((benchmark||sketches)&&!image.data.some((value,index)=>index%4!==3&&value>0))throw Error('Workflow image is black');await artifact(label,'f32',new Uint8Array(image.data.buffer));await artifact(label,'png',new Uint8Array(await(await engine.captureImage()).arrayBuffer()));await artifact(label,'json',new TextEncoder().encode(JSON.stringify({width:image.width,height:image.height,samples:useViewer.getState().stats.samples,seed:0})));results.push(label);};
 try{
  for(let i=0;i<1200&&!useViewer.getState().model;i++)await pause(50);
  benchmark=(window as Window&{mutracerBenchmark?:typeof benchmark}).mutracerBenchmark;
  if(!useViewer.getState().model)throw Error('Model did not load');
  setSettings({maxSamples:benchmark?.target??16,previewEnabled:false,denoise:false,autoRotate:false});
  if(sketches){
   const {checkSketches}=await import('./nativeSketchWorkflow');
   await checkSketches(engine,capture);
   await host.transport.request('workflowDone',{passed:true,cases:results});
   return;
  }
  if(benchmark){
   setSettings({bounces:6,clamping:0,fStop:0,autoFocus:false,resolutionScale:benchmark.size[0]/host.display.canvas.width,displayUpscale:false});
   Object.assign(engine.final,{directLightCandidates:2,bevel:false,dispersionWavelengths:1});
   const c=benchmark.camera,offset=new Vector3(...c.groundOffset);
   setSettings({fov:c.fov,cameraIndex:-1});
   engine.lookAt(new Vector3(c.matrix[12],c.matrix[13],c.matrix[14]).sub(offset),new Vector3(...c.target).sub(offset));
  }
  (window as Window&{mutracerBenchmarkReady?:boolean}).mutracerBenchmarkReady=true;
  if(new URLSearchParams(location.search).has('recovered')) {
   await settled();const toast=useViewer.getState().toast;
   await host.transport.request('workflowDone',{passed:!!toast?.message.includes('interface restarted'),cases:['recovery'],toast});return;
  }
  const warnings=useViewer.getState().modelLighting?.warnings??[];
  if(warnings.length)throw Error(`Incomplete model import: ${warnings.join(' ')}`);
  if(benchmark?.captureScene){
   await settled();
   if(!host.scene||!host.camera)throw Error('Missing replay scene');
   const encoder=new NativeSceneEncoder(async source=>{const result=await host.transport.request<{blob:string}>('sky',source);return {width:source.width,height:source.height,data:new Float32Array(await host.download(result.blob))};},nativeSceneBrowserPixels);
   const size:[number,number]=[host.display.canvas.width,host.display.canvas.height];
   const descriptor=await encoder.encode(host.scene,host.camera,size);
   const encoded=await encoder.prepare(host.scene,host.camera,size,new SceneChangeDetector().detect(host.scene));
   await artifact('window-scene','f32',new Uint8Array(descriptor.buffer));
   await artifact('window-refs','json',new TextEncoder().encode(JSON.stringify(encoded.refs)));
   await artifact('window-settings','json',new TextEncoder().encode(JSON.stringify({benchmark,render:{bounces:engine.final.bounces,bevel:engine.final.bevel,dispersionWavelengths:engine.final.dispersionWavelengths,directLightCandidates:engine.final.directLightCandidates}})));
  }
  await capture('gltf');
  if((window as Window & {mutracerImportOnly?:boolean}).mutracerImportOnly) {
   await host.transport.request('workflowDone',{passed:true,cases:results,importAndRenderMs:performance.now()-started,model:useViewer.getState().model,stats:useViewer.getState().stats});return;
  }
  const clip = useViewer.getState().animation;
  if (clip && clip.duration > 0) {
    setUi({debug:true});
    for (const label of ['clip', 'turntable', 'temporal'] as const) {
      const kind = label === 'temporal' ? 'clip' : label;
      const temporal = label === 'temporal' ? {...DEFAULT_TEMPORAL_EXPORT,
        historyRadius:{min:1,max:1}, postRadius:1, accumulateGuides:true, reflectionMotion:true} : undefined;
      const animation = await engine.renderAnimation(
        {width:96,height:64,samples:2,transparent:!temporal},
        {kind,temporal,fps:3,duration:kind === 'clip' ? Math.min(1, clip.duration) : 1});
      const files = unzipSync(new Uint8Array(await animation.arrayBuffer()));
      for (const [name, bytes] of Object.entries(files)) await artifact(label + '-' + name.slice(0,-4), 'png', bytes);
      results.push(label);
    }
    if (typeof VideoEncoder !== 'undefined' && await VideoEncoder.isConfigSupported({
      codec:'avc1.42001f', width:96, height:64, bitrate:1000000, framerate:3
    }).then(c => c.supported)) {
      const video = await engine.renderVideo({width:96,height:64,samples:2,transparent:false},
        {kind:'turntable',fps:3,duration:1,temporal:DEFAULT_TEMPORAL_EXPORT}, 'mp4');
      await artifact('turntable','mp4',new Uint8Array(await video.blob.arrayBuffer()));
      const player = document.createElement('video');
      const url = URL.createObjectURL(video.blob);
      try {
        await new Promise<void>((resolve,reject) => {
          player.onloadeddata = () => resolve();
          player.onerror = () => reject(Error(player.error?.message || 'MP4 playback failed'));
          player.muted = true;
          player.preload = 'auto';
          player.src = url;
        });
        if (player.videoWidth !== 96 || Math.abs(player.duration - 1) > 0.01) throw Error('Incorrect video size or duration');
        results.push('mp4');
      } finally { URL.revokeObjectURL(url); }
    }
    await settled();
    await artifact('timing','json',new TextEncoder().encode(JSON.stringify(engine.getFrameTiming() ?? {})));
    setUi({debug:false});
  }
  const first=(nodes:TreeNode[]):string|undefined=>{for(const node of nodes){if(node.materials[0])return node.materials[0].id;const nested=first(node.children);if(nested)return nested;}};
  const id=first(useViewer.getState().tree);if(!id)throw Error('No material in workflow scene');
  const nodes:TreeNode[]=[];const collect=(tree:TreeNode[])=>{for(const node of tree){nodes.push(node);collect(node.children);}};collect(useViewer.getState().tree);
  const mesh=nodes.find(node=>node.materials.some(material=>material.id===id));if(!mesh)throw Error('No editable mesh');
  engine.selectMaterial(id,mesh.id);
  const before=useViewer.getState().material?.values.specularRoughness;if(typeof before!=='number')throw Error('Missing material values');
  const roughness=before<.5?.8:.2;
  const editStarted=performance.now();
  const offEdit=engine.final.on('sample',event=>{if(event.isFirstFrame&&event.samples>0&&metrics.materialEditFirstSampleMs===undefined)metrics.materialEditFirstSampleMs=performance.now()-editStarted;});
  try{engine.setMaterialValues(id,{specularRoughness:roughness},'Workflow roughness');await capture('material-edit');}finally{offEdit();}
  if(metrics.materialEditFirstSampleMs===undefined)throw Error('Material edit produced no first-sample event');
  undo();engine.selectMaterial(id,mesh.id);if(useViewer.getState().material?.values.specularRoughness!==before)throw Error('Material undo failed');
  redo();engine.selectMaterial(id,mesh.id);if(useViewer.getState().material?.values.specularRoughness!==roughness)throw Error('Material redo failed');
  undo();results.push('material-undo-redo');
  if(benchmark?.editOnly){await settled();await host.transport.request('workflowDone',{passed:true,cases:results,metrics});return;}
  engine.setVisible(mesh.id,false);await capture('visibility');engine.setVisible(mesh.id,true);await settled();
  const rect=(host.display.canvas as HTMLCanvasElement).getBoundingClientRect();let picked=false;
  for(const y of [.5,.35,.65]){for(const x of [.5,.35,.65]){
   const hit=await engine.pickMaterialTarget(rect.left+x*rect.width,rect.top+y*rect.height);if(!hit?.objectId)continue;
   engine.selectMaterial(hit.materialId,hit.objectId);
   const depth=await host.readDepthSamples({x,y,size:.004});
   if(!depth?.some(value=>Number.isFinite(value)&&value>0))throw Error('Focus depth query missed selected geometry');
   picked=true;break;
  }if(picked)break;}
  if(!picked)throw Error('GPU picking found no editable mesh');results.push('picking-focus-depth');
  if(!engine.code().includes('model.glb'))throw Error('Missing local model placeholder in code');results.push('code');
  const text=`<?xml version="1.0"?><materialx version="1.39"><noise3d name="noise" type="float"/><open_pbr_surface name="surface" type="surfaceshader"><input name="base_color" type="color3" value="0.15,0.45,0.75"/><input name="specular_roughness" type="float" nodename="noise"/></open_pbr_surface><surfacematerial name="paint_material" type="material"><input name="surfaceshader" type="surfaceshader" nodename="surface"/></surfacematerial></materialx>`;
  const file=new File([text],'workflow.mtlx');if(!await engine.importMaterialX(id,[{path:file.name,file}]))throw Error('MaterialX import failed');await capture('materialx');
  const header=new TextEncoder().encode('#?RADIANCE\nFORMAT=32-bit_rle_rgbe\n\n-Y 2 +X 4\n'),pixels=new Uint8Array(32);for(let i=0;i<32;i+=4)pixels.set([128,80,32,130],i);
  const hdr=new File([header,pixels],'workflow.hdr');await engine.loadFiles([{path:hdr.name,file:hdr}]);setSettings({background:'environment',lighting:'environment'});await capture('hdr');
  setSettings({lighting:'studio'});await capture('studio');
  setSettings({denoise:true,denoiseModel:'standard',denoiseWhileConverging:false});await capture('denoised');
  const output=await engine.renderImage({width:96,height:64,samples:16,transparent:true});await artifact('independent-export','png',new Uint8Array(await output.arrayBuffer()));results.push('independent-export');
  await host.transport.request('workflowDone',{passed:true,cases:results,metrics});
 }catch(error){await host.transport.request('workflowDone',{passed:false,cases:results,metrics,error:String(error),diagnostics:engine.getDiagnostics(),stats:useViewer.getState().stats,toast:useViewer.getState().toast});}
}
