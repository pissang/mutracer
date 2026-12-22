// In the paired WebGPU kernel, keep the next BVH2 address in a scalar.
// Only a deferred sibling needs a private stack write and read. Other BLAS
// layouts can encode leaf metadata in the sign bit, so this loop is for
// BVH2-only scenes, where all node addresses are nonnegative.
export const directBlasLoop = /* wgsl */ `      var nextNode = blasRoot;
      while ((nextNode >= 0) | (blasTop >= 0)) {
        var node = nextNode;
        if (node < 0) { node = blasStack[blasTop]; blasTop--; }
        nextNode = -1;`;

// Visit the left child first at equal distances, matching the original
// LIFO order even for alpha-tested shadow rays.
export const directBlasChildren = /* wgsl */ `            if ((d0 > 0.0) & (d1 > 0.0)) {
              blasTop++;
              blasStack[blasTop] = select(right, left, d0 > d1);
              nextNode = select(left, right, d0 > d1);
            } else if (d0 > 0.0) { nextNode = left; }
            else if (d1 > 0.0) { nextNode = right; }`;
