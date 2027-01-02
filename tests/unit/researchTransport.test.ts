import {afterEach, expect, it, vi} from 'vitest';
import rayTrace from '../../src/renderer/wgsl/rayTrace.compute';
import {packCausticLightUniform} from '../../src/renderer/causticUniform';
import {registerResearchTransport, researchTransport} from '../../src/renderer/researchTransport';
import {mneeDiagnostics, registerMnee} from '../../src/research/mnee/index';
import Pass, {makeRayTraceUniform} from '../../src/renderer/WGPURayTracePass';
import {Mesh, OpenPBRMaterial, createPlaneGeometry} from '../../src/main';
import {installFakeGPU} from '../helpers/fakeGPU';

afterEach(() => {
  registerResearchTransport(undefined);
  mneeDiagnostics.mnee = false;
  vi.unstubAllGlobals();
});
it('requires explicit registration and preserves disabled sources when registered', () => {
  registerResearchTransport(undefined);
  const plain = rayTrace({hasDisplacement:false});
  expect(rayTrace({hasDisplacement:false,mnee:true,mneeMethod:'sms'})).toBe(plain);
  const options = {casterSphere:[0,0,0,1],viewProjection:new Float32Array(16),photons:1,batch:0,cameraScale:1,mnee:true};
  expect(new Uint32Array(packCausticLightUniform(options))[22]).toBe(0);
  registerMnee();
  expect(rayTrace({hasDisplacement:false,mnee:false})).toBe(plain);
  expect(rayTrace({hasDisplacement:false,mnee:true})).toContain('fn mneeContribution');
  expect(new Uint32Array(packCausticLightUniform(options))[22]).toBe(1);
});

it('keeps the pipeline identity stable when an installed experiment is disabled', () => {
  installFakeGPU();
  const pass = Object.assign(Object.create(Pass.prototype), {
    _meshes:[new Mesh(createPlaneGeometry(),new OpenPBRMaterial({transmissionWeight:1,specularRoughness:0}))],
    _rtUniform:makeRayTraceUniform()
  });
  const settings = {bounces:8,bevel:false,dispersionWavelengths:1 as const,directLightCandidates:2,caustics:{lightTracing:true}};
  pass.setQuality(settings); const plain = pass._causticKey;
  registerMnee(); mneeDiagnostics.mnee=false;
  pass.setQuality(settings); expect(pass._causticKey).toBe(plain);
  mneeDiagnostics.mnee=true;
  pass.setQuality(settings); expect(pass._causticKey).not.toBe(plain);
  mneeDiagnostics.mnee=false;
  pass.setQuality(settings); expect(pass._causticKey).toBe(plain);
});

it('suppresses MNEE ownership while volumes are present and restores its configured state', () => {
  registerMnee(); mneeDiagnostics.mnee = true;
  const pass = {_meshes: [new Mesh(createPlaneGeometry(), new OpenPBRMaterial({transmissionWeight: 1, specularRoughness: 0}))]};
  const extension = researchTransport()!;
  expect(extension.configure(pass, 'webgpu').enabled).toBe(true);
  expect(extension.configure(pass, 'webgpu', true).enabled).toBe(false);
  expect(extension.configure(pass, 'webgpu').enabled).toBe(true);
  expect(extension.configure(pass, 'webgpu', true).enabled).toBe(false);
});
