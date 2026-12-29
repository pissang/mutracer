"""Projected bake sizes and static mesh reuse for previews."""
from collections import defaultdict

import bpy
import numpy as np

import reuse

MIN_COPIES = 4
MIN_SIZE = 128
MAX_SPAN = 128
MAX_FRAME_FRACTION = 1/8
# Only local data and procedural shading. Position/normal in world space
# may change with the transform: reusing these is explicitly approximate.
NODES = {
    "OUTPUT_MATERIAL", "BSDF_PRINCIPLED", "BSDF_DIFFUSE", "BSDF_TRANSLUCENT",
    "MIX_SHADER", "ADD_SHADER", "BUMP", "NORMAL_MAP", "MIX", "MIX_RGB",
    "MATH", "VECT_MATH", "VALTORGB", "RGB", "VALUE", "TEX_NOISE",
    "TEX_VORONOI", "TEX_BRICK", "SEPXYZ", "COMBXYZ", "NEW_GEOMETRY", "UV_MAP",
}


def static_mesh(obj):
    return (obj.type == "MESH" and not obj.modifiers and not obj.data.shape_keys
            and all(slot.link == "DATA" for slot in obj.material_slots))


def eligible(obj, matrix, expanded=False):
    if (not static_mesh(obj) or obj.animation_data or obj.data.animation_data or obj.parent
            or obj.constraints or obj.is_shadow_catcher):
        return False
    # Never share across reflections or shear. Under budget pressure allow
    # stretched copies, even though the same tangent normals can look different.
    linear = np.asarray(matrix)[:3, :3]
    gram = linear.T @ linear
    axes = gram.diagonal()
    expected = np.diag(axes) if expanded else np.eye(3)*axes[0]
    if np.linalg.det(linear) <= 0 or not np.allclose(gram, expected, atol=1e-6*axes.min()):
        return False
    for slot in obj.material_slots:
        mat = slot.material
        if not mat:
            continue
        tree = mat.node_tree
        if mat.animation_data or tree and tree.animation_data:
            return False
        if not tree:
            continue
        for node in tree.nodes:
            if (expanded and node.type == "ATTRIBUTE" and node.attribute_type == "GEOMETRY"
                    and obj.data.attributes.get(node.attribute_name)):
                continue
            if node.type not in NODES:
                return False
            if node.type == "NEW_GEOMETRY" and any(
                    s.is_linked and s.name not in ("Position", "Normal", "Random Per Island") for s in node.outputs):
                return False
    return True


def fixed_shader(tree, *, local):
    """Above-surface bakes, independent of the camera or (locally) other objects."""
    if not tree or tree.animation_data:
        return False
    for node in tree.nodes:
        if node.type == "GROUP":
            if not fixed_shader(node.node_tree, local=local):
                return False
        elif node.type == "ATTRIBUTE":
            if node.attribute_type != "GEOMETRY":
                return False
        elif node.type == "TEX_COORD":
            if node.object or node.from_instancer or any(
                    s.is_linked and s.name != "Object" for s in node.outputs):
                return False
        elif node.type == "NEW_GEOMETRY":
            if any(s.is_linked and s.name not in ("Position", "Normal", "Random Per Island")
                   for s in node.outputs):
                return False
        elif node.type in ("AMBIENT_OCCLUSION", "PRINCIPLED_VOLUME", "OUTPUT_LIGHT") and not local:
            continue
        elif node.type not in reuse.LOCAL and node.type not in ("LIGHT_PATH", "LAYER_WEIGHT", "NORMAL_MAP"):
            return False
    return True


def camera_only(scene):
    # Whitelist static dependencies. Frame handlers, simulation, drivers,
    # external references or a moving parent may change apparently static data.
    if (scene.animation_data or scene.rigidbody_world or scene.background_set
            or bpy.app.handlers.frame_change_pre or bpy.app.handlers.frame_change_post
            or scene.cycles.use_animated_seed or scene.cycles.use_camera_cull or scene.cycles.use_distance_cull
            or scene.render.bake.view_from != "ABOVE_SURFACE" or bpy.context.view_layer.material_override):
        return False
    for obj in scene.objects:
        if obj.type == "CAMERA":
            continue
        if (obj.type not in ("MESH", "LIGHT", "EMPTY") or obj.animation_data or obj.constraints
                or obj.parent and obj.parent.type == "CAMERA" or obj.instance_type != "NONE"
                or any(m.type != "BEVEL" for m in obj.modifiers)
                or obj.data and obj.data.animation_data):
            return False
        if obj.type == "MESH" and obj.data.shape_keys:
            return False
        if obj.type == "LIGHT" and obj.data.node_tree and not fixed_shader(obj.data.node_tree, local=False):
            return False
    return all(not mat.animation_data and (not mat.node_tree or fixed_shader(mat.node_tree, local=False))
               for mat in bpy.data.materials)


def projected_span(obj, clip, size):
    bounds = np.asarray(obj.bound_box)
    points = bounds @ clip[:, :3].T + clip[:, 3]
    if np.any(points[:, 3] <= 0) or np.any(points[:, 2] < -points[:, 3]):
        return max(size)
    screen = points[:, :2] / points[:, 3:]
    return float(max(np.ptp(screen, axis=0) * size / 2))


class Preview:
    def __init__(self, args):
        self.spans = {}
        self.targets = {}
        self.prototypes = {}
        self.limit = args.bake_budget_mb * 1024**2
        self.sizes = sorted({size for size in (MIN_SIZE, 256, 512, 1024) if size < args.bake_res} | {args.bake_res})
        self.fixed = {}
        self.animation = bool(args.frames)
        self.expanded = False

    def begin_frame(self, graph):
        self.targets.clear()
        self.prototypes.clear()
        if not self.animation or self.expanded:
            self.observe(graph)
        self.budget = Budget(self.sizes, self.limit, self.fixed)

    def observe(self, graph):
        scene = graph.scene_eval
        r, cam = scene.render, scene.camera
        size = np.array([r.resolution_x, r.resolution_y]) * r.resolution_percentage / 100
        projection = cam.calc_matrix_camera(graph, x=r.resolution_x, y=r.resolution_y,
                                            scale_x=r.pixel_aspect_x, scale_y=r.pixel_aspect_y)
        camera = projection @ cam.matrix_world.normalized().inverted_safe()
        threshold = min(MAX_SPAN, max(size)*MAX_FRAME_FRACTION)
        instanced = set()
        groups = defaultdict(list)
        for inst in graph.object_instances:
            obj = inst.object
            if not inst.show_self or obj.hide_render or obj.type not in ("MESH", "CURVE", "SURFACE", "FONT", "META"):
                continue
            key = obj.name_full
            span = projected_span(obj, np.asarray(camera @ inst.matrix_world), size)
            self.spans[key] = max(span, self.spans.get(key, 0))
            if self.animation and not self.expanded:
                continue
            if inst.is_instance:
                instanced.add(key)
            elif ((self.expanded or span <= threshold) and cam.data.type in ("PERSP", "ORTHO")
                  and eligible(obj, inst.matrix_world, self.expanded)):
                groups[obj.data.as_pointer()].append(key)
        for data, keys in groups.items():
            keys = [k for k in keys if k not in instanced]
            if len(keys) >= MIN_COPIES:
                largest = max(self.spans[k] for k in keys)
                for k in keys:
                    self.prototypes[k] = data, len(keys)
                    self.spans[k] = largest


class BudgetExceeded(ValueError):
    pass


class Budget:
    """Reserve the smallest tier for every mesh before upgrading close-ups."""
    def __init__(self, sizes, limit, fixed):
        self.sizes, self.limit, self.fixed = sizes, limit, fixed
        self.reserved = {}
        self.committed = 0

    def reserve(self, key, rate):
        cost = self.fixed.get(key, self.sizes[0])**2 * rate
        self.reserved[key] = cost
        self.charge(cost)

    def charge(self, cost):
        self.committed += cost
        if self.committed > self.limit:
            raise BudgetExceeded(f"Preview needs at least {self.committed/1024**2:.2f} MiB under per-slot reservation. "
                                 "Lower --bake-res, raise --bake-budget-mb or use --bake-mode never.")

    def allocate(self, key, span, area, rate):
        self.committed -= self.reserved.pop(key)
        if key in self.fixed:
            return self.fixed[key]
        available = self.limit - self.committed
        selected = self.sizes[0]
        for size in self.sizes:
            if size**2 * rate > available:
                break
            selected = size
            if area * size**2 >= span**2:
                break
        self.fixed[key] = selected
        return selected
