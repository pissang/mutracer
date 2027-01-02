import {Camera, DirectionalLight, Engine, MaterialGraph, Mesh, OpenPBRMaterial, Render, createPlaneGeometry} from '../../src/main.js';
import {largeSurfaceGraph} from '../fixtures/largeSurfaceGraph.js';

// A long chain of additions keeps the ordinary noise op live without any
// fractal operands. Its inputs are runtime parameters, chosen so each of
// the width + 1 contributions is exactly 1/128.
function colorGraph(width: number, category: 'noise2d' | 'noise3d') {
    const graph = largeSurfaceGraph(width, 0, 720);
    graph.setNode({id: 'x0', category, type: 'float', inputs: {
        amplitude: {value: 0}, pivot: {value: 1 / 128},
    }});
    graph.setNode({id: 'rgb', category: 'combine3', type: 'color3', inputs: {
        in1: {connection: {node: 'sum' + (width - 1)}}, in2: {value: 0.25}, in3: {value: 0.75},
    }});
    graph.setNode({id: 'gain', category: 'multiply', type: 'color3', inputs: {
        in1: {connection: {node: 'rgb'}}, in2: {type: 'float', value: 0.5},
    }});
    graph.setTerminal({baseColor: {node: 'gain'}});
    return graph;
}

export async function checkDenseGraphs() {
    const engine = new Engine({backend: 'webgpu', canvas: document.createElement('canvas'), shaderPrefetch: 'off'});
    const camera = new Camera({projection: 'orthographic', left: -.45, right: .45, bottom: -.45, top: .45});
    camera.position = [0, 0, 3];
    engine.camera = camera;
    const material = new OpenPBRMaterial();
    engine.scene = {meshes: [new Mesh(createPlaneGeometry(1, 1, 'vertical'), material)], lights: [new DirectionalLight({intensity: 2})]};
    const render = new Render(engine, {width: 16, height: 16, bounces: 1, samplingPattern: 'sobol'});
    async function capture(graph: MaterialGraph) {
        material.graph = graph;
        engine.update();
        render.restart();
        await render.converge({samples: 1, timeoutMs: 15000});
        if (engine.getDiagnostics()?.materialGraphs?.status !== 'ready') throw Error('Graph failed to install');
        return (await render.readPixels('hdr')).data.slice();
    }
    try {
        await engine.init();
        for (const width of [3, 19, 33, 63]) {
            const actual = await capture(colorGraph(width, width < 32 ? 'noise2d' : 'noise3d'));
            const reference = await capture(new MaterialGraph({
                nodes: [{id: 'ref', category: 'constant', type: 'color3', inputs: {
                    value: {value: [(width + 1) / 256, 0.125, 0.375]},
                }}],
                terminal: {baseColor: {node: 'ref'}},
            }));
            if (!actual.some((x, i) => i % 4 === 0 && x > 0) || !actual.every((x, i) => x === reference[i])) {
                throw Error(`Dense graph width ${width} differs from constant color: ${actual.slice(0, 4)} vs ${reference.slice(0, 4)}`);
            }
        }
    } finally {
        render.dispose();
        engine.dispose();
    }
}
