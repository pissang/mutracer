import Engine from '../../src/Engine';
import * as THREE from 'three';
import { expect, it, vi } from 'vitest';
import { THREESync, fromTHREEScene } from '../../src/util/fromTHREE';

function skin(geometry = new THREE.BoxGeometry(1,2,1)) {
  const count = geometry.attributes.position.count;
  geometry.setAttribute('skinIndex',new THREE.Uint16BufferAttribute(new Uint16Array(count*4),4));
  const weights = new Float32Array(count*4); for (let i=0;i<count;i++) weights[i*4]=1;
  geometry.setAttribute('skinWeight',new THREE.Float32BufferAttribute(weights,4));
  const bone = new THREE.Bone(); const mesh = new THREE.SkinnedMesh<THREE.BufferGeometry, THREE.Material | THREE.Material[]>(geometry,new THREE.MeshStandardMaterial());
  mesh.add(bone); mesh.bind(new THREE.Skeleton([bone])); return {mesh,bone,geometry};
}
function compare(mesh: THREE.Mesh, sync: THREESync & {scene: NonNullable<THREESync['scene']>}) {
  const p = new THREE.Vector3();
  for (const converted of sync.scene.meshes) for (let i=0;i<mesh.geometry.attributes.position.count;i++) {
    mesh.getVertexPosition(i,p);
    for (let c=0;c<3;c++) expect(Math.abs(converted.geometry.position.array[i*3+c]-p.getComponent(c))).toBeLessThan(2e-6);
  }
}
it.each([false,true])('matches Three vertex positions for morph+skinning (relative=%s) and retains storage', relative => {
  const {mesh,bone,geometry}=skin();
  const target=geometry.attributes.position.clone();
  for(let i=0;i<target.count;i++) target.setXYZ(i,relative?.3:target.getX(i)+.3,relative?.1:target.getY(i)+.1,relative?-.2:target.getZ(i)-.2);
  geometry.morphAttributes.position=[target];geometry.morphTargetsRelative=relative;mesh.updateMorphTargets();mesh.morphTargetInfluences![0]=.7;
  const source=new THREE.Scene();source.add(mesh);const sync=initializedSync(source);
  const g=sync.scene.meshes[0].geometry,array=g.position.array;
  bone.rotation.z=.8;bone.position.set(.2,.1,.3);sync.update();compare(mesh,sync);
  expect(sync.scene.meshes[0].geometry).toBe(g);expect(g.position.array).toBe(array);expect(g.dynamic).toBe(true);
  const version=g.version, mark=vi.spyOn(g,'markVerticesUpdated');sync.update();expect(mark).not.toHaveBeenCalled();expect(g.version).toBe(version);
  (geometry.attributes.position as THREE.BufferAttribute).setX(0,.8);(geometry.attributes.position as THREE.BufferAttribute).needsUpdate=true;
  sync.update();expect(sync.scene.meshes[0].geometry).toBe(g);compare(mesh,sync);
  target.setY(0,.4);target.needsUpdate=true;sync.update();compare(mesh,sync);
});
it('rotates normals and tangents by the skin matrix and normalizes them', () => {
  const {mesh,bone,geometry}=skin();
  const n=new Float32Array(geometry.attributes.position.count*3),t=new Float32Array(geometry.attributes.position.count*4);
  for(let i=0;i<geometry.attributes.position.count;i++){n.set([2,0,0],i*3);t.set([0,3,0,1],i*4)}
  geometry.setAttribute('normal',new THREE.Float32BufferAttribute(n,3));geometry.setAttribute('tangent',new THREE.Float32BufferAttribute(t,4));
  const source=new THREE.Scene();source.add(mesh);const sync=initializedSync(source);bone.rotation.z=Math.PI/2;sync.update();
  const g=sync.scene.meshes[0].geometry;expect(g.normal.array[0]).toBeCloseTo(0);expect(g.normal.array[1]).toBeCloseTo(1);
  expect(g.tangent!.array[0]).toBeCloseTo(-1);expect(g.tangent!.array[1]).toBeCloseTo(0);
});
it('owns deformation geometry per mesh and calculates once for every material group', () => {
  const a=skin(),b=skin(a.geometry);a.mesh.material=[new THREE.MeshStandardMaterial(),new THREE.MeshStandardMaterial()];
  a.geometry.clearGroups();a.geometry.addGroup(0,18,0);a.geometry.addGroup(18,18,1);
  const source=new THREE.Scene();source.add(a.mesh,b.mesh);const sync=initializedSync(source);
  const [first,second,third]=sync.scene.meshes;
  expect(first.geometry).not.toBe(second.geometry);expect(first.geometry).not.toBe(third.geometry);
  a.bone.rotation.x=.4;b.bone.rotation.x=-.3;sync.update();
  expect(first.geometry.position.array).toEqual(second.geometry.position.array);
  expect(first.geometry.position.array).not.toEqual(third.geometry.position.array);
  const once=fromTHREEScene(source);expect(once.meshes[0].geometry.dynamic).toBe(true);
});
it.each([false, true])('keeps static and per-mesh morph caches independent with shared geometry (staticFirst=%s)', staticFirst => {
  const geometry = new THREE.BoxGeometry();
  const target = geometry.attributes.position.clone();
  for (let i = 0; i < target.count; i++) target.setX(i, target.getX(i) + 0.5);
  geometry.morphAttributes.position = [target];
  geometry.clearGroups(); geometry.addGroup(0, 18, 0); geometry.addGroup(18, 18, 1);
  const materials = [new THREE.MeshStandardMaterial(), new THREE.MeshStandardMaterial()];
  const plain = new THREE.Mesh(geometry, materials[0]); plain.morphTargetInfluences = undefined;
  const a = new THREE.Mesh(geometry, materials), b = new THREE.Mesh(geometry, materials);
  a.morphTargetInfluences![0] = 0.2; b.morphTargetInfluences![0] = 0.8;
  const source = new THREE.Scene(); source.add(...(staticFirst ? [plain, a, b] : [a, b, plain]));
  const sync = initializedSync(source);
  const plainIndex = staticFirst ? 0 : 4, aIndex = staticFirst ? 1 : 0, bIndex = staticFirst ? 3 : 2;
  const plainGeometry = sync.scene.meshes[plainIndex].geometry;
  const aGeometry = sync.scene.meshes[aIndex].geometry, bGeometry = sync.scene.meshes[bIndex].geometry;
  expect(aGeometry).not.toBe(bGeometry); expect(aGeometry).not.toBe(plainGeometry);
  const initialVersions=[aGeometry.version,bGeometry.version];
  sync.update();
  expect([aGeometry.version,bGeometry.version]).toEqual(initialVersions);
  a.morphTargetInfluences![0] = 0.6; b.morphTargetInfluences![0] = 0.1;
  sync.update();
  const position = geometry.getAttribute('position') as THREE.BufferAttribute;
  position.setX(0, position.getX(0) + 0.25); position.needsUpdate = true;
  sync.update();
  expect(sync.scene.meshes[plainIndex].geometry).toBe(plainGeometry);
  expect(sync.scene.meshes[aIndex].geometry).toBe(aGeometry);
  expect(sync.scene.meshes[bIndex].geometry).toBe(bGeometry);
  const expected = new THREE.Vector3();
  for (const [mesh, start, groups] of [[plain, plainIndex, 1], [a, aIndex, 2], [b, bIndex, 2]] as const) {
    for (let group = 0; group < groups; group++) {
      const converted = sync.scene.meshes[start + group].geometry;
      for (let i = 0; i < position.count; i++) {
        mesh.getVertexPosition(i, expected);
        for (let c = 0; c < 3; c++) expect(converted.position.array[i * 3 + c]).toBeCloseTo(expected.getComponent(c), 6);
      }
    }
  }
  const finalVersions=[aGeometry.version,bGeometry.version];
  sync.update();
  expect([aGeometry.version,bGeometry.version]).toEqual(finalVersions);
});
it('applies morph normals without requiring a skeleton', () => {
  const geometry=new THREE.BoxGeometry();const target=geometry.attributes.normal.clone();
  for(let i=0;i<target.count;i++)target.setXYZ(i,0,1,0);
  geometry.morphAttributes.normal=[target];const mesh=new THREE.Mesh(geometry,new THREE.MeshStandardMaterial());mesh.morphTargetInfluences![0]=.5;
  const source=new THREE.Scene();source.add(mesh);const sync=initializedSync(source);
  const g=sync.scene.meshes[0].geometry;
  expect(g.normal.array[0]).toBeCloseTo(.5);expect(g.normal.array[1]).toBeCloseTo(.5);
  const version=g.version;sync.update();expect(g.version).toBe(version);
});

it('matches mixed bone weights, nonidentity binding matrices and bind edits', () => {
  const geometry = new THREE.BoxGeometry();
  const count = geometry.attributes.position.count;
  const indices = new Uint16Array(count*4), weights = new Float32Array(count*4);
  for(let i=0;i<count;i++){indices.set([0,1,0,0],i*4);weights.set([.3,.7,0,0],i*4)}
  geometry.setAttribute('skinIndex',new THREE.Uint16BufferAttribute(indices,4));
  geometry.setAttribute('skinWeight',new THREE.Float32BufferAttribute(weights,4));
  const first = new THREE.Bone(),second = new THREE.Bone();first.add(second);second.position.y = .5;
  const mesh = new THREE.SkinnedMesh(geometry,new THREE.MeshStandardMaterial());mesh.add(first);
  mesh.bindMode = 'detached';mesh.bind(new THREE.Skeleton([first,second]),new THREE.Matrix4().makeTranslation(.1,.2,.3));
  const source = new THREE.Scene();source.add(mesh);const sync = initializedSync(source);
  second.rotation.z = .7;first.rotation.x = -.3;sync.update();compare(mesh,sync);
  const version = sync.scene.meshes[0].geometry.version;
  mesh.bindMatrix.makeTranslation(.3,.2,.1);mesh.bindMatrixInverse.copy(mesh.bindMatrix).invert();
  sync.update();compare(mesh,sync);expect(sync.scene.meshes[0].geometry.version).toBe(version+1);
});

it('initializes generated tangents before rendering and refreshes them in the same arrays', () => {
  const {mesh,bone} = skin(); const source=new THREE.Scene();source.add(mesh);
  const sync=initializedSync(source);const geometry=sync.scene.meshes[0].geometry;
  const tangent=geometry.tangent!, array=tangent.array;
  expect(tangent).toBeDefined();bone.rotation.z=.8;sync.update();
  expect(geometry.tangent).toBe(tangent);expect(geometry.tangent!.array).toBe(array);
  const fresh=fromTHREEScene(source).meshes[0].geometry;
  expect(new Uint32Array(array.buffer)).toEqual(new Uint32Array(fresh.tangent!.array.buffer));
});

it('reads normalized interleaved attributes and offsets without component accessors', async () => {
  const { THREEDeformation } = await import('../../src/util/threeDeformation');
  const {mesh,bone,geometry} = skin(); const count = geometry.attributes.position.count;
  const data = new Int16Array(count * 5);
  const original = geometry.attributes.position;
  for (let i = 0; i < count; i++) data.set([123, original.getX(i)*32767, original.getY(i)*32767, original.getZ(i)*32767, 456],i*5);
  const buffer = new THREE.InterleavedBuffer(data,5);
  const position = new THREE.InterleavedBufferAttribute(buffer,3,1,true);
  geometry.setAttribute('position',position);
  const weights = new Uint8Array(count*6); for(let i=0;i<count;i++) weights[i*6+1]=255;
  geometry.setAttribute('skinWeight',new THREE.InterleavedBufferAttribute(new THREE.InterleavedBuffer(weights,6),4,1,true));
  bone.rotation.y=.3;mesh.updateMatrixWorld(true);
  const expected = Array.from({length:count},(_,i)=>mesh.getVertexPosition(i,new THREE.Vector3()).toArray());
  for (const attr of Object.values(geometry.attributes)) for(const method of ['getX','getY','getZ','getW'] as const) {
    vi.spyOn(attr,method).mockImplementation(()=>{throw Error('Component accessor used')});
  }
  const deformation = new THREEDeformation(geometry);expect(deformation.update(mesh)).toBe(true);
  expected.forEach((v,i)=>v.forEach((value,c)=>expect(deformation.position[i*3+c]).toBeCloseTo(value,6)));
  expect(deformation.update(mesh)).toBe(false);
  // Layout edits count as changes even without replacing the buffer.
  position.offset = 2;expect(deformation.update(mesh)).toBe(true);
  buffer.needsUpdate = true;expect(deformation.update(mesh)).toBe(true);
});

function initializedSync(scene: THREE.Scene, options: import('../../src/util/fromTHREE').FromTHREESceneOptions = {}) {
  const sync = new THREESync(new Engine({canvas: {width: 1, height: 1} as HTMLCanvasElement}), {scene, ...options});
  sync.update(); return sync as THREESync & {scene: NonNullable<THREESync['scene']>};
}
