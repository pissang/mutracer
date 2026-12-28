# Materials for landscapes, interiors and products

| Use | Function from `materials.mjs` | Offline | Cost or limit |
| --- | --- | --- | --- |
| Uniform color, glass or metal | `finish(T, id)` | Yes | No texture generation |
| Detailed grain, weave or veining | `await surface(T, load, id)` | Yes | Load a MaterialX graph in shot setup |
| Repeatable bark, terrain or paper | `textured(T, id, options)` | Yes | Three generated maps, about 0.75 MiB at 256² |
| Photographed wear and relief | `await scanned(T, load, id, options)` | With local files | Three maps, about 12 MiB at 1K |

Run `npx @meimu/mutracer-node init shot`, enter the new directory and run
`npm install`. Keep `materials/` beside `materials.mjs`. To compare samples run

```sh
npx --no-install mutracer-node still materials/swatches.mjs --set collection=textured-forest --spp 16 -o forest.png
```

The collection prefix names the function. Pass the exact ID in its row,
for example `finish(T,'carpaint')` or `await surface(T,load,'car-paint')`.
The tables list spheres left to right, top row first. The default `overview`
shows brushed, ceramic, cotton, plastic, glass and bottle above anodized-aluminum,
car-paint, denim, leather, marble and varnished-wood.

For a product, edit the [studio lens](../assets/studio/scene.mjs) finishes.
Preview the glass, brushed metal and brass separately with `--t 2`.
The [outdoor courtyard](../assets/studio/outdoor.mjs) pairs sandstone and
slate with `ripples` over dark gravel. Reduce water `strength` for a clearer reflection.

## Poly Haven PBR materials

Preserve good authored maps. For a close-up that needs real grain, pores or
weathering, search [Poly Haven textures](https://polyhaven.com/textures)
by material **and condition**, e.g. wet asphalt, worn leather or mossy rock.
Check the preview for scale, grain direction and baked shadows. Prefer a
single photographed set for all channels. Record its asset URL and
[CC0 license](https://polyhaven.com/license) with the shot.

1. Choose the ID from `https://polyhaven.com/a/<id>`. To search via the
   [API](https://polyhaven.com/our-api), filter `https://api.polyhaven.com/assets?t=textures`
   by name, categories or tags. Use a descriptive User-Agent such as
   `MuTracer (https://github.com/pissang/mutracer)` for scripted requests.
2. Check the project for existing files. For missing maps, fetch
   `https://api.polyhaven.com/files/<id>` and use the returned
   `[channel][resolution].jpg.url`. Start at `1k`, then use `2k` or `4k`
   if the final crop shows blur. Download only the selected channels into
   the editable shot folder. Check HTTP success, byte count against
   `.jpg.size` and image decoding before using the files.
3. For `scanned`, save the files below relative to `materials.mjs`.
   Keep existing project assets intact. The helper reads local files only.
   If a channel is unavailable, choose another set or bind the available
   maps explicitly and disclose the difference.

| API channel | Project file | Interpretation |
| --- | --- | --- |
| Diffuse | `materials/scans/<id>.jpg` | sRGB base color |
| nor_gl | `materials/scans/<id>_nor_gl.jpg` | Linear OpenGL tangent normal |
| Rough | `materials/scans/<id>_rough.jpg` | Linear roughness |
| Displacement | `materials/scans/<id>_disp.jpg` | Optional linear height for a dense mesh |

```js
import {scanned} from './materials.mjs';
// In async setup({THREE, load}), wrap 50 cm around a 2 m trunk.
// This bark covers about 1 m per tile.
const bark = await scanned(THREE, load, 'bark_brown_01', {repeat:[.5, 2]});
```

Use UV0. Divide the mapped width and height by the real tile dimensions
in the same units. Align grain with the object. The helper defaults to
one repeat per axis and normal `strength:1`. One 1K set takes about 12 MiB
decoded. Reuse it across meshes. For metal, bind a linear Metal map to
`metalnessMap` and set `metalness=1`. If using packed ARM instead, assign
the same linear texture to roughness (G) and metalness (B) with matching UVs.

Check a crop under grazing light. Look for repeated marks, inverted relief
and uniform highlights. For wet rock, darken the base slightly and lower
the roughness multiplier while retaining the map. Model silhouette relief
only where visible. If offline, report missing maps before substituting
a procedural material.

### Reproduce the woodland shot

The optional [woodland study](../assets/studio/examples/woodland.mjs) needs
ten local maps.
Prepare Diffuse, nor_gl and Rough for `rock_boulder_dry` (1.8 m),
`mossy_rock` (3 m) and `bark_brown_01` (1 m). The widths are approximate.
Add Displacement for `rock_boulder_dry` to shape the foreground stone.
Run these commands once in the project directory after preparing the maps.

```sh
node -e "const fs=require('node:fs'); fs.mkdirSync('examples',{recursive:true}); fs.copyFileSync('node_modules/@meimu/mutracer-node/skills/mutracer-render/assets/studio/examples/woodland.mjs','examples/woodland.mjs',fs.constants.COPYFILE_EXCL)"
npx --no-install mutracer-node still materials/swatches.mjs --set collection=scanned --spp 16 -o scans.png
npx --no-install mutracer-node still examples/woodland.mjs --spp 32 -o stream.png
```

## Procedural nature and everyday textures

Use `textured` in a Three.js scene, SDK project or shot module. It creates
a Physical material with color, roughness and tangent-space normal maps.
Use UV0. The [woodland shot](../assets/studio/examples/woodland.mjs) shows how to
wrap a trunk, bend a leaf, map a stone cap and place gravel under water.

| Collection | IDs | Placement |
| --- | --- | --- |
| textured-forest | bark, birch, leaf, autumn-leaf, moss, grass | Align trunks along V. Give each leaf a full UV island with the stem at (0.5, 0) and tip at (0.5, 1). |
| textured-terrain | soil, mud, gravel, granite, sandstone, slate | Use mud for damp patches and soil for dry paths. Keep sandstone and slate layers horizontal. |
| textured-elements | sand, snow, ice, ripples, dry-clay, basalt | Put a visible bed under a closed water volume. The ripple pattern is static. |
| textured-everyday | oak, walnut, linen, kraft, paper, plaster | Run wood grain along V. Try linen on upholstery and kraft on uncoated boxes. |

```js
import {textured} from './materials.mjs';
const bark = textured(THREE, 'bark', {repeat:[1,3], seed:17});
const moss = textured(THREE, 'moss', {size:512, strength:.65});
```

- `repeat` defaults to [1,1]. For a 30 cm panel with UVs spanning 0–1 and
  a 5 cm tile, use six repeats across. Leaves clamp to one tile. For ice
  and water, adjust attenuationDistance (default 1 scene unit) to the depth.
- `seed` defaults to 1. Change the integer between patches for variation.
  `strength` scales the normal effect from 0 (flat) through 1 (default) or higher.
- `size` is the tile width and height in pixels (32–2048, default 256).
  Start at 512 for close-ups. Each material uses about 0.75 MiB at 256
  or 3 MiB at 512 for the three raw maps. Create once and reuse across meshes.
  Model the silhouette of nearby grass, moss, cracks or waves separately.

## MaterialX for detailed surfaces

Use `await surface(THREE, load, id)` in shot setup. SDK frame callbacks
do not supply `load`. Share the result across instances with the same finish.

| Collection | IDs | Use |
| --- | --- | --- |
| surface-home | varnished-wood, cork, rattan, marble, terrazzo, zellige-tile, exposed-concrete, crackle-glaze | Furniture, kitchens and architecture |
| surface-fabric | denim, knit-wool, silk-satin, herringbone-tweed, tartan-velvet | Clothing and upholstery |
| surface-leather | leather, suede, woven-leather, quilted-leather, saddle-leather, crocodile | Grips, seats and luggage |
| surface-metal | anodized-aluminum, aircraft-aluminum, riveted-steel, galvanized-steel, hammered-copper, heat-tinted-titanium, perforated-metal, damascus-steel | Machinery, tools and cookware |
| surface-weathered | wet-asphalt, lichen, rain-glass, chipped-paint, weathered-steel, patina-bronze | Streets and aged props |
| surface-craft | abalone, agate, kintsugi, guilloche-enamel, stained-glass, candle-wax | Jewelry, ceramics and decorative glass |
| surface-decorative | car-paint, holo-glitter, dragon-scales | Specialty finishes and fantasy props |
| surface-tech | carbon-fiber, circuit-board, hex-plating | Electronics and composite panels |

## Parameter presets

Use `finish(THREE, id)` for quick variations without texture generation.
Use `--set collection=finish-glass` to judge refraction against a checkerboard.

| Collection | IDs |
| --- | --- |
| finish-basic | white, plastic, clay, rubber, ceramic, carpaint, pearl, glow |
| finish-metal | metal, chrome, gold, copper, brass, iron, brushed, anodized |
| finish-glass | glass, frosted, bottle, acrylic, diamond, water, honey, soap |
| finish-soft | skin, wax, jade, marble, milk, velvet, cotton, leather |

Keep authored GLB groups, maps and UVs. Clone shared materials before
local edits. Edit Three.js properties such as `color`, `opacity`, `sheen`
and `iridescence` directly. Preset colors are linear RGB. The `brushed`
finish uses OpenPBR anisotropy. For a Three.js `anisotropyMap`, start with
`metal` or delete `m.userData.mutracerOpenPBR.specularAnisotropy` first.

## Apply finishes to a GLB

Choose `finish` for a uniform leather or marble color and `surface` for
visible grain or veining. Inspect mesh names after loading.

```js
import {finish, surface} from './materials.mjs';
export async function setup({THREE, load}) {
  const scene = new THREE.Scene();
  scene.add((await load.gltf('./model.glb')).scene);
  const camera = new THREE.PerspectiveCamera(30, 1.5);
  camera.position.z = 2;
  const shell = finish(THREE, 'brushed');
  shell.userData.mutracerOpenPBR.specularAnisotropyRotation = Math.PI / 2;
  scene.getObjectByName('Shell').material = shell;
  scene.getObjectByName('Grip').material = await surface(THREE, load, 'leather');
  const top = new THREE.MeshStandardMaterial();
  top.userData.mutracerMaterialX = await load.materialX('./materials/varnished-wood.mtlx');
  scene.getObjectByName('Top').material = top;
  // Use the model’s own lighting or add a studio rig before returning.
  return {scene, camera};
}
export const output = {size:[960,640]};
export function frame() {}
```

Adapt the mesh names, lighting and framing to the model. Check that each
target is a single-material mesh. For arrays replace only the intended slot.
Recreate graph bindings for independent edits. A generic Three.js preview
can miss OpenPBR and graph effects, so inspect the rendered crop.

- **Scale** — Use UV0 for denim and edit `tiles` in the local MaterialX file.
  Align its weave and the brushed tangent with the part. Wood runs along
  object Y. Set `ring_density` per local unit.
- **Relief** — Use sRGB for albedo and linear data for normals and roughness
  (green channel). Check UV seams in grazing light. Flip normalScale.y for
  inverted green, then lower normal strength if the surface sparkles.
  Raise roughness for broader highlights. Check a moving crop for shimmer.
- **Glass** — Use closed walls with outward normals, an inner cavity and
  measurable thickness. Match attenuationDistance to the model units.
  Reserve thinWalled for a sheet. Check the transmitted background and rim.
- **Import errors** — Inspect the reported node and surface. Bake unsupported
  inputs to maps or choose a supported graph and disclose the change.
  Graph displacement is rejected. Use a separate displacementMap where
  supported or model silhouette relief. Never silently substitute plain paint.
