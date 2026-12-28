export const cameraRayWgsl = (extended = false) => extended ? /* wgsl */ `
fn initCameraRay(coord: vec2f) -> Ray {
  // Unproject before applying world translation. A tiny near plane makes the
  // combined world inverse lose ray-direction precision through cancellation.
  let origin = cameraUniform.projectionInv * vec4f(coord * 2.0 - 1.0, -1.0, 1.0);
  let center = cameraUniform.projectionInv * vec4f(coord * 2.0 - 1.0, 1.0, 1.0);
  let direction = center.xyz * origin.w - origin.xyz * center.w;
  var cam: Ray;
  initRay(&cam, (cameraUniform.viewInv * vec4f(origin.xyz / origin.w, 1.0)).xyz,
    normalize((cameraUniform.viewInv * vec4f(direction, 0.0)).xyz));
  return cam;
}
${shutterWgsl}` : /* wgsl */ `fn initCameraRay(coord: vec2f) -> Ray {
  let origin = cameraUniform.viewProjectionInv * vec4f(coord * 2.0 - 1.0, -1.0, 1.0);
  let center = cameraUniform.viewProjectionInv * vec4f(coord * 2.0 - 1.0, 1.0, 1.0);
  var cam: Ray;
  initRay(&cam, origin.xyz / origin.w, normalize(center.xyz * origin.w - origin.xyz * center.w));

  return cam;
}`;

const shutterWgsl = /* wgsl */ `
fn shutterRotate(q: vec4f, v: vec3f) -> vec3f {
  return v + 2.0 * cross(q.xyz, cross(q.xyz, v) + q.w * v);
}

// Scramble time independently of the lens, pixel and path RNGs. Each
// aligned group of four samples visits every shutter quarter exactly once.
fn applyShutter(ray: ptr<function, Ray>) {
  if (cameraUniform.openTranslation.w == 0.0) { return; }
  let seed = sampleSeed(sampleSeed(samplingPixel.x, samplingPixel.y), rtUniform.sequenceSeed ^ 0x73687574u);
  let bits = owen(reverseBits(pixelSampleIndex), seed);
  let time = f32(bits >> 8u) * (2.0 / 16777216.0) - 1.0;
  let rotation = select(cameraUniform.openRotation, cameraUniform.closeRotation, time >= 0.0);
  let translation = select(cameraUniform.openTranslation, cameraUniform.closeTranslation, time >= 0.0);
  let q = normalize(mix(vec4f(0,0,0,1), rotation, abs(time)));
  let eye = cameraUniform.viewInv[3].xyz;
  let offset = (*ray).o - eye;
  (*ray).o += translation.xyz * abs(time) + (shutterRotate(q, offset) - offset);
  (*ray).d = normalize(shutterRotate(q, (*ray).d));
}
`;
