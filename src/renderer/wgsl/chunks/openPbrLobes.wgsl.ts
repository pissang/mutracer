import {ACTIVE_TRANSMISSION_BIT} from '../../WGPUSceneFeatures.js';

// RGB wavelengths in nanometers for the substrate and straight-sheet Airy solves.
export const filmWavelengthsWgsl = 'vec3f(620.0, 540.0, 450.0)';

export const LOBE_INDICES = [0, 1, 2, 3, 4, 5, 6] as const;

// Both variants sum the same values in index order. With two BSDF
// evaluations, constant indices avoid an extra dynamically indexed read
// per lobe while keeping the scaling loop compact.
export function normalizeProbabilitiesWgsl(paired: boolean, split: boolean) {
  const unrolled = LOBE_INDICES.slice(1).map(i => `total += (*prepared).probabilities[${i}];`).join('\n    ');
  const loop = /* wgsl */ `for (var lobe = 1; lobe < lobeCount; lobe++) {
        total += (*prepared).probabilities[lobe];
    }`;
  // Keep opaque rounding stable when the same pipeline also supports glass.
  const sum = split ? /* wgsl */ `if ((rtUniform.sceneFeatureFlags & ${ACTIVE_TRANSMISSION_BIT}u) != 0u) {
        ${unrolled}
    } else {
        ${loop}
    }` : paired ? unrolled : loop;
  return /* wgsl */ `fn openpbr_normalize_probabilities(prepared: ptr<function, OpenPbrPreparedBsdf>) {
    ${paired ? `// Only unroll the sum. Keep scaling dynamic so Metal need not
    // carry every normalized probability across the paired walk.` : `// Keep the loops dynamically bounded: explicit unrolling regresses Metal
    // rendering performance. The uniform guard is four, covering all lobes.`}
    let lobeCount = min(OPENPBR_LOBE_COUNT, i32(rtUniform.loopUnrollGuard * 2u));
    var total = (*prepared).probabilities[OPENPBR_LOBE_FUZZ];
    ${sum}
    if (total <= 1e-8) {
        for (var lobe = 0; lobe < lobeCount; lobe++) {
            (*prepared).probabilities[lobe] = 0.0;
        }
        return;
    }
    let inverseTotal = 1.0 / total;
    for (var lobe = 0; lobe < lobeCount; lobe++) {
        (*prepared).probabilities[lobe] *= inverseTotal;
    }
}`;
}

// Index-matched solid boundaries continue straight through. The microfacet
// half vector is undefined here, including on a guide-only continuation.
export function nullBoundaryTest(prepared: string, indent: string) {
  return `!${prepared}.material.thinWalled &
${indent}(abs(${prepared}.material.relativeIor - 1.0) <= 1e-6) &
${indent}(${prepared}.probabilities[OPENPBR_LOBE_TRANSMISSION] >= 1.0 - 1e-6)`;
}

export function nullBoundaryCosine(hasCoatNormals: boolean, direction: string) {
  return hasCoatNormals
    ? `select(-prepared.viewLocal.z, dot(prepared.coatBasis.normal, ${direction}), prepared.material.coatNormalEnabled)`
    : '-prepared.viewLocal.z';
}
