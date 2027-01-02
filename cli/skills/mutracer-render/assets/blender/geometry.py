"""Pack Blender corner attributes in MuTracer's right-handed Y-up basis."""
from hashlib import sha256

import numpy as np
from mathutils import Matrix

BASIS = Matrix(((1, 0, 0, 0), (0, 0, 1, 0), (0, -1, 0, 0), (0, 0, 0, 1)))


def transform(matrix, scale, rigid=False):
    m = matrix.to_quaternion().to_matrix().to_4x4() if rigid else matrix @ BASIS.transposed()
    m.translation = matrix.translation * scale
    return [v for col in (BASIS @ m).col for v in col]


def read(items, name, size, dtype=np.float32):
    values = np.empty(len(items) * size, dtype)
    items.foreach_get(name, values)
    return values.reshape(-1, size)


def rotate(values):
    out = values[:, [0, 2, 1]]
    out[:, 2] *= -1
    return out


def world_extents(graph):
    """Bound world positions in Blender units, including all copies of shared mesh data."""
    extents = {}
    for inst in graph.object_instances:
        obj = inst.object
        if obj.type != "MESH" or not inst.show_self or obj.hide_render:
            continue
        key = obj.data.as_pointer()
        matrix = np.asarray(inst.matrix_world)[:3]
        corners = np.asarray(obj.bound_box)
        extent = np.max(np.abs(corners @ matrix[:, :3].T + matrix[:, 3]))
        if not np.isfinite(extent) or np.all(corners == -1):
            extent = float("inf")
        extents[key] = max(extents.get(key, 0), float(extent))
    return extents


def island_factors(mesh):
    # Connected components before normal, UV and material seams split vertices.
    a, b = read(mesh.edges, "vertices", 2, np.int32).T
    roots = np.arange(len(mesh.vertices), dtype=np.int32)
    while True:
        left, right = roots[a], roots[b]
        if np.array_equal(left, right):
            break
        np.minimum.at(roots, np.maximum(left, right), np.minimum(left, right))
        roots = roots[roots]
    return np.random.default_rng(0).random(len(roots), dtype=np.float32)[roots]


def vector_coordinates(mesh, items, vertex):
    # The evaluated temporary mesh has no authored UVs. Give the tangent
    # calculation the same attribute chart used by the material.
    if not any("graphVector" in item for item in items):
        return
    slots = read(mesh.polygons, "material_index", 1, np.int32).ravel().clip(0, len(items)-1)
    corners = np.repeat(slots, read(mesh.polygons, "loop_total", 1, np.int32).ravel())
    xy = np.zeros((len(vertex), 2), np.float32)
    for index, item in enumerate(items):
        if "graphVector" in item:
            layer = mesh.attributes[item["graphVector"]]
            values = read(layer.data, "vector", 3)
            mask = corners == index
            xy[mask] = values[vertex[mask] if layer.domain == "POINT" else mask, :2]
    layer = mesh.uv_layers.new()
    layer.uv.foreach_set("vector", xy.ravel())


def static_mesh(obj):
    return (obj.type == "MESH" and not obj.modifiers and not obj.data.shape_keys
            and all(slot.link == "DATA" for slot in obj.material_slots))


def attributes(mesh, scale, items, warn):
    slots = len(items)
    mesh.calc_loop_triangles()
    triangles = mesh.loop_triangles
    loops = read(triangles, "loops", 3, np.int32)
    vertex = read(mesh.loops, "vertex_index", 1, np.int32).ravel()
    vector_coordinates(mesh, items, vertex)
    uv = sorted(mesh.uv_layers, key=lambda u: not u.active_render)
    tangents = bool(uv)
    if uv:
        try:
            mesh.calc_tangents(uvmap=uv[0].name)
        except RuntimeError as error:
            tangents = False
            warn("MISSING_TANGENTS", mesh.name, str(error))
    if hasattr(mesh, "corner_normals"):
        normals = read(mesh.corner_normals, "vector", 3)
    else:
        mesh.calc_normals_split()
        normals = read(mesh.loops, "normal", 3)
    data = {"normal": rotate(normals)}
    for name, layer in zip(("uv", "uv1"), uv):
        data[name] = read(layer.uv, "vector", 2)
    if tangents:
        data["tangent"] = np.column_stack((rotate(read(mesh.loops, "tangent", 3)),
                                           read(mesh.loops, "bitangent_sign", 1)))
    if slots > 1:
        material = np.zeros((len(vertex), 1), np.int32)
        material[loops.ravel()] = np.repeat(read(triangles, "material_index", 1, np.int32), 3, axis=0)
        data["materialIndex"] = material.clip(0, slots - 1)
    islands = None
    for index, item in enumerate(items):
        if "graphInputs" in item:
            # UV1 carries two scalar inputs interpolated across corners.
            if "uv1" not in data:
                data["uv1"] = np.zeros((len(vertex), 2), np.float32)
            mask = data["materialIndex"].ravel() == index if slots > 1 else slice(None)
            for component, name in item["graphInputs"].items():
                if name is None:
                    if islands is None:
                        islands = island_factors(mesh)
                    values = islands[vertex[mask]]
                else:
                    layer = mesh.attributes[name]
                    values = (read(layer.data, "vector", 3)[:, 2] if layer.data_type == "FLOAT_VECTOR"
                              else read(layer.data, "value", 1).ravel())
                    values = values[vertex[mask]] if layer.domain == "POINT" else values[mask]
                data["uv1"][mask, component] = values
        if not any(k in item for k in ("vertexColor", "islandMix", "attribute")):
            continue
        if "color" not in data:
            data["color"] = np.ones((len(vertex), 3), np.float32)
        mask = data["materialIndex"].ravel() == index if slots > 1 else slice(None)
        if "islandMix" in item:
            if islands is None:
                islands = island_factors(mesh)
            low, high = np.asarray(item["islandMix"], np.float32)
            colors = low + (high-low)*islands[vertex[mask], None]
        else:
            if "attribute" in item:
                layer = mesh.attributes[item["attribute"]]
            else:
                name = item["vertexColor"]
                layer = mesh.color_attributes.get(name) if name else mesh.color_attributes.active_color
            values = (read(layer.data, "value", 1) if layer.data_type == "FLOAT"
                      else read(layer.data, "color", 4)[:, :3])
            colors = values[vertex[mask]] if layer.domain == "POINT" else values[mask]
        data["color"][mask] = colors
    # Use first-corner order so moving vertices don't change the index order.
    keys = np.column_stack([vertex, *(v.view(np.int32) for v in data.values())])
    _, first, inverse = np.unique(keys, axis=0, return_index=True, return_inverse=True)
    order = first.argsort()
    selected = first[order]
    positions = read(mesh.vertices, "co", 3)[vertex[selected]]
    return dict(position=rotate(positions) * scale,
                **{name: values[selected] for name, values in data.items()},
                indices=order.argsort()[inverse.ravel()[loops]].astype(np.uint32).reshape(-1, 1))


def pack(data, asset):
    blob = bytearray()
    attrs = {}
    for name, values in data.items():
        attrs[name] = dict(offset=len(blob), size=values.shape[1], length=values.size)
        blob.extend(values.tobytes())
    return dict(file=asset("geo", blob, ".bin"), vertexCount=len(data["position"]),
                indexCount=len(data["indices"]), attributes=attrs)


class Deformations:
    def __init__(self, export):
        self.export = export
        self.base = {}
        self.used = 0
        self.files = {}

    def store(self, key, data):
        export = self.export
        static = sha256()
        for name, values in data.items():
            if name not in ("position", "normal", "tangent"):
                static.update(name.encode())
                static.update(values.tobytes())
        topology = (static.digest(), len(data["position"]))
        positions = data["position"].tobytes()
        digest = sha256(positions).digest()
        if key not in self.base:
            index = export.register(export.geometries, pack(data, export.asset))
            self.base[key] = topology, digest, index
            return dict(geometry=index)
        previous, initial, index = self.base[key]
        if previous != topology:
            export.warn("CHANGING_TOPOLOGY", key, "Topology or attributes changed. Using full mesh files.")
            return dict(geometry=export.register(export.geometries, pack(data, export.asset)))
        if digest == initial:
            return dict(geometry=index)
        if digest in self.files:
            return dict(geometry=index, deform=self.files[digest])
        if self.used + len(positions) > export.args.max_deform_mb * 1024**2:
            export.warn("LARGE_DEFORM_CACHE", key, "Budget exceeded. Using initial positions for excess samples.",
                        "Shorten --frames or increase --max-deform-mb and re-export.")
            return dict(geometry=index)
        self.used += len(positions)
        self.files[digest] = export.asset("anim", positions, ".pos.bin")
        return dict(geometry=index, deform=self.files[digest])


def tracked(values):
    base = next(v for v in values if v is not None)
    poses = [v if v is not None else dict(base, visible=False) for v in values]
    keys = set().union(*(v.keys() for v in poses))
    tracks = {}
    for key in sorted(keys):
        samples = [v.get(key) for v in poses]
        if any(v != samples[0] for v in samples[1:]):
            tracks[key] = samples
    return dict(poses[0], **({"tracks": tracks} if tracks else {}))


def combine(frames):
    result = dict(camera=tracked([f["camera"] for f in frames]), meshes=[], lights=[],
                  volumes=frames[0]["volumes"])
    batches = {}
    for group in ("meshes", "lights"):
        samples = {}
        for i, frame in enumerate(frames):
            for item in frame[group]:
                key = item.pop("key")
                samples.setdefault(key, [None] * len(frames))[i] = item
        for poses in samples.values():
            item = tracked(poses)
            if group == "meshes" and "tracks" not in item:
                key = item["geometry"], tuple(item["materials"])
                if key in batches:
                    first = batches[key]
                    if "instances" not in first:
                        first["instances"] = [first.pop("transform")]
                    first["instances"].append(item["transform"])
                    continue
                batches[key] = item
            result[group].append(item)
    return result
