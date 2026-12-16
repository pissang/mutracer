import {WebEngine} from './WebEngine';
export const createEngine=(canvas:HTMLCanvasElement)=>{
 const engine=new WebEngine(canvas);
 const flags=window as Window&{mutracerWorkflow?:boolean;mutracerInitialModel?:unknown};
 if(flags.mutracerWorkflow){
  const sketches=!flags.mutracerInitialModel && !new URLSearchParams(location.search).has('recovered');
  void import('../dev/nativeWorkflow').then(module=>module.run(engine,sketches));
 }
 return engine;
};
