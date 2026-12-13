// The software traversal and hardware ray queries must pick the same winner
// when an alpha continuation or shadow catcher shares the nearest distance.
export const hitOrderWGSL = /* wgsl */ `
fn sourcePrecedes(instance: i32, triangle: i32, bestInstance: i32, bestTriangle: i32) -> bool {
  return instance < bestInstance || (instance == bestInstance && triangle < bestTriangle);
}

fn closestHitPreferred(catcher: bool, instance: i32, triangle: i32, bestCatcher: bool, bestInstance: i32, bestTriangle: i32) -> bool {
  return select(sourcePrecedes(instance, triangle, bestInstance, bestTriangle), !catcher, catcher != bestCatcher);
}

fn afterRayStart(t: f32, ray: Ray, previousTriangle: i32, instance: i32, triangle: i32) -> bool {
  if (t != ray.tMin) { return t > ray.tMin; }
  return sourcePrecedes(ray.minOrder, previousTriangle, instance, triangle);
}
`;
