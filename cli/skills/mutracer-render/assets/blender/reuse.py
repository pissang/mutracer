"""Verified export records. Only cache shading with known local dependencies."""
import hashlib
import json
import os
from pathlib import Path
import platform
import tempfile

import bpy
import numpy as np

import geometry


def atomic(path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    f = tempfile.NamedTemporaryFile(dir=path.parent, delete=False)
    temp = Path(f.name)
    try:
        with f:
            f.write(data)
        temp.replace(path)
    finally:
        temp.unlink(missing_ok=True)


def digest(value):
    return hashlib.sha256(json.dumps(value, sort_keys=True, allow_nan=False).encode()).hexdigest()


# Blender's Python can lack hardware acceleration for SHA-256. Keep the
# existing asset names, but use BLAKE2b for large, cache-only fingerprints.
def fingerprint(blob=b""):
    return hashlib.blake2b(blob, digest_size=32)


def verified(path, checksum):
    try:
        with path.open("rb") as f:
            h = fingerprint()
            while chunk := f.read(1024**2):
                h.update(chunk)
            return h.hexdigest() == checksum
    except OSError:
        return False


def mesh_digest(mesh, *, bake=False, islands=False):
    try:
        return evaluated_mesh(mesh, bake, islands)
    except (AttributeError, ValueError, TypeError, RuntimeError):
        # Some Blender versions cannot bulk-read all corner attributes.
        return None


def evaluated_mesh(mesh, bake, islands):
    # Hash the evaluated corners (including the actual unwrap), not object
    # names or revision counters. Vertex colors are handled outside this path.
    h = fingerprint()
    mesh.calc_loop_triangles()

    def add(collection, name, size, dtype=np.float32):
        h.update(len(collection).to_bytes(8, "little"))
        h.update(geometry.read(collection, name, size, dtype))

    add(mesh.vertices, "co", 3)
    if bake or islands:
        add(mesh.edges, "vertices", 2, np.int32)
    if bake:
        add(mesh.vertices, "normal", 3)
        add(mesh.loops, "edge_index", 1, np.int32)
        add(mesh.polygons, "use_smooth", 1, np.bool_)
    add(mesh.loops, "vertex_index", 1, np.int32)
    add(mesh.polygons, "loop_start", 1, np.int32)
    add(mesh.loop_triangles, "loops", 3, np.int32)
    add(mesh.loop_triangles, "material_index", 1, np.int32)
    if hasattr(mesh, "corner_normals"):
        add(mesh.corner_normals, "vector", 3)
    else:
        mesh.calc_normals_split()
        add(mesh.loops, "normal", 3)
    for layer in mesh.uv_layers:
        add(layer.uv, "vector", 2)
    return digest([bake, islands, h.hexdigest(), list(mesh.texspace_location), list(mesh.texspace_size),
                   [(u.name, u.active, u.active_render) for u in mesh.uv_layers]])


# No scene queries, image files, object attributes, scripts or view inputs.
LOCAL = {
    "OUTPUT_MATERIAL", "BSDF_PRINCIPLED", "BSDF_DIFFUSE", "BSDF_TRANSLUCENT",
    "BSDF_TRANSPARENT", "EMISSION", "MIX_SHADER", "ADD_SHADER", "BUMP",
    "MIX", "MIX_RGB", "MATH", "VECT_MATH", "VALTORGB", "RGB", "VALUE",
    "TEX_NOISE", "TEX_VORONOI", "TEX_BRICK", "SEPXYZ", "COMBXYZ", "NEW_GEOMETRY",
    "MAP_RANGE", "GROUP", "GROUP_INPUT", "GROUP_OUTPUT", "REROUTE", "UV_MAP",
}
WORLD = LOCAL | {"TEX_COORD", "LIGHT_PATH", "OUTPUT_WORLD", "BACKGROUND"}


class UnknownDependency(Exception):
    pass


def properties(obj, skip=()):
    result = {}
    for p in obj.bl_rna.properties:
        k = p.identifier
        if k == "rna_type" or k in skip:
            continue
        v = getattr(obj, k)
        if p.type == "POINTER":
            if v is None:
                continue
            if k not in ("color_ramp", "texture_mapping", "color_mapping"):
                raise UnknownDependency
            v = properties(v)
        elif p.type == "COLLECTION":
            if k != "elements":
                raise UnknownDependency
            v = [properties(i) for i in v]
        elif getattr(p, "is_array", False):
            v = list(v)
        elif isinstance(v, set):
            v = sorted(v)
        result[k] = v
    return result


def sockets(values):
    for s in values:
        v = getattr(s, "default_value", None)
        if v is not None and not isinstance(v, (float, int, str)):
            v = list(v)
        yield s.identifier, s.name, s.bl_idname, s.enabled, v


def graph(tree, allowed):
    if not tree or tree.animation_data:
        raise UnknownDependency
    nodes = []
    for n in tree.nodes:
        if n.type not in allowed or getattr(n, "from_instancer", False) or n.mute:
            raise UnknownDependency
        if n.type == "NEW_GEOMETRY" and any(
                s.is_linked and s.name not in ("Position", "Normal", "Random Per Island") for s in n.outputs):
            raise UnknownDependency
        params = (graph(n.node_tree, allowed) if n.type == "GROUP"
                  else properties(n, bpy.types.Node.bl_rna.properties))
        nodes.append([n.name, n.bl_idname, params, list(sockets(n.inputs)), list(sockets(n.outputs))])
    links = [(l.from_node.name, l.from_socket.identifier, l.to_node.name, l.to_socket.identifier,
              l.is_muted, l.is_valid) for l in tree.links]
    return digest([nodes, links])


def shader(owner, allowed):
    if owner.animation_data or not owner.use_nodes:
        raise UnknownDependency
    return digest([graph(owner.node_tree, allowed), properties(owner.cycles),
                   getattr(owner, "displacement_method", None)])


def custom_color_management():
    config = os.getenv("OCIO")
    bundled = Path(bpy.utils.resource_path("LOCAL")) / "datafiles/colormanagement/config.ocio"
    return config and Path(config).resolve() != bundled.resolve()


def bake_inputs(scene, mesh, obj):
    cycles = scene.cycles
    bake = scene.render.bake
    if (bpy.context.view_layer.material_override or cycles.shading_system or cycles.time_limit
            or bake.view_from != "ABOVE_SURFACE" or custom_color_management()):
        raise UnknownDependency
    devices = None
    if cycles.device != "CPU":
        prefs = bpy.context.preferences.addons["cycles"].preferences
        devices = [prefs.compute_device_type, sorted(d.id for d in prefs.devices if d.use)]
        if not devices[1]:
            raise UnknownDependency
    return digest([mesh, len(obj.data.materials), np.asarray(obj.matrix_world).tolist(),
                   scene.frame_current if cycles.use_animated_seed else None,
                   properties(cycles, {"samples"}), properties(bake, {"image_settings"}), devices,
                   scene.render.use_simplify, scene.unit_settings.scale_length])


def output_files(result):
    if isinstance(result, list):
        return [spec["file"] for spec in result]
    if "file" in result:
        return [result["file"]]
    return [result[k]["file"] for k in ("environment", "background") if result[k]]


class Cache:
    def __init__(self, export):
        self.export = export
        self.enabled = not export.args.no_cache
        self.checksums = {}
        self.root = export.root / ".mutracer-cache"
        self.stats = {k: dict(hits=0, misses=0, skipped=0) for k in ("geometry", "bake", "world")}
        if self.enabled:
            scripts = [hashlib.sha256(Path(__file__).with_name(name + ".py").read_bytes()).hexdigest()
                       for name in ("reuse", "export", "geometry", "bake", "surfaces", "mtlx", "procedural", "preview")]
            self.version = digest([scripts, bpy.app.version_string, str(bpy.app.build_hash),
                                   platform.system(), platform.machine(), platform.processor()])

    def world(self, scene):
        if self.enabled and scene.world and not custom_color_management():
            try:
                return (scene.world.name_full, shader(scene.world, WORLD), list(scene.world.color), self.export.args.world_size,
                        scene.render.film_transparent)
            except (UnknownDependency, AttributeError, ValueError, TypeError):
                pass

    def passes(self, obj, mesh_key, jobs, uv, size, border):
        # Snapshot before attaching temporary image nodes or rewriting shaders.
        if not self.enabled or mesh_key is None:
            return [None] * len(jobs)
        try:
            base = bake_inputs(self.export.scene, mesh_key, obj)
        except (UnknownDependency, AttributeError, ValueError, TypeError, KeyError):
            return [None] * len(jobs)
        materials = {}
        for _, _, group in jobs:
            for i in group:
                if i not in materials:
                    try:
                        materials[i] = shader(obj.data.materials[i], LOCAL)
                    except (UnknownDependency, AttributeError, ValueError, TypeError):
                        materials[i] = None
        return [(base, uv, size, border, name, slot, [(i, materials[i]) for i in group])
                if all(materials[i] for i in group) else None for name, slot, group in jobs]

    def compute(self, kind, inputs, create):
        stats = self.stats[kind]
        if not self.enabled or inputs is None:
            stats["skipped"] += 1
            return create()
        key = digest([self.version, kind, inputs])
        path = self.root / (key + ".json")
        if not self.export.args.refresh_cache:
            result = self.restore(path, key)
            if result is not None:
                stats["hits"] += 1
                return result
        stats["misses"] += 1
        before = len(self.export.warnings)
        result = create()
        checksums = {name: self.checksums[name] for name in output_files(result)}
        record = [key, result, checksums, self.export.warnings[before:]]
        try:
            atomic(path, json.dumps([digest(record), record]).encode())
        except OSError:
            self.enabled = False
            self.export.warn("CACHE_UNAVAILABLE", str(self.root), "Cannot save cache entries. Continuing without reuse.",
                             "Check available space and write access or use --no-cache.")
        return result

    def restore(self, path, key):
        try:
            checksum, record = json.loads(path.read_bytes())
            saved, result, checksums, warnings = record
            if saved != key or digest(record) != checksum:
                return
            assets = {}
            for name in output_files(result):
                if self.checksums.get(name) == checksums[name]:
                    continue
                relative = Path(name)
                if len(relative.parts) != 2 or relative.parts[0] not in ("geo", "tex", "env"):
                    return
                asset = self.export.root / relative
                if not verified(asset, checksums[name]):
                    return
                assets[name] = asset.stat().st_size
        except (OSError, ValueError, KeyError, TypeError, RecursionError):
            return
        self.checksums.update(checksums)
        self.export.assets.update(assets)
        for warning in warnings:
            self.export.warn(**warning)
        return result
