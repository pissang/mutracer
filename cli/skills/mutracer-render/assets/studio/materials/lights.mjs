// First-frame examples. Move, reshape or replace the panels to match the scene.
// Right, height, toward camera, width, height, radiance, sRGB tint.
// Distances and panel dimensions are multiples of the subject's largest span.
const rigs = {
  soft: [
    [-1,1.3,1, 1.55,1.3, 6,0xfff2df],
    [1,.5,.9, .75,1.3, 3,0xe0edff],
    [.4,1,-1, 1.6,.5, 7,0xffffff],
  ],
  strip: [
    [-.95,.4,.55, .16,1.8, 12,0xffecd6],
    [1,.45,-.6, .21,1.75, 16,0xc1deff],
    [0,1.3,.15, 1,.28, 5,0xffffff],
  ],
  glass: [
    [0,.35,-1.2, 1.65,1.6, 7,0xfff4e3],
    [-1,.25,.2, .12,1.5, 10,0xffffff],
    [.95,.45,.1, .08,1.6, 14,0xd9edff],
  ],
  window: [
    [-1.25,1,.12, 1.2,1.55, 7,0xffefd7],
    [.65,.8,.75, 1.3,1, 1,0xd8e8ff],
  ],
};

export function lightRig(T, subject, camera, style = 'soft') {
  if (!Object.hasOwn(rigs,style)) throw Error('Unknown lighting ' + style);
  subject.updateWorldMatrix(true,false);
  const box = new T.Box3().setFromObject(subject);
  const center = box.getCenter(new T.Vector3());
  const span = Math.max(...box.getSize(new T.Vector3()).toArray());
  if (!Number.isFinite(span) || span <= 0) throw Error('Light a subject with nonempty bounds.');
  const front = camera.getWorldPosition(new T.Vector3()).sub(center);
  front.y = 0;
  if (!front.lengthSq()) front.z = 1;
  front.normalize();
  const right = new T.Vector3(front.z,0,-front.x);
  const group = new T.Group();
  group.name = style;
  for (const [x,y,z,w,h,power,color] of rigs[style]) {
    const panel = new T.RectAreaLight(color,power,w*span,h*span);
    panel.position.copy(center).addScaledVector(right,x*span).addScaledVector(front,z*span);
    panel.position.y += y*span;
    panel.lookAt(center);
    group.add(panel);
  }
  return group;
}
