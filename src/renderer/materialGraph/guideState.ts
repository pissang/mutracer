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
    viewport?: boolean;
    lightTree?: boolean;
    medium?: boolean;
    shading?: boolean;
    coatNormal?: boolean;
    tangent?: boolean;
    vertexColor?: boolean;
    compactHit?: boolean;
}

export function needsTailOriginRow(layout: GraphStateLayout) {
    return !!(layout.lightTree || layout.guides === 'pair');
}

// The two ticket indices and two sampling indices stay in GraphTail (only
// touched on secondary waves), while per-hit shading/frame vectors live in
// GraphHit so camera-wave hits never pull tail pages into cache.
const indices = ['firstIndex', 'secondIndex', 'sampling', 'bounce'];

export function stateMembers(layout: GraphStateLayout) {
    const vectors: string[] = [];
    if (!layout.compactHit) {
        if (layout.shading) vectors.push('shading');
        if (layout.coatNormal) vectors.push('extra');
        if (layout.tangent) vectors.push('meshTangent');
        if (layout.vertexColor) vectors.push('vertexColor');
    }
    const hitFields = vectors.map(v => `${v}: vec3f,`).join(' ');
    const frame = indices.map(name => `${name}: u32,`).join(' ');
    const additional = vectors.length;
    const viewport = layout.viewport !== false;
    const originRow = needsTailOriginRow(layout);
    let rows: string[] = [];
    if (layout.guides === 'blend') rows = viewport ? blend : blend.slice(0, 4);
    if (layout.guides === 'volume') {
        rows = originRow
            ? [...blend.slice(0, 4), 'replay: GraphReplay']
            : [...blend.slice(0, 3), 'ownNormal: vec3f, maximum: f32', 'replay: GraphReplay'];
    }
    // GraphGuide stores a five-row task, four shared state rows, and (when
    // viewport capture is active) two projection rows plus three reflectances.
    const guideRows = layout.guides === 'pair' ? (viewport ? 5 + 6 + 3 * 2 : 5 + 4) : 0;
    if (layout.medium) rows = rows.concat(medium);
    return {
        hitFields,
        frame,
        bytes: (guideRows + rows.length + additional + (originRow ? 1 : 0) + (layout.guides === 'volume' ? 1 : 0)) * 16,
        members: rows.length ? rows.join(',\n  ') + ',' : ''
    };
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
