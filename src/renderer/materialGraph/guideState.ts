// A suspended ray can still be following a reflection for its denoising
// guides. Each row is a vec3 and a scalar, shared by trace and evaluation.
const blend = [
    'tint: vec3f, remain: f32',
    'blendAlbedo: vec3f, alpha: f32',
    'blendNormal: vec3f, projection: i32',
    'ownNormal: vec3f, capture: u32',
    'diffuse: vec3f, roughness: f32',
    'specular: vec3f, share: f32',
    'projectOrigin: vec3f, thickness: f32',
    'projectNormal: vec3f'
];
const medium = [
    'extinction: vec3f, mediumType: i32',
    'scattering: vec3f, anisotropy: f32'
];

export interface GraphStateLayout {
    guides?: 'blend' | 'pair' | 'volume';
    medium?: boolean;
    shading?: boolean;
    coatNormal?: boolean;
    tangent?: boolean;
    vertexColor?: boolean;
}

// The two ticket indices and two sampling indices occupy the spare
// words of optional vec3 rows. Pack any remaining indices together.
const indices = ['firstIndex', 'secondIndex', 'sampling', 'bounce'];

export function stateMembers(layout: GraphStateLayout) {
    const vectors: string[] = [];
    if (layout.shading) vectors.push('shading');
    if (layout.coatNormal) vectors.push('extra');
    if (layout.tangent) vectors.push('meshTangent');
    if (layout.vertexColor) vectors.push('vertexColor');
    let frame = '';
    for (let i = 0; i < indices.length; i++) {
        if (i < vectors.length) frame += vectors[i] + ': vec3f, ';
        frame += indices[i] + ': u32, ';
    }
    // The compact stride already includes one row for the four indices.
    const additional = Math.min(vectors.length, indices.length - 1);
    let rows: string[] = [];
    if (layout.guides === 'blend') rows = blend;
    if (layout.guides === 'volume') rows = [...blend.slice(0, 4), 'replay: GraphReplay'];
    // GraphGuide stores a five-row task, six state rows and three
    // two-row reflectances. Keep its stride in the same units as GraphTail.
    const guideRows = layout.guides === 'pair' ? 5 + 6 + 3 * 2 : 0;
    if (layout.medium) rows = rows.concat(medium);
    return {frame, bytes: (guideRows + rows.length + additional + (layout.guides === 'volume' ? 1 : 0)) * 16, members: rows.length ? rows.join(',\n  ') + ',' : ''};
}

function field(save: boolean, name: string, value: string, flag = false) {
    const slot = '(*tail).' + name;
    if (save) return slot + ' = ' + (flag ? 'u32(' + value + ')' : value) + ';';
    return value + ' = ' + slot + (flag ? ' != 0u' : '') + ';';
}

// Paired guide walks also save their current task and branch.
export function guideState(save: boolean, viewport: boolean, paired: boolean) {
    if (paired) return save ? 'saveGuideState(outAux);' : 'loadGuideState(outAux);';
    const aux = '(*outAux).';
    return /* wgsl */ `if (!si.albedoSampled) {
      ${field(save, 'tint', aux + 'guideTint')}
      ${field(save, 'remain', aux + 'guideRemain')}
      ${field(save, 'blendAlbedo', aux + 'guideBlendAlbedo')}
      ${field(save, 'blendNormal', aux + 'guideBlendNormal')}
      ${field(save, 'ownNormal', aux + 'guideOwnNormal')}${viewport ? `
      ${field(save, 'alpha', 'primaryGuideAlpha')}
      ${field(save, 'capture', 'captureGuide', true)}
      if (captureGuide) {
        ${field(save, 'diffuse', 'guideMaterial.diffuse')}
        ${field(save, 'specular', 'guideMaterial.specular')}
        ${field(save, 'roughness', 'guideMaterial.roughness')}
        ${field(save, 'projection', 'projectInterface')}
        ${field(save, 'share', 'projectionShare')}
        ${field(save, 'projectOrigin', 'projectionOrigin')}
        ${field(save, 'projectNormal', 'projectionNormal')}
        ${field(save, 'thickness', 'slabThickness')}
      }` : ''}
    }`;
}
