import {extendedProgram} from './fixed.js';
import {graphId, deferGraph, deferredModule, deferredResult, deferredTrace, graphOrdering, requestFunction, supportsDeferredResults} from './deferred.js';
import {LANES} from './bytecode.js';
import type {MaterialQueueOptions, MaterialShaderHooks} from '../wgsl/materialShaderHooks.js';
// MaterialX 1.39.4 operator semantics: https://github.com/AcademySoftwareFoundation/MaterialX/tree/v1.39.4/libraries/stdlib
// See THIRD_PARTY_NOTICES.md and LICENSES/MaterialX-*.txt.
import {noiseShader, type PerlinMode} from './noiseShader.js';
import { INSTANCE_VEC4_STRIDE } from '../bvhAccel.js';
import { terminalTypes, width } from './nodes.js';
import {generateGraphIR} from './generate.js';
import {GraphSource, graphGeometry, graphCategories, graphTerminals, type GraphIR} from './ir.js';
import {graphEntryOperations, type GraphProgram, graphInterpreterHelpers, graphInterpreterShader, graphTerminalMask, type GraphInterpreterRunner, GraphOp} from './interpreter.js';
function terminalNames(graph: GraphIR) {
    const names: string[]=[];
    for(let i=0;i<graph.terminal.length;i+=3) names.push(graphTerminals[graph.terminal[i]]);
    return names;
}
function hasTerminal(graph: GraphIR, name: string) {return terminalNames(graph).includes(name);}
function hasCategory(graph: GraphIR, names: string[]) {
    for(let i=0;i<graph.nodes.length;i+=5) if(names.includes(graphCategories[graph.nodes[i]])) return true;
    return false;
}
const fields: Record<string, string> = { baseDiffuseRoughness: 'diffuseRoughness', opacity:'alpha' };
/** Interpreted structures in a variant: only their terminal union shapes the source. */
export interface GraphInterpreterOptions { terminals: readonly string[]; /** Inert literal that changes the source; measurement only. */ salt?: number; /** Opcode families the programs use. Default all. */ families?: ReadonlySet<GraphOp>;
    /** Closed set of programs. Omit for editable variants that accept new operations. */
    fixedPrograms?: readonly (GraphProgram | undefined)[];
    /** Opcode families of the interpreted emission programs. Absent: light sampling never runs the interpreter. */ emission?: ReadonlySet<GraphOp>;
    /** Opcode families of the interpreted opacity programs. Absent: shadow rays never run the interpreter. */ opacity?: ReadonlySet<GraphOp>;
    /** Only whole parameters and registers are read. Default false. */ directOperands?: boolean;
    /** Decode operands in a loop. Defaults to false except for fixed deferred shadow programs. */ operandLoop?: boolean;
    /** Universal browser result slots. Default false retains named fields. */ indexedResults?: boolean;
    /** Seed browser-only geometry registers before interpreting. Default false. */ geometryRegisters?: boolean;
    /** Share cellular hash channels in D3D12 universal kernels. Default false. */ vectorCells?: boolean;
    /** Flatten Perlin corners. Defaults to false except in fixed deferred tracing kernels. */ flatPerlin?: boolean }
/** Pure shared graph fragments; templates own signatures, call sites and layout.
 * Specialized structures get IDs 1..N; with `interpreter`, negative IDs address a
 * program header record in `materialsBuffer` (see `graphInterpreterShader`).
 * `shared` (with the interpreter and graph emission): the integrator evaluates the surface and the NEE
 * candidates' emission in one loop at `mx_vertex`, its only graph call site;
 * `getMaterialPrecomputed` and light sampling read those results. Every extra
 * inlined evaluator otherwise costs about as much compile time as the first. */
export function materialGraphShaderIR(structures: GraphIR[], frames = true, interpreter?: GraphInterpreterOptions, shared = false, litEmission = true, world: GraphIR[] = [], queue?: MaterialQueueOptions): MaterialShaderHooks {
    // Specialize only the separate surface module. AOVs and fallback keep the
    // original interpreter and the exact same packed parameter records.
    let programOffset: number | undefined;
    const programs = interpreter?.fixedPrograms;
    if (queue && !queue.volume && programs?.length && programs.every(p => !!p?.queuedSurface)) {
        programOffset = structures.length;
        structures = structures.concat(programs.map(p => p!.queuedSurface!));
        interpreter = undefined;
    }
    const environment = world.length ? worldShader(world) : undefined;
    if (!structures.length && !interpreter) return environment ? {environment: graphMathShaderIR(world) + environment} : {};
    const indexedResults = !!interpreter?.indexedResults && !structures.length;
    const resultRead = (base: string, field: string) => indexedResults
        ? `${base}.values[${graphTerminals.indexOf(field)}].${width(terminalTypes[field]) === 1 ? 'x' : 'xyz'}` : `${base}.${field}`;
    const resultWrite = (base: string, field: string, value: string) => indexedResults
        ? `${base}.values[${graphTerminals.indexOf(field)}] = vec4f(${value}${width(terminalTypes[field]) === 1 ? '' : ',0.0'});` : `${base}.${field} = ${value};`;
    const v = (n: number) => `vec${n}f`;
    const mat = '(*ma)', p = (field: string) => `${mat}.${fields[field] ?? field}`;
    const used = Object.keys(terminalTypes).filter(field => structures.some(g => hasTerminal(g, field)) || !!interpreter?.terminals.includes(field));
    const coatNormal = used.includes('coatNormal');
    const shadowOpacity = used.includes('shadowOpacity');
    if (shadowOpacity && !used.includes('opacity')) used.push('opacity');
    const emission = ['emissionColor', 'emissionLuminance', 'coatWeight', 'coatColor'];
    if (used.some(field => emission.includes(field))) for (const field of emission) if (!used.includes(field)) used.push(field);
    // Only an interpreter is worth sharing: a fully specialized variant inlines only its
    // emissive structures twice, and evaluating them ahead of NEE costs GPU time.
    const shareInterpreter = shared && litEmission && !!interpreter && emission.some(field => used.includes(field));
    const sharedOpacity = shareInterpreter && !!interpreter?.operandLoop && !!interpreter.opacity && used.includes('opacity');
    const members = used.map(name => {const type=terminalTypes[name];return `  ${name}: ${width(type) === 1 ? 'f32' : v(width(type))},`;}).join('\n');
    let declarations = indexedResults ? `struct MXResult { values:array<vec4f,${graphTerminals.length}>, };\n` : `struct MXResult {\n${members}\n};\n`;
    const record = declarations;
    const parameter = `fn mx_parameter(base: i32, slot: i32) -> vec4f { let m = materialsBuffer[base + slot]; return vec4f(m.color, m.matType); }\n`;
    declarations += parameter;
    declarations += `fn mx_image(index: i32, uv: vec2f, fallback: vec4f, color: bool) -> vec4f {
  if(index < 0) { return fallback; } var texel = sampleMap(index, uv);
  if(color) { texel = vec4f(decodeMapColor(index,texel.rgb),texel.a); } return texel;
}
`;
    let surfaceRunner = '';
    const canPack = queue && (!queue.volume ? !interpreter : shareInterpreter && frames && !sharedOpacity && !indexedResults &&
        !!interpreter?.emission && !!interpreter.families && !interpreter.families.has(GraphOp.Image) &&
        supportsDeferredResults(used));
    const deferred = structures.map(g => canPack && deferGraph(g));
    const extended = !!interpreter?.fixedPrograms?.some(extendedProgram);
    const useQueue = canPack && (extended || deferred.includes(true));
    // Queued surfaces already run in a different kernel. Evaluate emission
    // directly at the sampled triangle instead of selecting each light twice.
    const sharedSite = shareInterpreter && !useQueue;
    if (useQueue) declarations += graphId(programOffset) + deferredTrace(queue.volume, frames, queue.coatFrames || coatNormal);
    const fixed = useQueue ? interpreter?.fixedPrograms : undefined;
    // Keep the original lattice loop for specialized surface functions.
    const perlin = interpreter?.flatPerlin ? 'flat' : 'nested';
    // Only light and shadow queries still run interpreted graphs in main.
    // Adding a surface-only helper (e.g. procedural noise) must not evict it.
    let inlineFamilies = interpreter?.families;
    if (useQueue) {
        const queries = new Set<GraphOp>();
        interpreter?.emission?.forEach(op => queries.add(op));
        interpreter?.opacity?.forEach(op => queries.add(op));
        inlineFamilies = queries;
    }
    const graphMath = (mode: PerlinMode, graphs: GraphIR[], families?: ReadonlySet<GraphOp>) => graphMathShaderIR(
        graphs.concat(world), !!interpreter && !families,
        families && graphInterpreterHelpers(families), interpreter?.vectorCells, mode
    );
    declarations += graphMath(fixed ? 'flat' : perlin, useQueue ? structures.filter((_, i) => !deferred[i]) : structures, inlineFamilies);
    const deferredIds: number[] = [];
    let functions = '';
    structures.forEach((g, index) => {
        const id = index + 1;
        const source = generateGraphIR(g, `mx_eval_${id}`).source + '\n';
        if (deferred[index]) {
            deferredIds.push(id);
            declarations += requestFunction(g, id);
            functions += source;
        } else declarations += source;
    });
    // For one or two specialized branches sorting costs more than divergence.
    const directGraph = useQueue && !interpreter && deferredIds.length <= 2;
    if (useQueue && !directGraph) declarations += graphOrdering(deferredIds[deferredIds.length - 1] ?? 0);
    if (useQueue) declarations += `fn isDeferred(id:i32) -> bool { return ${deferredIds.map(i=>`id == ${i}`).join(' || ') || 'false'}; }\n`;
    const evaluator = (i: number) => deferredIds.includes(i+1) ? `mx_request_${i+1}` : `mx_eval_${i+1}`;
    const transform = (i: number, instance: string) => deferredIds.includes(i+1)
        ? instance : `mx_w2l(${instance}), mx_l2w(${instance})`;
    const matrix = (inverse: boolean) => {
        const columns = Array.from({ length: 4 }, (_, c) => `instancesBuffer[index * ${INSTANCE_VEC4_STRIDE} + ${c + (inverse ? 1 : 5)}]`);
        return `fn mx_${inverse ? 'w2l' : 'l2w'}(index:i32) -> mat4x4f { if(index<0){return mat4x4f(vec4f(1,0,0,0),vec4f(0,1,0,0),vec4f(0,0,1,0),vec4f(0,0,0,1));} return mat4x4f(${columns.join(',')}); }\n`;
    };
    declarations += matrix(true) + matrix(false);
    if (interpreter) {
        const runners: Record<string, GraphInterpreterRunner> = {};
        if (interpreter.emission && !shareInterpreter) runners.emission = {fields: emission.filter(field => used.includes(field)), families: interpreter.emission};
        if (interpreter.opacity && used.includes('opacity')) runners.opacity = {fields: used.filter(t => t === 'opacity' || t === 'shadowOpacity'), families: interpreter.opacity};
        const options = {
            extended, operandLoop: interpreter.operandLoop, sharedOpacity, indexedResults,
            geometryRegisters: interpreter.geometryRegisters, directOperands: interpreter.directOperands
        };
        if (useQueue) {
            surfaceRunner = graphInterpreterShader(used, interpreter.salt, interpreter.families, {}, {...options, sharedOpacity: true});
            // Shadow visibility inlines the decoder at every query. Keep the
            // fast direct loads at the single shared emission site.
            if (fixed && runners.opacity) {
                runners.opacity.operations = graphEntryOperations(fixed, 'opacity');
                runners.opacity.operandLoop = true;
            }
            const operations = fixed && graphEntryOperations(fixed, 'emission');
            declarations += graphInterpreterShader(emission, interpreter.salt, interpreter.emission, runners, {...options, operations});
            declarations += deferredResult;
        } else declarations += graphInterpreterShader(used, interpreter.salt, interpreter.families, runners, options);
    }
    const programHeader = (id: string) => `let mx_program = -${id}; let mx_header = vec4f(materialsBuffer[mx_program].color, materialsBuffer[mx_program].matType);`;
    const si = 'mx_si';
    const init = used.map(field => `    ${resultWrite('mx_result', field, field === 'normal' || field === 'coatNormal' ? `${si}.${field}` : field === 'shadowOpacity' ? '0.0' : field === 'emissionColor' ? 'mx_parameter(mx_base, 0).rgb' : field === 'emissionLuminance' ? 'mx_parameter(mx_base, 1).x' : field === 'thinFilmThickness' ? `${p(field)} * 0.001` : p(field))}`).join('\n');
    const bit = (field: string) => { const [low, high] = graphTerminalMask([field]); return low ? `${low}u` : `${high * 65536}u`; };
    const mask = 'u32(mx_header.w) | (u32(materialsBuffer[mx_program].roughness) << 16u)';
    const surfaceField = (field: string) => !['opacity','shadowOpacity','emissionColor','emissionLuminance'].includes(field);
    const assignment = (field: string) => {
        let value = resultRead('mx_result', field);
        if (field === 'normal' || field === 'coatNormal') {
            const update = field === 'normal' ? `mx_normal = ${value};`
                : `if(dot(${value},${value}) > 1e-12) { (*mx_target).coatNormal = normalize(${value}); }`;
            return `      ${update}\n      ${mat}.coatNormalEnabled = ${mat}.coatWeight > 0.0;\n`;
        }
        if (['baseWeight', 'baseMetalness', 'baseDiffuseRoughness', 'specularAnisotropy', 'transmissionWeight', 'fuzzWeight', 'fuzzRoughness', 'coatWeight', 'coatAnisotropy', 'coatDarkening', 'thinFilmWeight'].includes(field))
            value = `clamp(${value},0.0,1.0)`;
        if (['specularWeight', 'specularColor', 'transmissionColor', 'fuzzColor', 'coatColor'].includes(field))
            value = `max(${value},${width(terminalTypes[field]) === 1 ? '0.0' : v(3) + '(0.0)'})`;
        if (field === 'coatIor')
            value = `max(${value},1.0)`;
        if (field === 'coatRoughness')
            value = `clamp(${value},ROUGHNESS_MIN,1.0)`;
        if (field === 'thinFilmThickness')
            value += ' * 1000.0';
        return `      ${p(field)} = ${value};\n`;
    };
    const base = 'i32(materialsBuffer[materialIndex]._padding2)';
    const id = useQueue ? 'graphId(materialIndex)' : 'i32(materialsBuffer[materialIndex]._padding1)';
    // `pre` reads results that mx_vertex evaluated at the integrator's shared graph site.
    // Caustic emitters sample constant lit emission. Keep hit emission (including
    // coat absorption) identical while still applying every surface graph output.
    // Unlit emission is visible only and has no emission-point dependency.
    const emissionAssignment = `${!litEmission ? `if(${mat}.materialType != 0) {` : ''}${mat}.emission = ${resultRead('mx_result','emissionColor')} * ${resultRead('mx_result','emissionLuminance')};\n      if(${mat}.materialType == 0) { ${mat}.emission *= mix(${v(3)}(1.0), sqrt(max(${resultRead('mx_result','coatColor')}, ${v(3)}(0.0))), clamp(${resultRead('mx_result','coatWeight')},0.0,1.0)); }${!litEmission ? '}' : ''}\n`;
    const surfaceBody = (pre: boolean) => {
        let body = `\n  let mx_id = ${id};\n  if(mx_id ${interpreter ? '!=' : '>'} 0) {\n${frames ? `    ${mat}.anisotropyDirectionEnabled |= 2u;` : ''}\n    let mx_base = ${base};\n    var mx_result: MXResult;\n${init}\n`;
        const tangents = frames ? `normalize(${si}.geometryTangent), normalize(${si}.geometryBitangent)` : `${v(3)}(1.0,0.0,0.0), ${v(3)}(0.0,1.0,0.0)`;
        if (interpreter) {
            body += `    if(mx_id < 0) {\n      ${programHeader('mx_id')}\n      let mx_mask = ${mask};\n`;
            if (pre || useQueue) {
                const source = pre ? 'mx_pre' : 'stored';
                if (!pre) body += '      let stored = graphResult(mx_id, mx_base + 2);\n';
                body += used.map(field => `      if((mx_mask & ${bit(field)}) != 0u) { ${resultWrite('mx_result', field, resultRead(source, field))} }\n`).join('');
            } else {
                body += `      mx_run((mx_program + 1) * ${LANES}, i32(mx_header.x), mx_base + 2, MXContext(uv, uv1, ${si}.position, ${si}.instanceIndex, ${si}.vertexNormal, ${tangents}), ${sharedOpacity ? '-1, ' : ''}&mx_result);\n`;
            }
            for (const field of used)
                if (surfaceField(field))
                    body += `      if((mx_mask & ${bit(field)}) != 0u) {\n  ${assignment(field)}      }\n`;
            if (used.includes('emissionColor'))
                body += `      if((mx_mask & (${emission.map(bit).join(' | ')})) != 0u) {\n      ${emissionAssignment}      }\n`;
            body += '    }\n';
        }
        structures.forEach((g, index) => {
            body += `    if(mx_id == ${index + 1}) {\n` + (pre ? terminalNames(g).filter(field => used.includes(field)).map(field => `      ${resultWrite('mx_result', field, resultRead('mx_pre', field))}\n`).join('')
                : `      mx_result = ${evaluator(index)}(mx_base + 2, uv, uv1, ${si}.position, ${si}.vertexNormal, ${frames ? `normalize(${si}.geometryTangent), normalize(${si}.geometryBitangent)` : `${v(3)}(1.0,0.0,0.0), ${v(3)}(0.0,1.0,0.0)`}, ${transform(index, si+".instanceIndex")}, mx_result);\n`);
            for (const field of used)
                if (surfaceField(field) && hasTerminal(g, field))
                    body += assignment(field);
            if (['emissionColor', 'emissionLuminance', 'coatWeight', 'coatColor'].some(field => hasTerminal(g,field)))
                body += `      ${emissionAssignment}`;
            body += '    }\n';
        });
        body += `  }\n`;
        return body;
    };
    const body = surfaceBody(false);
    let opacity = false;
    if(used.includes('opacity')) {
        opacity = true;
        const zero=(type:string)=>width(terminalTypes[type])===1?'0.0':`${v(width(terminalTypes[type]))}(0.0)`;
        const init=used.map(field=>`  ${resultWrite('result',field,field==='opacity'?'fallback':zero(field))}`).join('\n');
        const materialId='i32(materialsBuffer[materialIndex]._padding1)';
        const parameterBase='i32(materialsBuffer[materialIndex]._padding2)';
        let helper=`fn mx_opacity(materialIndex:i32,uv:vec2f,uv1:vec2f,position:vec3f,instanceIndex:i32,fallback:f32,shadow:bool) -> f32 {\n  var result:MXResult;\n${init}\n`;
        if(interpreter?.opacity)helper+=`  if(${materialId} < 0) { ${programHeader(materialId)} ${useQueue ? `
    if (!shadow) {
      if (graphMiss || graphLast == 0u || ((${mask}) & ${bit('opacity')}) == 0u) { return clamp(fallback, 0.0, 1.0); }
      return clamp(graphQ.paths[graphLast - 1u].extra.y, 0.0, 1.0);
    }
    ` : ''}let shadowCount = i32(materialsBuffer[mx_program].normalMapIndex);
    let separate = shadow && shadowCount > 0;
    let count = select(i32(mx_header.y), shadowCount, separate);
    if(count > 0) { mx_run_opacity((mx_program + 1) * ${LANES} + i32(mx_header.x) + select(0, i32(mx_header.y + mx_header.z), separate), count, ${parameterBase} + 2, MXContext(uv, uv1, position, instanceIndex, ${v(3)}(0.0,0.0,1.0), ${v(3)}(1.0,0.0,0.0), ${v(3)}(0.0,1.0,0.0)), &result); ${shadowOpacity ? `if(shadow && ((${mask}) & ${bit('shadowOpacity')}) != 0u) { return clamp(${resultRead('result','shadowOpacity')},0.0,1.0); }` : ''} } }\n`;
        structures.forEach((g,i)=>{if(hasTerminal(g, 'opacity') || hasTerminal(g, 'shadowOpacity'))helper+=`  if(${materialId} == ${i+1}) { result=mx_eval_${i+1}(${parameterBase}+2,uv,uv1,position,${v(3)}(0.0,0.0,1.0),${v(3)}(1.0,0.0,0.0),${v(3)}(0.0,1.0,0.0),mx_w2l(instanceIndex),mx_l2w(instanceIndex),result); ${hasTerminal(g, 'shadowOpacity') ? `if(shadow) { return clamp(${resultRead('result','shadowOpacity')},0.0,1.0); }` : ''} }\n`;});
        helper+=`  return clamp(${resultRead('result','opacity')},0.0,1.0);\n}\n`;
        const uv=(secondary:boolean)=>`(bary.x * ${secondary?'vertexUv1':'vertexUv'}(index.x) + bary.y * ${secondary?'vertexUv1':'vertexUv'}(index.y) + bary.z * ${secondary?'vertexUv1':'vertexUv'}(index.z)) * materialsBuffer[materialIndex].uvScale`;
        helper+=`fn mx_shadow_opacity(materialIndex:i32,index:vec3i,bary:vec3f,position:vec3f,instanceIndex:i32,fallback:f32) -> f32 { return mx_opacity(materialIndex,${uv(false)},${uv(true)},(mx_l2w(instanceIndex)*vec4f(position,1.0)).xyz,instanceIndex,fallback,true); }\n`;
        declarations+=helper;
    }
    const lightEmission=litEmission && emission.some(field=>used.includes(field));
    if(lightEmission && !sharedSite) {
        const zero=(field:string)=>width(terminalTypes[field])===1?'0.0':`${v(width(terminalTypes[field]))}(0.0)`;
        const init=used.map(field=>`  ${resultWrite('result',field,field==='emissionColor'?'mx_parameter(base,0).rgb':field==='emissionLuminance'?'mx_parameter(base,1).x':field==='coatColor'?'data.coatColor':field==='coatWeight'?'coatWeight':zero(field))}`).join('\n');
        declarations+=`fn mx_emission(materialIndex:i32,uv:vec2f,uv1:vec2f,position:vec3f,instanceIndex:i32,normal:vec3f,fallback:vec3f) -> vec3f {
  let data=materialsBuffer[materialIndex];
  let id=${useQueue ? 'graphId(materialIndex)' : 'i32(data._padding1)'}; let base=i32(data._padding2);${useQueue ? `
  // Auxiliary volume draws use their own dimensions and no surface light sample.
  if (id == 0${queue?.volume ? ' || samplingBounce != bounceIndex' : ''}) { return fallback; }
  // A queued surface result belongs to the hit, never to a sampled light.
  if (isDeferred(id)) {
    atomicAdd(&graphQ.lights,1u); atomicAdd(&graphQ.mismatch,1u);
    graphSuspended = true;
    return fallback;
  }` : ''}
  var coatWeight=data.coatWeight;
  if(USE_COAT_WEIGHT_MAPS && data.coatWeightMapIndex>=0.0) { let index=i32(data.coatWeightMapIndex); coatWeight*=sampleMap(index,getMapUvSet(index,uv,uv1)).r; }
  var result:MXResult;
${init}
`;
        if(interpreter?.emission)declarations+=`  if(id < 0) {
    ${programHeader('id')}
    if(mx_header.z > 0.0) {
      ${useQueue ? 'mx_run' : 'mx_run_emission'}((mx_program + 1) * ${LANES} + i32(mx_header.x) + i32(mx_header.y), i32(mx_header.z), base + 2, MXContext(uv, uv1, position, instanceIndex, normal, vec3f(1,0,0), vec3f(0,1,0)), &result);
      var value=${resultRead('result','emissionColor')}*${resultRead('result','emissionLuminance')};
      if(data.matType==0.0) { value*=mix(vec3f(1),sqrt(max(${resultRead('result','coatColor')},vec3f(0))),clamp(${resultRead('result','coatWeight')},0.0,1.0)); }
      return value;
    }
  }
`;
        structures.forEach((g,i)=>{if(!deferred[i] && emission.some(field=>hasTerminal(g,field)))declarations+=`  if(id==${i+1}) {
    result=${evaluator(i)}(base+2,uv,uv1,position,normal,vec3f(1,0,0),vec3f(0,1,0),${transform(i,'instanceIndex')},result);
    var value=${resultRead('result','emissionColor')}*${resultRead('result','emissionLuminance')};
    if(data.matType==0.0) { value*=mix(vec3f(1),sqrt(max(${resultRead('result','coatColor')},vec3f(0))),clamp(${resultRead('result','coatWeight')},0.0,1.0)); }
    return value;
  }
`;});
        declarations+='  return fallback;\n}\n';
    }
    if(sharedSite) {
        const interpreted = interpreter ? `  if(id < 0) {
    ${programHeader('id')}
    var start = (mx_program + 1) * ${LANES}; var count = i32(mx_header.x)${sharedOpacity ? ' + i32(mx_header.y)' : ''};
    if(emission) { start += i32(mx_header.x) + i32(mx_header.y); count = i32(mx_header.z); }
    if(count > 0) { mx_run(start, count, base + 2, MXContext(uv, uv1, position, instanceIndex, normal, tangent, bitangent), ${sharedOpacity ? 'select(i32(mx_header.x), -1, emission), ' : ''}&result); *emits = emission; }
  }
` : '';
        const specialized = structures.map((g, i) => `  if(id == ${i + 1}) { result = ${evaluator(i)}(base + 2, uv, uv1, position, normal, tangent, bitangent, ${transform(i,'instanceIndex')}, result); *emits = ${emission.some(field => hasTerminal(g, field)) ? 'emission' : 'false'}; }\n`).join('');
        const frame = frames ? `normalize((*si).geometryTangent); var bitangent = normalize((*si).geometryBitangent);` : `${v(3)}(1.0,0.0,0.0); var bitangent = ${v(3)}(0.0,1.0,0.0);`;
        declarations += `const MX_NEE_MAX = 16u;
var<private> mx_nee_emission: array<vec4f, 16>;
var<private> mx_nee_rnd: array<vec4f, 16>;
var<private> mx_nee_bounce: u32 = 0xffffffffu;
var<private> mx_nee_candidate: u32 = 0xffffffffu;
fn mx_evaluate(materialIndex:i32,emission:bool,uv:vec2f,uv1:vec2f,position:vec3f,instanceIndex:i32,normal:vec3f,tangent:vec3f,bitangent:vec3f,initial:MXResult,emits:ptr<function,bool>) -> MXResult {
  let data = materialsBuffer[materialIndex];
  let id = i32(data._padding1); let base = i32(data._padding2);
  var result = initial;${sharedOpacity ? `\n  ${resultWrite('result','opacity','data.alpha')}` : ''}
  *emits = false;
${interpreted}${specialized}  return result;
}
// The integrator's single graph site: the NEE candidates' emission at \`bounce\`, then
// the surface and its material load. A light point depends only on the light table and its random numbers,
// so it is known before the vertex is shaded. A runtime pass count keeps one inlined
// mx_evaluate. Candidates refresh on a new query or a different bounce; \`nee\` is
// false where the vertex is never shaded (a miss, the final query).
fn mx_vertex(query:bool,ma:ptr<function,OpenPbrResolvedMaterial>,si:ptr<function,SurfaceInteraction>,bounce:u32,nee:bool) {
  let refresh = nee && (query || mx_nee_bounce != bounce);
  let candidates = neeCandidateCount();
  let count = select(0u, min(candidates, MX_NEE_MAX), refresh);
  let savedBounce = samplingBounce;
  samplingBounce = bounce;
  let passes = count + select(0u, 1u, query);
  for(var step = 0u; step < passes; step++) {
    let surface = step == count;
    var materialIndex = (*si).materialIndex; var uv = (*si).uv; var uv1 = (*si).uv1;
    var position = (*si).position; var instanceIndex = (*si).instanceIndex;
    var normal = (*si).vertexNormal; var tangent = ${frame}
    var initial: MXResult;
    if(!surface) {
      let rnd = vec3f(sample2D(lightDim(step, 1u)), sample1D(lightDim(step, 0u)));
      mx_nee_rnd[step] = vec4f(rnd, 0.0);
      mx_nee_emission[step] = vec4f(0.0);
      var point: NeeGraphPoint;
      if(!neeGraphPoint(rnd, step, candidates, &point)) { continue; }
      let data = materialsBuffer[point.materialIndex];
      if(i32(data._padding1) == 0) { continue; }
      materialIndex = point.materialIndex; uv = point.uv; uv1 = point.uv1;
      position = point.position; instanceIndex = point.instanceIndex;
      normal = point.normal; tangent = vec3f(1.0,0.0,0.0); bitangent = vec3f(0.0,1.0,0.0);
      let base = i32(data._padding2);
      var coatWeight = data.coatWeight;
      if(USE_COAT_WEIGHT_MAPS && data.coatWeightMapIndex>=0.0) { let index=i32(data.coatWeightMapIndex); coatWeight*=sampleMap(index,getMapUvSet(index,uv,uv1)).r; }
      ${resultWrite('initial','emissionColor','mx_parameter(base,0).rgb')} ${resultWrite('initial','emissionLuminance','mx_parameter(base,1).x')}
      ${resultWrite('initial','coatWeight','coatWeight')} ${resultWrite('initial','coatColor','data.coatColor')}
    }
    var emits = false;
    let result = mx_evaluate(materialIndex, !surface, uv, uv1, position, instanceIndex, normal, tangent, bitangent, initial, &emits);
    // The material load consumes the result in this iteration: no MXResult crosses
    // the loop in memory.
    if(surface) { (*si).normal = getMaterialPrecomputed(ma, materialIndex, uv, uv1, instanceIndex, (*si).vertexColor, ${coatNormal ? 'si' : '*si'}, result); }
    else if(emits) {
      var value = ${resultRead('result','emissionColor')} * ${resultRead('result','emissionLuminance')};
      if(materialsBuffer[materialIndex].matType == 0.0) { value *= mix(vec3f(1.0), sqrt(max(${resultRead('result','coatColor')}, vec3f(0.0))), clamp(${resultRead('result','coatWeight')}, 0.0, 1.0)); }
      mx_nee_emission[step] = vec4f(value, f32(materialIndex + 1));
    }
  }
  if(refresh) { mx_nee_bounce = bounce; }
  samplingBounce = savedBounce;
}
// Graph emission of the current NEE candidate; non-graph materials keep \`fallback\`.
fn mx_nee_lookup(materialIndex:i32,fallback:vec3f) -> vec3f {
  if(mx_nee_candidate < MX_NEE_MAX && mx_nee_bounce == samplingBounce) {
    let e = mx_nee_emission[mx_nee_candidate];
    if(i32(e.w) == materialIndex + 1) { return e.xyz; }
  }
  return fallback;
}
// The random sampling mode draws sequentially, so NEE reuses the site's draws.
fn mx_nee_random(candidate:u32) -> vec3f {
  if(SAMPLING_PATTERN == 2 && candidate < MX_NEE_MAX && mx_nee_bounce == samplingBounce) { return mx_nee_rnd[candidate].xyz; }
  return vec3f(sample2D(lightDim(candidate, 1u)), sample1D(lightDim(candidate, 0u)));
}
`;
    }
    const hooks: MaterialShaderHooks = {environment, graph: {declarations, evaluate: body, opacity, coatNormal, emission:lightEmission, ...(interpreter || programOffset !== undefined ? {interpreter: true} : {}), ...(sharedSite ? {precomputed: surfaceBody(true)} : {}),
        ...(sharedOpacity ? {precomputedOpacity: structures.some(g => hasTerminal(g, 'opacity')) ?
            `select(mx_opacity(materialIndex,uv,uv1,mx_si.position,instanceIndex,matData.alpha,false), clamp(${resultRead('mx_pre','opacity')},0.0,1.0), i32(matData._padding1) < 0)` :
            `clamp(${resultRead('mx_pre','opacity')},0.0,1.0)`} : {})}};
    if (directGraph) hooks.directGraph = true;
    if (useQueue) hooks.deferred = deferredModule(graphId(programOffset) + parameter + matrix(true) + matrix(false) +
        record + graphMath(extended && !deferredIds.length ? 'sharedHash' : perlin, structures, interpreter?.families) + surfaceRunner, functions, deferredIds, bit, LANES, structures, {interpreted: !!interpreter, direct: !!directGraph, frames});
    return hooks;
}

/** Pure MaterialX helpers shared by surface rendering and UV height baking. */
function worldShader(world: GraphIR[]) {
    let source = '';
    for (let i = 0; i < world.length; i++) {
        const g = world[i];
        if (hasCategory(g, ['image','tiledimage','gltf_image','gltf_colorimage','gltf_normalmap','normalmap','normal','tangent','bitangent','texcoord']))
            throw Error('Environment graphs require procedural direction inputs');
        for (let j = 0; j < g.inputs.length; j += 5)
            if (g.inputs[j+2] === GraphSource.Geometry && graphGeometry[g.inputs[j+3]] !== 'objectPosition')
                throw Error('Only position is available in environment graphs');
        source += generateGraphIR(g, i ? 'mx_camera' : 'mx_world', true).source;
    }
    if (world.length === 1) source += 'fn mx_camera(d:vec3f) -> vec3f { return mx_world(d); }\n';
    return source;
}
export function graphMathShaderIR(structures:readonly GraphIR[], all = false, extra?: {noise: boolean; hsv: boolean; rotate3d: boolean}, vectorCells = false, perlin: PerlinMode = 'nested') {
    let declarations=`fn mx_rotate(p: vec2f, degrees: f32) -> vec2f { let a=degrees*0.017453292519943295; return vec2f(cos(a)*p.x-sin(a)*p.y,sin(a)*p.x+cos(a)*p.y); }
fn mx_place2d(uv:vec2f,pivot:vec2f,scale:vec2f,angle:f32,offset:vec2f,order:f32) -> vec2f {
  if(order<0.5) { return mx_rotate((uv-pivot)/scale,angle)-offset+pivot; }
  return mx_rotate(uv-pivot-offset,angle)/scale+pivot;
}
fn mx_normalmap(value:vec3f,scale:vec2f,n:vec3f,t:vec3f,b:vec3f) -> vec3f {
  var d=value*2.0-1.0; if(dot(value,value)==0.0){d=vec3f(0.0,0.0,1.0);}
  return normalize(t*d.x*scale.x+b*d.y*scale.y+n*d.z);
}
`;
    // HSV thresholds follow MaterialX 1.39.4's OSL-derived operators. See
    // LICENSES/MaterialX-OSL-BSD-3-Clause.txt and THIRD_PARTY_NOTICES.md.
    if (all || extra?.hsv || structures.some(g => hasCategory(g, ['rgbtohsv','hsvtorgb','hsvadjust']))) {
        declarations += `fn mx_hsvtorgb(value:vec3f) -> vec3f {
  if(value.y<0.0001){return vec3f(value.z);}
  let h=fract(value.x)*6.0;
  let wave=abs((vec3f(h)+vec3f(0.0,4.0,2.0))-6.0*floor((vec3f(h)+vec3f(0.0,4.0,2.0))/6.0)-3.0)-1.0;
  return value.z*mix(vec3f(1.0),clamp(wave,vec3f(0.0),vec3f(1.0)),vec3f(value.y));
}
fn mx_rgbtohsv(value:vec3f) -> vec3f {
  let high=max(value.x,max(value.y,value.z));let low=min(value.x,min(value.y,value.z));let delta=high-low;
  var saturation=0.0;if(high>0.0){saturation=delta/high;}if(saturation<=0.0){return vec3f(0.0,saturation,high);}
  var hue=(value.y-value.z)/delta;
  if(value.x<high){if(value.y>=high){hue=2.0+(value.z-value.x)/delta;}else{hue=4.0+(value.x-value.y)/delta;}}
  hue/=6.0;if(hue<0.0){hue+=1.0;}return vec3f(hue,saturation,high);
}
`;
    }
    if(all || extra?.noise || structures.some(g=>hasCategory(g, ['noise2d','noise3d','fractal3d','cellnoise2d','cellnoise3d','worleynoise2d','worleynoise3d']))) declarations += noiseShader(vectorCells, perlin);
    if(all || extra?.rotate3d || structures.some(g => hasCategory(g, ['rotate3d']))) {
        declarations += `fn mx_rotate3d(p:vec3f,degrees:f32,axis:vec3f) -> vec3f {
  let n=normalize(axis);let a=degrees*0.017453292519943295;let c=cos(a);let s=sin(a);
  return p*c-cross(n,p)*s+n*dot(n,p)*(1.0-c);
}
`;
    }
    return declarations;
}
