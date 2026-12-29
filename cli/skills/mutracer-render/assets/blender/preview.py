"""Projected bake sizes and conservative still-frame reuse for previews."""
from collections import defaultdict

import numpy as np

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


def eligible(obj, matrix):
    if (not static_mesh(obj) or obj.animation_data or obj.data.animation_data or obj.parent
            or obj.constraints or obj.is_shadow_catcher):
        return False
    # Exclude reflections, shear and anisotropic scale, including Bump on
    # differently stretched copies.
    linear = np.asarray(matrix)[:3, :3]
    gram = linear.T @ linear
    if np.linalg.det(linear) <= 0 or not np.allclose(gram, np.eye(3)*gram[0, 0], atol=1e-6*gram[0, 0]):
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
            if node.type not in NODES:
                return False
            if node.type == "NEW_GEOMETRY" and any(
                    s.is_linked and s.name not in ("Position", "Normal", "Random Per Island") for s in node.outputs):
                return False
    return True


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

    def begin_frame(self, graph):
        if not self.animation:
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
            if self.animation:
                continue
            if inst.is_instance:
                instanced.add(key)
            elif span <= threshold and cam.data.type in ("PERSP", "ORTHO") and eligible(obj, inst.matrix_world):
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
