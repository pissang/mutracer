"""Bake evaluated mesh copies after the render dependency graph has been released."""
from contextlib import contextmanager
import tempfile
from pathlib import Path

import bpy
import numpy as np

import geometry
from surfaces import FIELDS, output, pixels, source

FLOAT_MAPS = {"normalMap", "emissiveMap", "displacementMap"}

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


def bake_channels(mat, item, export):
    root = source(output(mat).inputs["Surface"])
    leaves = list(shader_nodes(root))
    mixed = len(leaves) > 1
    if root.type == "BSDF_DIFFUSE":
        item["openPbr"]["specularWeight"] = 0
    if not leaves or any(n.type not in ("BSDF_PRINCIPLED", "BSDF_DIFFUSE", "EMISSION",
                                        "BSDF_GLASS", "BSDF_TRANSPARENT") for n in leaves):
        export.warn("UNSUPPORTED_CLOSURE", item["name"], "Unknown shader inputs use PBR defaults.")
    if mixed:
        export.warn("MIX_APPROXIMATION", item["name"], "Weighted inputs approximate multiple BSDF lobes.")
    for name in DEFAULTS:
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
            if mixed or any(s and s.is_linked for s in strengths):
                values.append(None)
        if None in values or mixed and any(v != values[0] for v in values):
            yield name, slot
        elif values:
            v = values[0]
            if name.endswith("Color") and not isinstance(v, list):
                v = [v]*3
            item["openPbr"][field] = v
    disp = source(output(mat).inputs["Displacement"])
    if disp and disp.type == "DISPLACEMENT":
        yield "Height", "displacementMap"
    if any(source(n.inputs.get("Normal")) for n in leaves):
        item["openPbr"].pop("bevelSize", None)
        yield "Normal", "normalMap"
    for n in leaves:
        for socket in n.inputs:
            if socket.is_linked and socket.name not in (*DEFAULTS, "Normal", "Emission Strength", "Color", "Strength"):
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


def bake_material(mat, item, uv, export):
    tree = mat.node_tree
    surface = output(mat).inputs["Surface"]
    root = source(surface)
    if not root:
        export.warn("UNSUPPORTED_SURFACE", item["name"], "No active surface.")
        return
    original = surface.links[0].from_socket
    size = export.args.bake_res
    export.scene.cycles.samples = 16 if any(n.type in ("AMBIENT_OCCLUSION", "BEVEL") for n in tree.nodes) else 1
    image_node = tree.nodes.active
    placeholder = image_node.image
    for name, slot in list(bake_channels(mat, item, export)):
        img = bpy.data.images.new("MuTracer", size, size, float_buffer=slot in FLOAT_MAPS,
                                  is_data=slot != "map", alpha=False)
        image_node.image = img
        try:
            normal = name == "Normal"
            if name == "Height":
                disp = source(output(mat).inputs["Displacement"])
                emit = tree.nodes.new("ShaderNodeEmission")
                link_value(tree, disp.inputs["Height"], emit.inputs[0], 0)
                tree.links.new(emit.outputs[0], surface)
            elif not normal:
                tree.links.new(emission(tree, root, name), surface)
            result = bpy.ops.object.bake(type="NORMAL" if normal else "EMIT", margin=8,
                                         normal_space="TANGENT", uv_layer=uv, use_clear=True,
                                         use_selected_to_active=False, target="IMAGE_TEXTURES")
            if "FINISHED" not in result:
                raise RuntimeError(f"Cycles cancelled {name} bake")
            item["maps"][slot] = save_image(img, slot, export)
            field = FIELDS.get(name, (None,))[0]
            if field:
                item["openPbr"][field] = [1, 1, 1] if name.endswith("Color") else 1
            if slot == "emissiveMap":
                item["openPbr"]["emissionLuminance"] = 1
            if normal:
                item["openPbr"]["normalScale"] = [1, 1]
        finally:
            tree.links.new(original, surface)
            image_node.image = placeholder
            bpy.data.images.remove(img)
    export.warn("BAKED_COMPLEX_MATERIAL", item["name"], "Baked on this mesh. View-dependent effects are fixed.",
                "Check details and seams. Increase --bake-res if needed.")


def unwrap(obj, keep, export, key):
    mesh = obj.data
    current = next((u for u in mesh.uv_layers if u.active_render), None)
    if keep and current:
        coords = geometry.read(current.uv, "vector", 2)
        if np.isfinite(coords).all() and coords.min() >= 0 and coords.max() <= 1:
            export.warn("REUSED_UV", obj.name, "Overlapping UVs can overwrite baked pixels.")
            return current.name
        export.warn("UV_OUT_OF_RANGE", obj.name, "Unwrapping a copy because UVs extend outside the bake image.")
    if len(mesh.uv_layers) >= 8:
        export.warn("REUSED_UV", obj.name, "No free UV layer. Check for overlapping islands.")
        return current.name
    uv = mesh.uv_layers.new(name="MuTracerBakeUV")
    mesh.uv_layers.active = uv
    # A fresh unwrap on each frame would turn a simple bend into changing UV topology.
    corners = geometry.read(mesh.loops, "vertex_index", 1, np.int32)
    previous = export.bake_uv.get(key)
    if previous and np.array_equal(previous[0], corners):
        uv.uv.foreach_set("vector", previous[1].ravel())
        return uv.name
    bpy.ops.object.mode_set(mode="EDIT")
    try:
        bpy.ops.mesh.select_all(action="SELECT")
        bpy.ops.uv.smart_project(angle_limit=1.15, island_margin=.01)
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


def finish(export, task):
    mesh, original, matrix, items, target = task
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
        prepare_targets(mesh, placeholder)
        with bpy.context.temp_override(active_object=obj, object=obj, selected_objects=[obj],
                                       selected_editable_objects=[obj]):
            uv = unwrap(obj, export.args.keep_uv, export, target["key"])
            for index, item in enumerate(items):
                if (item["tier"] == 2 and not mesh.uv_layers[uv].active_render
                        and item["document"].find("normalmap") is not None):
                    # The renderer only has a tangent frame for UV0.
                    export.warn("MTLX_FALLBACK_TO_BAKE", item["name"], "Rebaking normals in the new UV frame.")
                    item.pop("document")
                    item["tier"] = 3
                if item["tier"] == 3:
                    bake_material(mesh.materials[index], item, uv, export)
                elif not mesh.uv_layers[uv].active_render:
                    for spec in item["maps"].values():
                        spec["uvChannel"] = 1
            export.commit_mesh(mesh, items, target, uv)
    finally:
        original.hide_render = hidden
        bpy.data.images.remove(placeholder)
        materials = list(mesh.materials)
        bpy.data.objects.remove(obj, do_unlink=True)
        bpy.data.meshes.remove(mesh)
        for mat in materials:
            if mat and not mat.users:
                bpy.data.materials.remove(mat)
