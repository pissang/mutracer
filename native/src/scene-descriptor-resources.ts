import type Geometry from '../../src/scene/Geometry';
import type Texture from '../../src/scene/Texture';
export interface HostGeometry {
    model: number;
    id: number;
    vertices: number;
    indices: number;
    min: [
        number,
        number,
        number
    ];
    max: [
        number,
        number,
        number
    ];
    uv: boolean;
    uv1: boolean;
    tangent?: boolean;
    normal?: boolean;
    color?: boolean;
}
export interface HostTexture {
    model: number;
    id: number;
    storage: number;
    preview: {
        width: number;
        height: number;
        data: Uint8Array;
    };
}
export const hostGeometries = new WeakMap<Geometry, HostGeometry>();
export const hostTextures = new WeakMap<Texture, HostTexture>();
