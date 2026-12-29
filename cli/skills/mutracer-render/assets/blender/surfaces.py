"""Blender surface inputs and native OpenPBR texture slots."""
from pathlib import Path
from urllib.parse import quote
import math
import os

import bpy
import numpy as np

import geometry

MAX_VOLUMES = 8

FIELDS = {
    "Base Color": ("baseColor", "map"),
    "Roughness": ("specularRoughness", "roughnessMap"),
    "Metallic": ("baseMetalness", "metalnessMap"),
    "Diffuse Roughness": ("baseDiffuseRoughness", None),
    "IOR": ("specularIor", None),
    "Specular IOR Level": ("specularWeight", None),
    "Specular Tint": ("specularColor", "specularColorMap"),
    "Anisotropic": ("specularAnisotropy", None),
    "Anisotropic Rotation": ("specularAnisotropyRotation", None),
    "Coat Weight": ("coatWeight", "coatWeightMap"),
    "Coat Roughness": ("coatRoughness", "coatRoughnessMap"),
    "Coat IOR": ("coatIor", None),
    "Coat Tint": ("coatColor", None),
    "Transmission Weight": ("transmissionWeight", "transmissionMap"),
    "Subsurface Weight": ("subsurfaceWeight", None),
    "Subsurface Scale": ("subsurfaceRadius", None),
    "Subsurface Radius": ("subsurfaceRadiusScale", None),
    "Subsurface Anisotropy": ("subsurfaceAnisotropy", None),
    "Sheen Weight": ("fuzzWeight", None),
    "Sheen Roughness": ("fuzzRoughness", None),
    "Sheen Tint": ("fuzzColor", "fuzzColorMap"),
    "Emission Color": ("emissionColor", "emissiveMap"),
    "Emission Strength": ("emissionLuminance", None),
    "Alpha": ("geometryOpacity", "alphaMap"),
    "Normal": (None, "normalMap"),
    "Coat Normal": (None, "coatNormalMap"),
    "Thin Wall": ("thinWalled", None),
    "Thin Film IOR": ("thinFilmIor", None),
    "Thin Film Thickness": ("thinFilmThickness", None),
}


def source(socket):
    return socket.links[0].from_node if socket and socket.is_linked else None


def output(mat):
    if mat and mat.use_nodes and mat.node_tree:
        return mat.node_tree.get_output_node("CYCLES")


def pixels(image, export):
    w, h = image.size
    data = np.empty(w * h * 4, np.float32)
    image.pixels.foreach_get(data)
    # Byte-backed images expose encoded samples even through the float pixels API.
    srgb = not image.is_float and image.colorspace_settings.name == "sRGB"
    return dict(file=export.asset("tex", data.tobytes(), ".f32rgba"), width=w, height=h,
                colorSpace="srgb" if srgb else "linear")


def image_map(node, export, *, encoded_only=False):
    img = node.image
    if not img:
        export.warn("MISSING_IMAGE_FILE", node.name, "No image assigned.")
        return
    path = Path(bpy.path.abspath(img.filepath, library=img.library))
    settings = dict(colorSpace="srgb" if img.colorspace_settings.name == "sRGB" else "linear", flipY=True)

    def relative(p):
        try:
            return quote(Path(os.path.relpath(p, export.root)).as_posix())
        except ValueError:
            return p.as_uri()

    if img.source == "TILED":
        if img.packed_file or "<UDIM>" not in str(path) or path.suffix.lower() not in (".png", ".jpg", ".jpeg"):
            export.warn("UDIM_BAKE", img.name, "Using Cycles for packed or non-PNG/JPEG UDIM tiles.")
            return
        tiles = []
        for tile in img.tiles:
            p = Path(str(path).replace("<UDIM>", str(tile.number)))
            if p.is_file() and 1001 <= tile.number <= 1100:
                tiles.append(dict(udim=tile.number, file=relative(p)))
            else:
                export.warn("MISSING_IMAGE_FILE", img.name, f"Missing or unsupported tile {tile.number}.")
        if tiles:
            return dict(tiles=tiles, **settings)
    elif img.source in ("MOVIE", "SEQUENCE"):
        export.warn("IMAGE_SEQUENCE", img.name, "Image sequence sampled by Cycles at each exported frame.")
        return
    else:
        suffix = path.suffix.lower()
        if not img.is_dirty and img.colorspace_settings.name in ("sRGB", "Non-Color"):
            if img.packed_file:
                # Packed files can be renamed or lose their original extension.
                data = bytes(img.packed_file.data)
                if data.startswith(bytes.fromhex("89504e470d0a1a0a")):
                    suffix = ".png"
                elif data.startswith(bytes.fromhex("ffd8ff")):
                    suffix = ".jpg"
                else:
                    suffix = None
                if suffix:
                    return dict(file=export.asset("tex", data, suffix), **settings)
            elif suffix in (".jpg", ".jpeg", ".png") and path.is_file():
                return dict(file=relative(path), **settings)
        if encoded_only:
            return
        if img.size[0]:
            return pixels(img, export)
    export.warn("MISSING_IMAGE_FILE", img.name, f"Cannot load {path}.", "Relink the original image.")


def direct(socket, export, params, slot):
    node = source(socket)
    if not node or not slot:
        return
    if node.type == "NORMAL_MAP" and slot in ("normalMap", "coatNormalMap"):
        if node.space != "TANGENT" or node.inputs["Strength"].is_linked or node.uv_map:
            return
        params[slot.replace("Map", "Scale")] = [node.inputs["Strength"].default_value] * 2
        socket = node.inputs["Color"]
        node = source(socket)
    if not node or node.type != "TEX_IMAGE" or node.projection != "FLAT" or node.extension == "CLIP":
        return
    if socket.links[0].from_socket.name != "Color":
        return
    if node.interpolation != "Linear":
        return
    vector = node.inputs["Vector"]
    coords = source(vector)
    options = {}
    if coords and coords.type == "MAPPING" and coords.vector_type == "POINT":
        if any(i.is_linked for i in list(coords.inputs)[1:]) or any(coords.inputs["Rotation"].default_value):
            return
        options.update(uvScale=list(coords.inputs["Scale"].default_value[:2]),
                       uvOffset=list(coords.inputs["Location"].default_value[:2]))
        vector = coords.inputs["Vector"]
        coords = source(vector)
        if not coords:
            return
    if coords and (coords.type != "TEX_COORD" or vector.links[0].from_socket.name != "UV"):
        return
    if node.image and slot not in ("map", "emissiveMap", "specularColorMap", "fuzzColorMap") and (
            node.image.colorspace_settings.name == "sRGB" or slot in ("alphaMap", "fuzzRoughnessMap")):
        return
    image = image_map(node, export)
    if image:
        wrap = {"EXTEND": "clamp-to-edge", "MIRROR": "mirrored-repeat"}.get(node.extension, "repeat")
        if slot in ("metalnessMap", "roughnessMap", "transmissionMap", "coatWeightMap", "coatRoughnessMap"):
            export.warn("SCALAR_IMAGE_CHANNEL", node.name, "Scalar maps assume grayscale RGB.",
                        "Force baking for non-grayscale input.")
        return dict(image, wrapS=wrap, wrapT=wrap, **options)


def transparent_mix(node):
    """Only white transparency is equivalent to reducing surface coverage."""
    if not node or node.type != "MIX_SHADER" or node.mute:
        return
    first, second = (source(s) for s in list(node.inputs)[-2:])
    if not first or not second or first.mute or second.mute:
        return
    bsdf, clear = (first, second) if first.type == "BSDF_PRINCIPLED" else (second, first)
    if bsdf.type == "BSDF_PRINCIPLED" and clear.type == "BSDF_TRANSPARENT":
        color = clear.inputs["Color"]
        if not color.is_linked and all(c == 1 for c in color.default_value[:3]):
            return bsdf


def preview_emitter(out, root, bsdf, item, export):
    """Approximate a constant emitter explicitly made invisible to shadow rays."""
    # The transparent branch must be selected only on shadow rays. Reject
    # masks, reversed branches and additional surface/volume effects.
    factor = root.inputs[0]
    node = source(factor)
    if (not node or node.type != "LIGHT_PATH" or node.mute
            or factor.links[0].from_socket.name != "Is Shadow Ray" or source(root.inputs[1]) != bsdf
            or any(link.is_muted or not link.is_valid for s in (*out.inputs, *root.inputs) for link in s.links)
            or any(s.is_linked for s in bsdf.inputs)
            or any(s.is_linked and s.name != "Surface" for s in out.inputs)):
        return False
    p = item["openPbr"]
    if (p.get("geometryOpacity") != 1 or not p.get("emissionLuminance") or not any(p["emissionColor"])
            or any(p.get(k) for k in ("shadowCatcher", "transmissionWeight", "subsurfaceWeight",
                                      "coatWeight", "fuzzWeight", "thinFilmWeight"))):
        return False
    # A single coverage mask would either hide the emitter or block the
    # enclosed light. A clear sheet retains emission but exposes its interior.
    p.update(thinWalled=True, baseMetalness=0, specularWeight=0, specularIor=1,
             specularRoughness=0, transmissionWeight=1, transmissionColor=[1, 1, 1])
    export.warn("PREVIEW_SHADOW_TRANSMISSION", item["name"],
                "A clear thin emitter passes light through. Reflections are lost and the interior may be visible.",
                "Omit --bake-preview for a single coverage mask on all rays.")
    return True


def material(mat, shadow, export):
    name = mat.name_full if mat else "Default"
    p = dict(doubleSided=True, shadowCatcher=shadow)
    maps = {}
    result = dict(name=name, tier=1, openPbr=p, maps=maps)
    out = output(mat)
    if not out:
        if mat:
            p.update(baseColor=list(mat.diffuse_color[:3]), specularRoughness=mat.roughness,
                     baseMetalness=mat.metallic)
        return result
    extensions(out, result, export)
    node = source(out.inputs["Surface"])
    covered = transparent_mix(node)
    if covered:
        node = covered
        p["alphaMode"] = "blend"
        result["tier"] = 3  # Resolve coverage together with any linked Alpha.
    if not node or node.type not in ("BSDF_PRINCIPLED", "EMISSION"):
        result["tier"] = 3
        return result
    if node.type == "EMISSION":
        p.update(baseWeight=0, specularWeight=0)
    factors = {"specularWeight": 2, "specularAnisotropyRotation": math.tau,
               "subsurfaceRadius": export.scale, "thinFilmThickness": .001}
    for socket in node.inputs:
        key = {"Color": "Emission Color", "Strength": "Emission Strength"}.get(socket.name, socket.name)
        field, slot = FIELDS.get(key, (None, None))
        if field:
            value = socket.default_value
            p[field] = list(value[:3]) if hasattr(value, "__len__") else value * factors.get(field, 1)
        if socket.is_linked:
            upstream = source(socket)
            if key == "Normal" and upstream.type == "BEVEL" and not any(i.is_linked for i in upstream.inputs):
                p["bevelSize"] = upstream.inputs["Radius"].default_value * export.scale
                export.warn("BEVEL_APPROXIMATION", name, "Native edge rounding replaces Cycles bevel shading.")
                continue
            image = direct(socket, export, p, slot)
            if image:
                maps[slot] = image
                if field:
                    p[field] = [1, 1, 1] if isinstance(p[field], list) else 1
            else:
                result["tier"] = 3
    if "thinWalled" in p:
        p["thinWalled"] = bool(p["thinWalled"])
    if p.get("thinFilmThickness"):
        p["thinFilmWeight"] = 1
    if p.get("subsurfaceWeight"):
        p["subsurfaceColor"] = p["baseColor"]
    return result


def medium(node, export):
    if node.type not in ("PRINCIPLED_VOLUME", "VOLUME_SCATTER", "VOLUME_ABSORPTION"):
        export.warn("UNSUPPORTED_VOLUME", node.name, "Unsupported volume closure omitted.")
        return
    if any(socket.is_linked and socket.name != "Density" for socket in node.inputs):
        export.warn("VOLUME_APPROXIMATION", node.name, "Only density supports linked inputs.")
    color = list(node.inputs["Color"].default_value[:3])
    socket = node.inputs["Density"]
    linked = source(socket)
    if linked and linked.type != "VALUE":
        density = None
    else:
        density = max(0, (linked.outputs[0] if linked else socket).default_value / export.scale)
    anisotropy = node.inputs.get("Anisotropy")
    return dict(color=[min(1, max(0, x)) for x in color], density=density,
                anisotropy=max(-.999, min(.999, anisotropy.default_value)) if anisotropy else 0)


def volume_only(obj, matrix, export, volumes):
    if len(obj.material_slots) != 1:
        return False
    out = output(obj.material_slots[0].material)
    if not out or source(out.inputs["Surface"]):
        return False
    node = source(out.inputs["Volume"])
    if not node:
        return False
    if len(volumes) >= MAX_VOLUMES:
        export.warn("VOLUME_LIMIT", obj.name, "More than eight volumes. Skipped this volume.")
        return True
    values = medium(node, export)
    if not values:
        return True
    bounds = geometry.rotate(np.array(obj.bound_box)) * export.scale
    lo, hi = bounds.min(axis=0), bounds.max(axis=0)
    if np.any(lo >= hi) or matrix.determinant() == 0:
        export.warn("EMPTY_VOLUME", obj.name, "Skipped volume with degenerate bounds.")
        return True
    shape = "box"
    if obj.type == "MESH" and len(obj.data.vertices) > 8:
        points = geometry.rotate(geometry.read(obj.data.vertices, "co", 3)) * export.scale
        radii = np.linalg.norm((2*points-lo-hi)/(hi-lo), axis=1)
        if np.allclose(radii, 1, atol=.03):
            shape = "ellipsoid"
    if node.type == "VOLUME_ABSORPTION":
        values["color"] = [0, 0, 0]
    export.warn("VOLUME_APPROXIMATION", obj.name, f"Using a {shape} without volume emission.")
    volume = dict(values, shape=shape, bounds=dict(min=lo.tolist(), max=hi.tolist()),
                  transform=geometry.transform(matrix, export.scale))
    if values["density"] is None:
        volume["density"] = 0
        export.volume_samples.append((obj.material_slots[0].material.original, matrix,
                                      np.array(obj.bound_box), volume))
    volumes.append(volume)
    return True


def extensions(out, result, export):
    p = result["openPbr"]
    volume = source(out.inputs["Volume"])
    if volume:
        values = medium(volume, export)
        if values and values["density"] is None:
            export.warn("UNSUPPORTED_VOLUME", result["name"], "Linked surface medium density omitted.")
        if values and values["density"]:
            p["transmissionDepth"] = 1 / values["density"]
            p["transmissionColor"] = [math.exp(c-1) for c in values["color"]]
            if volume.type != "VOLUME_ABSORPTION":
                p["transmissionScatter"] = values["color"]
                p["transmissionScatterAnisotropy"] = values["anisotropy"]
            export.warn("VOLUME_APPROXIMATION", result["name"], "Surface volume uses a uniform transmission medium.")
    disp = source(out.inputs["Displacement"])
    if disp:
        if disp.type == "DISPLACEMENT":
            gain = disp.inputs["Scale"].default_value * export.scale
            p.update(displacementScale=gain, displacementBias=-gain * disp.inputs["Midlevel"].default_value)
            spec = direct(disp.inputs["Height"], export, p, "displacementMap")
            if spec:
                result["maps"]["displacementMap"] = spec
            else:
                result["tier"] = 3
            export.warn("DISPLACEMENT_APPROXIMATION", result["name"],
                        "Scalar object-space displacement uses existing vertices and constant scale and midlevel.")
        else:
            export.warn("UNSUPPORTED_DISPLACEMENT", result["name"], "Only scalar Displacement is supported.")


def profile(data, result, export):
    if not getattr(data, "use_nodes", True) or not data.node_tree:
        return
    tree = data.node_tree
    if all(n.type in ("OUTPUT_LIGHT", "EMISSION") for n in tree.nodes):
        emit = next((n for n in tree.nodes if n.type == "EMISSION"), None)
        if emit:
            result["color"] = [c*k for c, k in zip(result["color"], emit.inputs["Color"].default_value)]
            result["intensity"] *= emit.inputs["Strength"].default_value
            return
    ies = next((n for n in tree.nodes if n.type == "TEX_IES" and n.outputs[0].is_linked), None)
    if ies and result["type"] == "spot":
        try:
            content = (ies.ies.as_string().encode() if ies.ies else
                       Path(bpy.path.abspath(ies.filepath, library=data.library)).read_bytes())
            result["iesFile"] = export.asset("ies", content, ".ies")
        except OSError as error:
            export.warn("MISSING_IES_FILE", data.name, str(error), "Relink the IES profile.")
    export.warn("LIGHT_NODES_APPROXIMATION", data.name,
                "Using lamp power and color. Only spot lights retain an IES profile.")
