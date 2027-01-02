import type TextureState from '../../scene/TextureState.js';
export const slotSources = new WeakSet<object>();
export function slotTextureSources(textures: readonly TextureState[]) {
    const images = new Set(textures.filter(texture => slotSources.has(texture)).map(texture => texture.image));
    return (texture: TextureState) => images.has(texture.image) ? texture.image : texture;
}
