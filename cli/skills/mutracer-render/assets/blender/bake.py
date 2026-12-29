"""Bake evaluated mesh copies after the render dependency graph has been released."""
from contextlib import ExitStack, contextmanager
import tempfile
from pathlib import Path

import bpy
import numpy as np

import geometry
import preview
import reuse
import mtlx
import surfaces
from surfaces import FIELDS, output, pixels, source

MAX_MARGIN = 8
NORMAL_MAPS = {name: FIELDS[name][1] for name in ("Normal", "Coat Normal")}
FLOAT_MAPS = {*NORMAL_MAPS.values(), "emissiveMap", "displacementMap"}

# A closure mixture cannot generally be represented by one PBR lobe. Bake
# independently weighted parameters, retaining the original closure for normals.
DEFAULTS = {"Base Color": .8, "Roughness": .5, "Metallic": 0, "Alpha": 1,
            "Transmission Weight": 0, "Coat Weight": 0, "Coat Roughness": .03,
            "Emission Color": 0}


def channel(node, name):
    if node.type == "EMISSION":
        return node.inputs["Color"] if name == "Emission Color" else None
    if name == "Base Color" and node.type != "BSDF_PRINCIPLED":
        return node.inputs.get("Color")
    return node.inputs.get(name)


def shader_nodes(node):
    if node and node.type in ("MIX_SHADER", "ADD_SHADER"):
        for socket in list(node.inputs)[-2:]:
            yield from shader_nodes(source(socket))
    elif node:
        yield node


def default(node, name):
    if node.type == "BSDF_TRANSPARENT" and name == "Alpha":
        return 0
    if node.type == "BSDF_GLASS" and name == "Transmission Weight":
        return 1
    if node.type == "EMISSION" and name == "Base Color":
        return 0
    return DEFAULTS[name]


def link_value(tree, socket, target, fallback):
    if socket and socket.is_linked:
        source_socket = socket.links[0].from_socket
        if target.type == "RGBA" and socket.type == "VALUE" and source_socket.type != "VALUE":
            scalar = tree.nodes.new("ShaderNodeMath")
            scalar.operation = "MULTIPLY"
            scalar.inputs[1].default_value = 1
            tree.links.new(source_socket, scalar.inputs[0])
            source_socket = scalar.outputs[0]
        tree.links.new(source_socket, target)
        return
    value = socket.default_value if socket else fallback
    if target.type == "RGBA" and not hasattr(value, "__len__"):
        value = [value, value, value, 1]
    target.default_value = value


def emission(tree, node, name):
    if node and node.type in ("MIX_SHADER", "ADD_SHADER"):
        mix = tree.nodes.new(node.bl_idname)
        if node.type == "MIX_SHADER":
            link_value(tree, node.inputs[0], mix.inputs[0], 0)
        for i in (-2, -1):
            child = emission(tree, source(node.inputs[i]), name)
            tree.links.new(child, mix.inputs[i])
        return mix.outputs[0]
    emit = tree.nodes.new("ShaderNodeEmission")
    if node:
        link_value(tree, channel(node, name), emit.inputs[0], default(node, name))
        if name == "Emission Color":
            strength = "Strength" if node.type == "EMISSION" else "Emission Strength"
            link_value(tree, node.inputs.get(strength), emit.inputs[1], 0)
    else:
        emit.inputs[0].default_value = (0, 0, 0, 1)
    return emit.outputs[0]


def shared_color(root):
    leaves = [root]
    if root.type == "MIX_SHADER":
        leaves = [source(s) for s in list(root.inputs)[-2:]]
    if not all(n and not n.mute and n.type in ("BSDF_PRINCIPLED", "BSDF_DIFFUSE", "BSDF_TRANSLUCENT") for n in leaves):
        return None
    sockets = [channel(n, "Base Color") for n in leaves]
    if not all(s and s.is_linked and not s.links[0].is_muted and s.links[0].is_valid for s in sockets):
        return None
    out = sockets[0].links[0].from_socket
    if any(s.links[0].from_socket != out for s in sockets):
        return None
    return sockets[0]


def vertex_input(mesh, socket, item, export):
    out = socket.links[0].from_socket
    node = out.node
    if node.mute:
        return False
    if node.type == "VERTEX_COLOR" and out.name == "Color":
        layer = mesh.color_attributes.get(node.layer_name) if node.layer_name else mesh.color_attributes.active_color
        if not layer:
            export.warn("MISSING_VERTEX_COLOR", mesh.name, f"Missing color attribute {node.layer_name}.")
            return False
        item["vertexColor"] = node.layer_name
    elif node.type == "ATTRIBUTE" and node.attribute_type == "GEOMETRY":
        layer = mesh.attributes.get(node.attribute_name)
        if not layer or layer.domain not in ("POINT", "CORNER"):
            return False
        if not (layer.data_type == "FLOAT" and out.type in ("RGBA", "VALUE")
                or layer.data_type in ("FLOAT_COLOR", "BYTE_COLOR") and out.type == "RGBA"):
            return False
        item["attribute"] = layer.name
    elif node.type in ("MIX_RGB", "MIX") and out.type == "RGBA" and node.blend_type == "MIX":
        inputs = [i for i in node.inputs if i.enabled]
        if len(inputs) != 3:
            return False
        factor, low, high = inputs
        if (low.is_linked or high.is_linked or getattr(node, "use_alpha", False)
                or not factor.is_linked or source(factor).type != "NEW_GEOMETRY"
                or factor.links[0].from_socket.name != "Random Per Island"):
            return False
        colors = np.array([low.default_value[:3], high.default_value[:3]])
        if getattr(node, "use_clamp", False) or getattr(node, "clamp_result", False):
            if np.any((colors < 0) | (colors > 1)):
                return False
        item["islandMix"] = colors.tolist()
        export.warn("ISLAND_COLOR_APPROXIMATION", item["name"],
                    "Connected islands use stable random colors. Cycles seeds differ.",
                    "Force baking to use Cycles colors.")
    else:
        return False
    item["openPbr"]["baseColor"] = [1, 1, 1]
    return True


def plan(mat, mesh, shadow, export, extent, *, attributes=True):
    item = surfaces.material(mat, shadow, export)
    out = output(mat)
    root = source(out.inputs["Surface"]) if out else None
    if not root:
        if item["tier"] == 3:
            export.warn("UNSUPPORTED_SURFACE", item["name"], "No active surface.")
            item["tier"] = 1
        return item
    covered = surfaces.transparent_mix(root)
    forced = export.args.bake_mode == "always" or item["name"] in export.args.force_bake_materials
    if covered:
        if (not forced and export.args.bake_preview and export.args.bake_mode == "auto"
                and surfaces.preview_emitter(out, root, covered, item, export)):
            item["tier"] = 1
            return item
        root = covered
    if forced:
        item.update(tier=3, maps={})
    elif item["tier"] == 1:
        return item
    kept = set()
    if not forced:
        color = shared_color(root)
        if color and vertex_input(mesh, color, item, export):
            kept.add("Base Color")
        if export.args.mtlx_mode == "auto":
            kept.update(mtlx.translate(mat, item, export, kept, extent, color, mesh if attributes else None))
            if item["tier"] == 2:
                return item
        # A coupled emission bake includes both color and strength.
        strength = root.inputs.get("Strength" if root.type == "EMISSION" else "Emission Strength")
        if strength and strength.is_linked:
            item["maps"].pop("emissiveMap", None)
        for name, (_, slot) in FIELDS.items():
            if slot in item["maps"] and name != "Normal":
                kept.add(name)
        if "bevelSize" in item["openPbr"]:
            kept.add("Normal")
    channels = list(bake_channels(mat, item, export, kept))
    if not forced and export.args.bake_mode in ("colors", "never"):
        channels = preview_channels(root, covered, mat, item, channels, export)
    if channels:
        item["bakes"] = channels
    elif not item.get("bakeCorners"):
        item["tier"] = 2 if "document" in item else 1
    return item


def preview_channels(root, covered, mat, item, channels, export):
    colors = export.args.bake_mode == "colors"
    maps, skipped = [], []
    for name, slot in channels:
        if colors and name == "Base Color":
            item["bakeCorners"] = True
            continue
        if colors and name == "Emission Color":
            maps.append((name, slot))
            continue
        skipped.append(name)
        if covered and name == "Roughness":
            roughness = preview_scalar(covered.inputs[name])
            if roughness is not None:
                item["openPbr"]["specularRoughness"] = min(1, max(0, roughness))
        if name == "Emission Color" or (name == "Base Color" and root.type == "MIX_SHADER"):
            item["openPbr"][FIELDS[name][0]] = list(mat.diffuse_color[:3])
    if skipped:
        export.warn("UNSUPPORTED_SURFACE", item["name"],
                    "Preview uses fallback values for " + ", ".join(skipped) + ".")
    return maps


def preview_scalar(socket, depth=0):
    """Nominal camera-ray value for preview fallbacks only."""
    node = source(socket)
    if not node:
        return socket.default_value
    if node.mute or depth >= 8:
        return None
    port = socket.links[0].from_socket
    if node.type == "VALUE":
        return port.default_value
    if node.type == "LIGHT_PATH" and port.name == "Is Shadow Ray":
        return 0
    if node.type == "TEX_NOISE" and port.type == "VALUE" and getattr(node, "normalize", True):
        return .5
    if node.type == "VALTORGB":
        fac = preview_scalar(node.inputs[0], depth+1)
        if fac is not None:
            r, g, b, a = node.color_ramp.evaluate(fac)
            return a if port.type == "VALUE" else .2126*r + .7152*g + .0722*b
    if node.type == "MATH" and node.operation in ("MAXIMUM", "MINIMUM"):
        a, b = (preview_scalar(s, depth+1) for s in node.inputs[:2])
        if a is not None and b is not None:
            value = max(a, b) if node.operation == "MAXIMUM" else min(a, b)
            return min(1, max(0, value)) if node.use_clamp else value


def coverage_inputs(root, bsdf, item, export):
    factor = root.inputs[0]
    alpha = bsdf.inputs["Alpha"]
    varying = factor.is_linked or alpha.is_linked
    if varying:
        export.warn("TRANSPARENT_MIX_APPROXIMATION", item["name"],
                    "Coverage is fixed across ray types. Without baking, linked masks use nominal values.")
        if export.args.bake_mode not in ("colors", "never"):
            return True
    weight = preview_scalar(factor)
    weight = .5 if weight is None else min(1, max(0, weight))
    if source(root.inputs[1]) == bsdf:
        weight = 1-weight
    opacity = preview_scalar(alpha)
    item["openPbr"]["geometryOpacity"] = weight * (1 if opacity is None else min(1, max(0, opacity)))
    return varying


def bake_channels(mat, item, export, kept):
    root = source(output(mat).inputs["Surface"])
    covered = surfaces.transparent_mix(root)
    leaves = [covered] if covered else list(shader_nodes(root))
    mixed = len(leaves) > 1
    if root.type == "BSDF_DIFFUSE":
        item["openPbr"]["specularWeight"] = 0
    if not leaves or any(n.type not in ("BSDF_PRINCIPLED", "BSDF_DIFFUSE", "EMISSION",
                                        "BSDF_GLASS", "BSDF_TRANSPARENT") for n in leaves):
        export.warn("UNSUPPORTED_CLOSURE", item["name"], "Unknown shader inputs use PBR defaults.")
    if mixed:
        export.warn("MIX_APPROXIMATION", item["name"], "Weighted inputs approximate multiple BSDF lobes.")
    factor = None
    if (root.type == "MIX_SHADER" and not root.inputs[0].is_linked and len(leaves) == 2
            and all(source(s) in leaves for s in list(root.inputs)[-2:])):
        factor = min(1, max(0, root.inputs[0].default_value))
    coats = [n.inputs.get("Coat Weight") for n in leaves]
    for name in DEFAULTS:
        if covered and name == "Alpha":
            if coverage_inputs(root, covered, item, export):
                yield name, "alphaMap"
            continue
        if name in kept or (name == "Coat Roughness" and not any(
                s and (s.is_linked or s.default_value) for s in coats)):
            continue
        values = []
        for node in leaves:
            socket = channel(node, name)
            if socket and socket.is_linked:
                values.append(None)
            else:
                v = socket.default_value if socket else default(node, name)
                values.append(list(v[:3]) if hasattr(v, "__len__") else v)
        field, slot = FIELDS[name]
        if name == "Emission Color":
            strengths = [n.inputs.get("Strength" if n.type == "EMISSION" else "Emission Strength") for n in leaves]
            if not any(s and (s.is_linked or s.default_value) for s in strengths):
                continue
            if (factor is not None and None not in values and not any(s and s.is_linked for s in strengths)
                    and export.preview and export.args.mtlx_mode == "auto" and export.args.bake_mode == "auto"
                    and mat.name_full not in export.args.force_bake_materials):
                # Mix radiance, not color and intensity independently.
                values = [(np.asarray(color)*(strength.default_value if strength else 0)).tolist()
                          for color, strength in zip(values, strengths)]
                item["openPbr"]["emissionLuminance"] = 1
            elif mixed or any(s and s.is_linked for s in strengths):
                values.append(None)
        if factor is not None and len(values) == 2 and None not in values:
            a, b = values
            values = [((1-factor)*np.asarray(a) + factor*np.asarray(b)).tolist()]
        if None in values or mixed and any(v != values[0] for v in values):
            yield name, slot
        elif values:
            v = values[0]
            if name.endswith("Color") and not isinstance(v, list):
                v = [v]*3
            item["openPbr"][field] = v
    disp = source(output(mat).inputs["Displacement"])
    if disp and disp.type == "DISPLACEMENT" and "displacementMap" not in item["maps"]:
        yield "Height", "displacementMap"
    if "Normal" not in kept and any(source(n.inputs.get("Normal")) for n in leaves):
        item["openPbr"].pop("bevelSize", None)
        yield "Normal", NORMAL_MAPS["Normal"]
    shader = covered or root
    if ("Coat Normal" not in kept and shader.type == "BSDF_PRINCIPLED"
            and source(shader.inputs.get("Coat Normal"))):
        kept.add("Coat Normal")
        yield "Coat Normal", NORMAL_MAPS["Coat Normal"]
    for n in leaves:
        for socket in n.inputs:
            if (socket.is_linked and socket.name not in kept
                    and socket.name not in (*DEFAULTS, "Normal", "Emission Strength", "Color", "Strength")):
                export.warn("UNBAKED_INPUT", item["name"], f"{socket.name} uses its constant value.")


def save_image(img, slot, export):
    if slot in FLOAT_MAPS:
        return pixels(img, export)
    color = slot == "map"
    with tempfile.TemporaryDirectory() as temp:
        path = Path(temp) / "bake.png"
        img.file_format = "PNG"
        img.filepath_raw = str(path)
        img.save()
        return dict(file=export.asset("tex", path.read_bytes(), ".png"),
                    flipY=True, colorSpace="srgb" if color else "linear")


def pixel_bytes(slot):
    return 16 if slot in FLOAT_MAPS else 4


def slot_bytes(items):
    return sum(pixel_bytes(slot) for item in items for _, slot in item.get("bakes", []))


def coverage(mesh, uv):
    loops = geometry.read(mesh.loop_triangles, "loops", 3, np.int32)
    coords = geometry.read(mesh.uv_layers[uv].uv, "vector", 2)
    a, b, c = coords[loops].transpose(1, 0, 2)
    u, v = b-a, c-a
    areas = np.abs(u[:, 0]*v[:, 1] - u[:, 1]*v[:, 0])
    return float(areas.sum()/2), np.count_nonzero(areas)


def margin(size, area, triangles, key, export):
    # A subpixel triangle can miss all sample centers. Keep the original
    # dilation on fragmented meshes to avoid opening holes in thin features.
    if area * size**2 < triangles:
        export.warn("LOW_BAKE_DENSITY", key, "Small UV islands can lose detail or go dark.",
                    "Increase --bake-res and check thin features.")
        return MAX_MARGIN
    return max(2, min(MAX_MARGIN, size // 64))


def needs_samples(tree):
    return any(node.type in ("AMBIENT_OCCLUSION", "BEVEL")
               or node.type == "GROUP" and node.node_tree and needs_samples(node.node_tree)
               for node in tree.nodes)


def footprints(mesh, uv, size, border, indices):
    # Conservative triangle rectangles. Keep a dilation and a bilinear tap
    # between slots. Rounding out on a coarser grid can only split more passes.
    grid = min(size, 1024)
    triangles = mesh.loop_triangles
    coords = geometry.read(mesh.uv_layers[uv].uv, "vector", 2)
    if not np.isfinite(coords).all() or coords.min() < 0 or coords.max() > 1:
        return
    loops = geometry.read(triangles, "loops", 3, np.int32)
    slots = geometry.read(triangles, "material_index", 1, np.int32).ravel()
    padding = (border + 1) / (2 * size)
    points = coords[loops]
    low = np.floor((points.min(axis=1)-padding)*grid).astype(np.int32).clip(0, grid)
    high = np.ceil((points.max(axis=1)+padding)*grid).astype(np.int32).clip(0, grid)
    for index in indices:
        mask = slots == index
        if not mask.any():
            continue
        x, y = low[mask].T
        right, top = high[mask].T
        # A 2D prefix sum fills every rectangle without walking individual pixels.
        area = np.zeros((grid+1, grid+1), np.int32)
        for a, b, sign in ((x, y, 1), (right, top, 1), (x, top, -1), (right, y, -1)):
            np.add.at(area, (a, b), sign)
        area.cumsum(0, out=area)
        area.cumsum(1, out=area)
        yield index, np.packbits(area > 0)


def passes(mesh, items, uv, size, border, generated):
    channels = {}
    for i, item in enumerate(items):
        for channel in item.pop("bakes", []):
            channels.setdefault(channel, []).append(i)
    candidates = {i for indices in channels.values() if len(indices) > 1 for i in indices}
    masks = dict(footprints(mesh, uv, size, border, sorted(candidates))) if generated and candidates else {}
    for (name, slot), indices in channels.items():
        groups = []
        for index in indices:
            mask = masks.get(index)
            for group, occupied in groups:
                if mask is not None and occupied is not None and not (occupied & mask).any():
                    group.append(index)
                    occupied |= mask
                    break
            else:
                groups.append(([index], None if mask is None else mask.copy()))
        for group, _ in groups:
            yield name, slot, group


@contextmanager
def target_channel(mat, name):
    tree = mat.node_tree
    surface = output(mat).inputs["Surface"]
    original = surface.links[0].from_socket
    # Mix coverage once in Alpha. Averaging the other inputs with defaults
    # would attenuate transmission twice and corrupt tangent-space normals.
    shader = original.node
    if name != "Alpha":
        shader = surfaces.transparent_mix(shader) or shader
    opacity = []
    try:
        if (name in NORMAL_MAPS and shader.type == "BSDF_PRINCIPLED"
                and source(shader.inputs.get("Coat Normal"))):
            # Isolate the requested lobe so Cycles cannot blend the two normals.
            diffuse = tree.nodes.new("ShaderNodeBsdfDiffuse")
            tree.links.new(shader.inputs[name].links[0].from_socket, diffuse.inputs["Normal"])
            tree.links.new(diffuse.outputs[0], surface)
        elif name == "Normal":
            # Cycles weights the normal by opacity. A transparent texel can
            # otherwise encode a zero vector even on a smooth surface.
            if shader != original.node:
                tree.links.new(shader.outputs[0], surface)
            for node in shader_nodes(shader):
                alpha = node.inputs.get("Alpha")
                if node.type == "BSDF_PRINCIPLED" and alpha:
                    link = alpha.links[0] if alpha.is_linked else None
                    opacity.append((alpha, alpha.default_value, link.from_socket if link else None))
                    if link:
                        tree.links.remove(link)
                    alpha.default_value = 1
        elif name == "Height":
            disp = source(output(mat).inputs["Displacement"])
            emit = tree.nodes.new("ShaderNodeEmission")
            link_value(tree, disp.inputs["Height"], emit.inputs[0], 0)
            tree.links.new(emit.outputs[0], surface)
        else:
            tree.links.new(emission(tree, shader, name), surface)
        yield
    finally:
        for alpha, value, socket in reversed(opacity):
            alpha.default_value = value
            if socket:
                tree.links.new(socket, alpha)
        tree.links.new(original, surface)


@contextmanager
def target_image(mat, name, img):
    image_node = mat.node_tree.nodes.active
    placeholder = image_node.image
    image_node.image = img
    try:
        with target_channel(mat, name):
            yield
    finally:
        image_node.image = placeholder


@contextmanager
def bake_scene(export, obj, local):
    # Avoid rebuilding the entire BVH for every local texture on large previews.
    # Occlusion and unknown shaders still see the original scene.
    source = export.scene
    if not local:
        yield source
        return
    scene = bpy.data.scenes.new("MuTracer local bake")
    try:
        scene.render.engine = "CYCLES"
        scene.cycles.device = source.cycles.device
        scene.unit_settings.scale_length = source.unit_settings.scale_length
        for axis in ("normal_r", "normal_g", "normal_b"):
            setattr(scene.render.bake, axis, getattr(source.render.bake, axis))
        scene.collection.objects.link(obj)
        layer = scene.view_layers[0]
        layer.update()
        layer.objects.active = obj
        obj.select_set(True, view_layer=layer)
        with bpy.context.temp_override(scene=scene, view_layer=layer, active_object=obj, object=obj,
                                       selected_objects=[obj], selected_editable_objects=[obj]):
            yield scene
    finally:
        bpy.data.scenes.remove(scene)


def batches(mesh, keys, jobs, local_preview, size):
    # Cycles can write several active images in one call. Each slot must
    # have a single target. Bound extra image buffers to one 1024² map.
    channels = {}
    limit = max(1, 1024**2 // size**2) if local_preview else 1
    for key, (name, slot, group) in zip(keys, jobs):
        mats = [mesh.materials[i] for i in group]
        samples = 16 if any(needs_samples(m.node_tree) for m in mats) else 1
        local = local_preview and all(preview.fixed_shader(m.node_tree, local=True) for m in mats)
        channels.setdefault((local, name, slot, samples), []).append((key, group))
    for settings, entries in channels.items():
        for start in range(0, len(entries), limit):
            keys, groups = zip(*entries[start:start+limit])
            yield (settings, keys) if all(keys) else None, groups, settings


def bake_pass(mesh, uv, export, size, border, scene, groups, name, slot, samples):
    with ExitStack() as stack:
        scene.cycles.samples = samples
        images = []
        for group in groups:
            img = bpy.data.images.new("MuTracer", size, size, float_buffer=slot in FLOAT_MAPS,
                                      is_data=slot != "map", alpha=False)
            stack.callback(bpy.data.images.remove, img, do_unlink=False)
            images.append(img)
            for i in group:
                stack.enter_context(target_image(mesh.materials[i], name, img))
        result = bpy.ops.object.bake(type="NORMAL" if name in NORMAL_MAPS else "EMIT", margin=border,
                                     normal_space="TANGENT", uv_layer=uv, use_clear=True,
                                     use_selected_to_active=False, target="IMAGE_TEXTURES")
        if "FINISHED" not in result:
            raise RuntimeError(f"Cycles cancelled {name} bake")
        export.bake_passes += 1
        export.baked += len(images)
        return [save_image(img, slot, export) for img in images]


def apply_map(items, export, size, spec, name, slot, group):
    export.atlas_savings += len(group)-1
    export.bake_bytes += size*size*pixel_bytes(slot)
    export.resolutions[size] = export.resolutions.get(size, 0)+1
    if len(group) > 1:
        spec.update(wrapS="clamp-to-edge", wrapT="clamp-to-edge")
    for i in group:
        item = items[i]
        item["maps"][slot] = spec
        field = FIELDS.get(name, (None,))[0]
        if field:
            item["openPbr"][field] = [1, 1, 1] if name.endswith("Color") else 1
        if slot == "emissiveMap":
            item["openPbr"]["emissionLuminance"] = 1
        if name in NORMAL_MAPS:
            item["openPbr"][slot.replace("Map", "Scale")] = [1, 1]
        export.warn("BAKED_COMPLEX_MATERIAL", item["name"], "Baked on this mesh. View-dependent effects are fixed.",
                    "Check details and seams. Increase --bake-res if needed.")


def plan_uv(mesh, materials, items, export, key, extent):
    """Plan tangent-space bakes before reserving the preview pixel budget."""
    current = next((u for u in mesh.uv_layers if u.active_render), None)
    if not current:
        return None
    if export.args.keep_uv:
        coords = geometry.read(current.uv, "vector", 2)
        if np.isfinite(coords).all() and coords.min() >= 0 and coords.max() <= 1:
            export.warn("REUSED_UV", key, "Overlapping UVs can overwrite baked pixels.")
            return current.name
        export.warn("UV_OUT_OF_RANGE", key, "UVs extend outside the bake image.")
    if len(mesh.uv_layers) >= 8:
        export.warn("REUSED_UV", key, "No free UV layer. Check for overlapping islands.")
        return current.name
    for mat, item in zip(materials, items):
        if item["tier"] == 2 and item["document"].find("normalmap") is not None:
            item.pop("document")
            item["tier"] = 3
            kept = mtlx.translate(mat, item, export, set(), extent, None, mesh, rebake_normals=True)
            item["bakes"] = list(bake_channels(mat, item, export, kept))
        # Moving the texture coordinates to UV1 cannot move the UV0 tangent frame.
        for name, slot in NORMAL_MAPS.items():
            if item["maps"].pop(slot, None) is None:
                continue
            jobs = item.setdefault("bakes", [])
            if (name, slot) not in jobs:
                jobs.append((name, slot))
                item["tier"] = 3
                export.warn("NORMAL_UV_REBAKE", item["name"], f"Rebaking {name} for the new UV layout.",
                            "Use --keep-uv only for non-overlapping UVs in the unit square.")
        for spec in item["maps"].values():
            spec["uvChannel"] = 1
    return None


def unwrap(mesh, export, key, items):
    uv = mesh.uv_layers.new(name="MuTracerBakeUV")
    mesh.uv_layers.active = uv
    # A fresh unwrap on each frame would turn a simple bend into changing UV topology.
    corners = geometry.read(mesh.loops, "vertex_index", 1, np.int32)
    previous = export.bake_uv.get(key)
    if previous and np.array_equal(previous[0], corners):
        uv.uv.foreach_set("vector", previous[1].ravel())
        return uv.name
    # Keep a single layout over an animation, even when slots change.
    slots = {i for i, item in enumerate(items) if item.get("bakes")}
    partial = False
    if not export.args.frames and len(slots) < len(items):
        # Preserve continuous islands unless unused faces consume most of the atlas.
        indices = geometry.read(mesh.polygons, "material_index", 1, np.int32).ravel()
        area = geometry.read(mesh.polygons, "area", 1).ravel()
        partial = area[np.isin(indices, list(slots))].sum() < area.sum()/2
    if partial:
        # A newly created layer can contain full-size overlapping UVs.
        uv.uv.foreach_set("vector", np.zeros(len(mesh.loops)*2, np.float32))
    bpy.ops.object.mode_set(mode="EDIT")
    try:
        if partial:
            import bmesh
            bpy.ops.mesh.select_all(action="DESELECT")
            edit = bmesh.from_edit_mesh(mesh)
            for face in edit.faces:
                if face.material_index in slots:
                    face.select_set(True)
            bmesh.update_edit_mesh(mesh, loop_triangles=False, destructive=False)
        else:
            bpy.ops.mesh.select_all(action="SELECT")
        # SCALED margins grow with island count and can leave almost no
        # usable texels. Reserve one pixel per side at the target resolution.
        gap = min(.01, 1/export.args.bake_res)
        bpy.ops.uv.smart_project(angle_limit=1.15, margin_method="FRACTION", island_margin=gap)
    finally:
        bpy.ops.object.mode_set(mode="OBJECT")
    layer = mesh.uv_layers.active
    if export.args.frames:
        export.bake_uv[key] = corners, geometry.read(layer.uv, "vector", 2)
    return layer.name


@contextmanager
def object_mode():
    # Leave edit mode before capturing evaluated geometry. Restore multi-object
    # selections only after all temporary objects have been unlinked.
    layer = bpy.context.view_layer
    active = layer.objects.active
    mode = active.mode if active else "OBJECT"
    selected = list(bpy.context.selected_objects)
    if mode != "OBJECT":
        bpy.ops.object.mode_set(mode="OBJECT")
    try:
        yield
    finally:
        bpy.ops.object.select_all(action="DESELECT")
        for obj in selected:
            obj.select_set(True)
        layer.objects.active = active
        if mode != "OBJECT":
            bpy.ops.object.mode_set(mode=mode)


def prepare_targets(mesh, placeholder):
    # Cycles checks the active image on every material, including idle slots.
    for mat in mesh.materials:
        if not mat.use_nodes:
            mat.use_nodes = True
        nodes = mat.node_tree.nodes
        image = nodes.new("ShaderNodeTexImage")
        image.image = placeholder
        nodes.active = image


def bake_maps(mesh, obj, items, key, export, placeholder, retained_uv):
    uv = retained_uv or unwrap(mesh, export, key, items)
    area, triangles = coverage(mesh, uv)
    size = export.args.bake_res
    if export.preview:
        size = export.preview.budget.allocate(key, export.preview.spans[key], area, slot_bytes(items))
        if size < export.args.bake_res:
            export.warn("PREVIEW_RESOLUTION", key, f"Reduced bake resolution to {size}.",
                        "Omit --bake-preview for full detail.")
    border = margin(size, area, triangles, key, export)
    jobs = list(passes(mesh, items, uv, size, border, retained_uv is None))
    if export.preview:
        cost = sum(pixel_bytes(slot) for _, slot, _ in jobs) * size**2
        export.preview.budget.charge(cost)
    mesh_key = reuse.mesh_digest(mesh, bake=True) if export.cache.enabled else None
    keys = export.cache.passes(obj, mesh_key, jobs, uv, size, border)
    local_preview = (export.preview and export.scene.render.bake.view_from == "ABOVE_SURFACE"
                     and not bpy.context.view_layer.material_override and not export.scene.cycles.shading_system)
    work = list(batches(mesh, keys, jobs, bool(local_preview), size))
    prepare_targets(mesh, placeholder)
    for local in (False, True):
        tasks = [(key, groups, settings) for key, groups, settings in work if settings[0] == local]
        if not tasks:
            continue
        with bake_scene(export, obj, local) as scene:
            for inputs, groups, (_, name, slot, samples) in tasks:
                specs = export.cache.compute("bake", inputs, lambda: bake_pass(
                    mesh, uv, export, size, border, scene, groups, name, slot, samples))
                for spec, group in zip(specs, groups):
                    apply_map(items, export, size, spec, name, slot, group)
    return uv, mesh_key


def bake_corners(mesh, items, export):
    """Evaluate all requested base colors in one pass without a UV atlas."""
    indices = [i for i, item in enumerate(items) if item.pop("bakeCorners", False)]
    if not indices:
        return
    attrs = mesh.color_attributes
    previous = attrs.active_color.name if attrs.active_color else None
    layer = attrs.new(name="MuTracer color", type="FLOAT_COLOR", domain="CORNER")
    attrs.active_color = layer
    mats = [mesh.materials[i] for i in indices]
    export.scene.cycles.samples = 16 if any(needs_samples(m.node_tree) for m in mats) else 1
    with ExitStack() as stack:
        for mat in mats:
            stack.enter_context(target_channel(mat, "Base Color"))
        result = bpy.ops.object.bake(type="EMIT", target="VERTEX_COLORS", use_selected_to_active=False)
        if "FINISHED" not in result:
            raise RuntimeError("Cycles cancelled vertex color bake")
    if previous is not None:
        attrs.active_color = attrs[previous]
    export.corner_bakes += 1
    for i in indices:
        items[i]["vertexColor"] = layer.name
        items[i]["openPbr"]["baseColor"] = [1, 1, 1]
        export.warn("VERTEX_COLOR_APPROXIMATION", items[i]["name"],
                    "Base color is interpolated between face corners. Fine detail can be lost.",
                    "Use a texture bake for close-ups or large faces.")


def finish(export, task):
    mesh, original, matrix, bindings, items, retained_uv, target = task
    # Clearing mesh.materials resets every polygon's material_index to zero.
    for index, mat in enumerate(bindings):
        mesh.materials[index] = mat.copy() if mat else bpy.data.materials.new("Empty slot")
    obj = bpy.data.objects.new("Bake", mesh)
    obj.matrix_world = matrix
    export.scene.collection.objects.link(obj)
    layer = bpy.context.view_layer
    hidden = original.hide_render
    placeholder = bpy.data.images.new("Unused bake target", 1, 1)
    try:
        # Keep other occluders for AO, but never trace against the coincident source.
        original.hide_render = True
        layer.update()
        bpy.ops.object.select_all(action="DESELECT")
        layer.objects.active = obj
        obj.select_set(True)
        with bpy.context.temp_override(active_object=obj, object=obj, selected_objects=[obj],
                                       selected_editable_objects=[obj]):
            bake_corners(mesh, items, export)
            uv, mesh_key = None, None
            if any(item.get("bakes") for item in items):
                uv, mesh_key = bake_maps(mesh, obj, items, target["key"], export, placeholder, retained_uv)
            export.commit_mesh(mesh, items, target, uv, mesh_key)
    finally:
        original.hide_render = hidden
        bpy.data.images.remove(placeholder)
        bpy.data.objects.remove(obj, do_unlink=True)
        materials = list(mesh.materials)
        bpy.data.meshes.remove(mesh, do_unlink=False)
        for mat in materials:
            if mat and not mat.users:
                bpy.data.materials.remove(mat, do_unlink=False)


def sample_volume(export, material, matrix, bounds, volume):
    """Sample a linked density in Cycles, then fit the native world-height fog."""
    scene = bpy.data.scenes.new("MuTracer density")
    mesh = bpy.data.meshes.new("Samples")
    obj = bpy.data.objects.new("Samples", mesh)
    mat = material.copy()
    try:
        scene.render.engine = "CYCLES"
        scene.cycles.samples = 1
        scene.collection.objects.link(obj)
        obj.matrix_world = matrix
        # A stack of grids lets Cycles evaluate the original shader in its
        # original coordinate system without tracing the rest of the scene.
        n, levels = 32, 16
        grid = np.indices((levels, n, n)).reshape(3, -1).T[:, ::-1]
        lo, hi = bounds.min(axis=0), bounds.max(axis=0)
        points = lo + (grid + .5) / [n, n, levels] * (hi-lo)
        faces = [[i, i+1, i+n+1, i+n] for i, (x, y, _) in enumerate(grid) if x < n-1 and y < n-1]
        mesh.from_pydata(points.tolist(), [], faces)
        mesh.materials.append(mat)
        mesh.color_attributes.new(name="Density", type="FLOAT_COLOR", domain="POINT")
        tree = mat.node_tree
        out = output(mat)
        density = source(out.inputs["Volume"]).inputs["Density"]
        emit = tree.nodes.new("ShaderNodeEmission")
        emit.inputs["Color"].default_value = (1, 1, 1, 1)
        tree.links.new(density.links[0].from_socket, emit.inputs["Strength"])
        tree.links.remove(out.inputs["Volume"].links[0])
        tree.links.new(emit.outputs[0], out.inputs["Surface"])
        layer = scene.view_layers[0]
        layer.update()
        layer.objects.active = obj
        obj.select_set(True, view_layer=layer)
        with bpy.context.temp_override(scene=scene, view_layer=layer, active_object=obj, object=obj,
                                       selected_objects=[obj], selected_editable_objects=[obj]):
            export.volume_bakes += 1
            result = bpy.ops.object.bake(type="EMIT", target="VERTEX_COLORS")
        if "FINISHED" not in result:
            raise RuntimeError("Density sampling cancelled")
        samples = geometry.read(mesh.color_attributes["Density"].data, "color", 4)[:, 0]
        samples = np.maximum(0, samples)/export.scale
        if not np.isfinite(samples).all():
            raise ValueError("Non-finite volume density")
        world = (points @ np.asarray(matrix)[:3, :3].T + np.array(matrix.translation))*export.scale
        regions = fog_regions(volume, world, samples.reshape(levels, n, n))
        volumes = export.frame["volumes"]
        if len(volumes) + len(regions) - 1 > surfaces.MAX_VOLUMES:
            export.warn("VOLUME_LIMIT", material.name, "No room for a clearing. Using one fog profile.")
            regions = []
        if regions:
            volume.update(regions[0])
            volumes.extend(regions[1:])
        else:
            volume.update(fit_density(world, samples, levels))
        export.warn("VOLUME_APPROXIMATION", material.name,
                    f"Vertical fog profiles: {len(regions) or 1}. Local density and boundaries are approximate.")
    except (RuntimeError, ValueError) as error:
        export.warn("UNSUPPORTED_VOLUME", material.name, f"Density sampling failed. Volume disabled: {error}")
    finally:
        bpy.data.scenes.remove(scene)
        bpy.data.objects.remove(obj)
        bpy.data.meshes.remove(mesh)
        bpy.data.materials.remove(mat)


def fog_regions(volume, world, samples):
    """Keep one predominantly clear opening through an upright box."""
    levels, rows, cols = samples.shape
    points = world.reshape(*samples.shape, 3)
    if volume["shape"] != "box" or np.ptp(points[0, :, :, 2]) > 1e-6*np.ptp(world[:, 2]):
        return []
    depth = samples.sum(axis=0, dtype=float)
    if depth.min() > 0 or depth.max() == 0:
        return []
    # Count the thin fringe up to half the typical column optical depth.
    # Preserve its area when approximating a curved opening by a rectangle.
    clear = depth < .5*np.median(depth[depth > 0])
    ys, xs = np.nonzero(clear)
    x0, x1 = int(xs.min()), int(xs.max())+1
    y0, y1 = int(ys.min()), int(ys.max())+1
    # Scattered empty cells must not punch a hole in a mostly dense field.
    fraction = clear[y0:y1, x0:x1].mean()
    if fraction <= .5:
        return []
    inset = (1-np.sqrt(fraction))/2
    dx, dy = round((x1-x0)*inset), round((y1-y0)*inset)
    x0, x1 = x0+dx, x1-dx
    y0, y1 = y0+dy, y1-dy
    # An isolated fog bank can be surrounded by clear air. Never cut
    # through its core or discard most of the sampled medium.
    if depth[(y0+y1)//2, (x0+x1)//2] > 0 or depth[y0:y1, x0:x1].sum() > depth.sum()/2:
        return []
    lo, hi = (np.array(volume["bounds"][k]) for k in ("min", "max"))
    size = hi-lo
    regions = []
    for left, right, bottom, top in ((0, cols, 0, y0), (0, cols, y1, rows),
                                     (0, x0, y0, y1), (x1, cols, y0, y1)):
        if left == right or bottom == top:
            continue
        # Blender (x,y,z) becomes (x,z,-y). Keep the original object transform.
        bounds = dict(min=(lo + size*[left/cols, 0, 1-top/rows]).tolist(),
                      max=(lo + size*[right/cols, 1, 1-bottom/rows]).tolist())
        xyz = points[:, bottom:top, left:right].reshape(-1, 3)
        density = samples[:, bottom:top, left:right].ravel()
        regions.append(dict(volume, bounds=bounds, **fit_density(xyz, density, levels)))
    return regions


def fit_density(world, samples, levels):
    # Average transmittance over a half-width, since simply averaging
    # density spreads opaque pockets across clear sight lines.
    distance = np.ptp(world[:, :2], axis=0).max()/2 or 1
    z = world[:, 2]
    bins = np.rint((z-z.min())/np.ptp(z)*(levels-1)).astype(int)
    heights, densities = [], []
    for index in np.unique(bins):
        layer = samples[bins == index]
        log_mean = np.logaddexp.reduce(-distance*layer) - np.log(len(layer))
        heights.append(z[bins == index].mean())
        densities.append(max(0, -log_mean/distance))
    # Include a uniform medium. Fit the nonnegative amplitude analytically.
    rates = np.linspace(0, 12, 49)/np.ptp(heights)
    profiles = np.exp(-rates[:, None]*(np.array(heights)-heights[0]))
    # Weight by the sensitivity of transmittance to density. Otherwise
    # opaque layers dominate the fit and spread a veil over clear heights.
    weights = np.exp(-distance*(np.array(densities)-min(densities)))
    amplitudes = (profiles @ (weights*densities))/(profiles**2 @ weights)
    amplitudes = np.minimum(amplitudes, samples.max())
    best = np.argmin((amplitudes[:, None]*profiles-densities)**2 @ weights)
    return dict(density=float(amplitudes[best]), heightFalloff=float(rates[best]),
                baseHeight=float(heights[0]))
