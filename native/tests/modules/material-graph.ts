import {foldGraphTerminal} from '../../../src/renderer/materialGraph/fold.js';
import {validateGraphIR} from '../../../src/renderer/materialGraph/validate.js';
import rayTraceCompute, {type RayTraceShaderOptions} from '../../../src/renderer/wgsl/rayTrace.compute.js';
import {materialGraphShaderIR} from '../../../src/renderer/materialGraph/specialize.js';
import {MATERIAL_FLOAT_COUNT} from '../../../src/renderer/materialLayoutSchema.js';
import {buildGraphProgram, type GraphProgram} from '../../../src/renderer/materialGraph/interpreter.js';
import {appendGraphPrograms} from '../../../src/renderer/materialGraph/programs.js';
import {generateGraphIR} from '../../../src/renderer/materialGraph/generate.js';
import type {GraphIR} from '../../../src/renderer/materialGraph/ir.js';

/** Execute the shared IR emitter through the same byte ABI as other AOT contracts. */
export function materialGraphParameters(bytes: Uint8Array): Uint8Array {
    const request = JSON.parse(new TextDecoder().decode(bytes)) as {graph: GraphIR; name?: string; pack?: boolean; options?: RayTraceShaderOptions;fold?:boolean;validate?:boolean};
    if (request.pack) {
        const program = buildGraphProgram(request.graph).program!;
        const params = generateGraphIR(request.graph).parameters;
        const chunks: (number[] | Float32Array)[] = [[], []];
        for (let i = 0; i < params.length; i += 4) chunks.push(params.slice(i, i + 4));
        const programs = new Map<string, GraphProgram>();
        programs.set('test', program);
        const start = chunks.length;
        appendGraphPrograms(chunks, 0, programs, [[0, 'test', 0]]);
        const packed = new Float32Array((chunks.length - start) * MATERIAL_FLOAT_COUNT);
        for (let i = start; i < chunks.length; i++) packed.set(chunks[i], (i - start) * MATERIAL_FLOAT_COUNT);
        return new Uint8Array(packed.buffer);
    }
    if(request.validate)return new TextEncoder().encode(JSON.stringify(validateGraphIR(request.graph)));
    if(request.fold){const results=[];for(let i=0;i<request.graph.terminal.length/3;i++)results.push(foldGraphTerminal(request.graph,i));return new TextEncoder().encode(JSON.stringify(results));}
    if(request.options !== undefined) return new TextEncoder().encode(rayTraceCompute({...request.options, materialHooks: materialGraphShaderIR([request.graph], !!request.options.hasAnisotropyDirections || !!request.options.hasCoatNormals)}));
    return new TextEncoder().encode(JSON.stringify(generateGraphIR(request.graph, request.name??'mx_eval')));
}
