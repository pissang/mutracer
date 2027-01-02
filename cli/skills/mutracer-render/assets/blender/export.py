"""Run with Blender in background mode. Only the export directory is written."""
import argparse
import hashlib
import json
import math
import re
import sys
from contextlib import contextmanager
import time
from pathlib import Path

import bpy
import numpy as np

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parent))
import geometry
import surfaces
import materials
import procedural
import mtlx
import reuse


def options():
    parser = argparse.ArgumentParser()
    parser.add_argument("--out", type=Path, required=True)
    cache = parser.add_mutually_exclusive_group()
    cache.add_argument("--no-cache", action="store_true")
    cache.add_argument("--refresh-cache", action="store_true")
    frames = parser.add_mutually_exclusive_group()
    frames.add_argument("--still-frame", default="auto")
    frames.add_argument("--frames")
    parser.add_argument("--mtlx-mode", choices=["auto", "off"], default="auto")
    parser.add_argument("--max-deform-mb", type=float, default=512)
    args = parser.parse_args(sys.argv[sys.argv.index("--") + 1:])
    if not math.isfinite(args.max_deform_mb) or args.max_deform_mb < 0:
        parser.error("Invalid deformation budget")
    return args


def camera(scene, export):
    obj = scene.camera
    cam = obj.data
    scale = export.scale
    matrix = obj.matrix_world
    dof = cam.dof
    distance = dof.focus_distance
    if dof.focus_object:
        if dof.focus_subtarget:
            export.warn("DOF_BONE_TARGET", obj.name, "Using the focus object's origin instead of a bone.")
        delta = dof.focus_object.matrix_world.translation - matrix.translation
        distance = abs(delta.dot(matrix.col[2].xyz.normalized()))
    result = dict(name=obj.name, near=cam.clip_start * scale, far=cam.clip_end * scale,
                  transform=geometry.transform(matrix, scale, True), focusDistance=distance * scale,
                  fStop=dof.aperture_fstop if dof.use_dof else 0)
    if dof.use_dof:
        export.warn("DOF_APPROXIMATION", obj.name,
                    "Only circular perspective apertures are supported. Defocused edges may be narrower.",
                    "Compare in-focus and defocused silhouettes with Cycles.")
    corners = cam.view_frame(scene=scene)
    x, y, z = zip(*corners)
    if cam.type == "ORTHO":
        result.update(projection="orthographic", left=min(x)*scale, right=max(x)*scale,
                      top=max(y)*scale, bottom=min(y)*scale)
    else:
        if cam.type != "PERSP":
            export.warn("UNSUPPORTED_CAMERA", obj.name, "Using perspective projection.")
        if cam.shift_x or cam.shift_y:
            export.warn("UNSUPPORTED_CAMERA_SHIFT", obj.name, "Perspective lens shift is ignored.")
        height = (max(y) - min(y)) / abs(z[0])
        result.update(projection="perspective", fov=math.degrees(2 * math.atan(height / 2)),
                      sensorHeight=height * cam.lens, aspect=(max(x)-min(x))/(max(y)-min(y)))
    return result


def display(scene, export):
    view = scene.view_settings
    contrast = {"Very Low": .7, "Low": .8, "Medium Low": .9, "None": 1,
                "Base": 1, "Medium High": 1.2, "High": 1.4, "Very High": 1.57}
    look = view.look.removeprefix("AgX - ").removesuffix(" Contrast")
    if view.view_transform != "AgX" or look not in contrast or view.gamma != 1 or view.use_curve_mapping:
        export.warn("UNSUPPORTED_VIEW_TRANSFORM", scene.name,
                    f"Approximating {view.view_transform} / {view.look} without custom curves or gamma.")
    return dict(toneMapping="linear" if view.view_transform == "Standard" else "agx",
                agxContrast=contrast.get(look, 1), toneMappingExposure=2 ** view.exposure)


def spread_gain(angle, w, h, matrix, graph, export):
    # Cycles attenuates as 1 - tan(theta)/tan(half spread). Match the mean
    # over the emitter seen by the on-axis receiver inside the hard cutoff.
    if angle <= .001 * math.pi/2:
        return math.pi
    limit = math.tan(angle)
    gain = 1 / (1 - angle/limit)
    origin = matrix.translation
    # Scene.ray_cast can filter viewport-hidden receivers even with a render graph.
    direction = -matrix.col[2].xyz.normalized()
    distance = math.inf
    for inst in graph.object_instances:
        obj = inst.object
        if obj.type != "MESH" or not inst.show_self or obj.hide_render or not obj.data.polygons:
            continue
        local = inst.matrix_world.inverted_safe()
        hit, point, *_ = obj.ray_cast(local @ origin, local.to_3x3() @ direction)
        if hit:
            distance = min(distance, (inst.matrix_world @ point - origin).length * export.scale)
    if not math.isfinite(distance) or distance < 1e-6:
        export.warn("NO_AXIAL_RECEIVER", "Area", "Using far-field spread normalization.")
        return gain
    grid = (np.arange(32) + .5) / 32
    x = grid * min(w/(2*distance), limit)
    y = grid * min(h/(2*distance), limit)
    radius = np.hypot(x[:, None], y)
    weights = (radius < limit) / (1 + radius**2)**2
    return float(gain * np.average(1 - radius/limit, weights=weights))


def light(obj, matrix, export, graph):
    data = obj.data
    scale = export.scale
    color = list(data.color)
    if getattr(data, "use_temperature", False):
        color = [a*b for a, b in zip(color, data.temperature_color)]
    power = data.energy * 2 ** getattr(data, "exposure", 0)
    normalized = getattr(data, "normalize", True)
    pi = math.pi
    result = dict(name=obj.name, color=color, transform=geometry.transform(matrix, scale, True))
    if data.type == "SUN":
        result.update(type="directional", intensity=power, angularDiameter=data.angle)
    elif data.type == "AREA":
        w = max(1e-6, data.size * matrix.col[0].xyz.length * scale)
        height = data.size_y if data.shape in ("RECTANGLE", "ELLIPSE") else data.size
        h = max(1e-6, height * matrix.col[1].xyz.length * scale)
        spread = min(data.spread/pi, 1)
        # Without area normalization Cycles still converts exitance to radiance.
        radiance = power/pi
        if data.shape in ("DISK", "ELLIPSE"):
            if abs(w-h) > 1e-6:
                export.warn("ELLIPSE_DISK_APPROXIMATION", obj.name, "Using a disk of equal area.")
            if spread < 1:
                export.warn("UNSUPPORTED_DISK_SPREAD", obj.name, "Disk spread is hemispherical.")
            r = math.sqrt(w*h)/2
            result.update(type="disk", radius=r, intensity=radiance/(pi*r*r) if normalized else radiance)
        else:
            intensity = radiance/(w*h) if normalized else radiance
            if spread < 1:
                export.warn("RECT_SPREAD_APPROXIMATION", obj.name, "Hard cutoff replaces angular falloff.")
                angle = spread*pi/2
                intensity *= spread_gain(angle, w, h, matrix, graph, export)
            result.update(type="rect", size=[w, h], spread=spread, intensity=intensity)
    else:
        # Cycles uses the data radius, independent of the point object's scale.
        r = data.shadow_soft_size * scale
        if data.type == "SPOT" and data.spot_blend:
            export.warn("SPOT_BLEND_APPROXIMATION", obj.name, "Spot edges use a cosine transition.")
        if not normalized and r:
            power *= 4*pi*r*r
        intensity = power/(4*pi)
        if data.type == "POINT":
            result.update(type="sphere", radius=r, intensity=intensity/(pi*r*r) if r else intensity)
        else:
            outer = math.degrees(data.spot_size)/2
            result.update(type="spot", radius=r, intensity=intensity, outerAngle=outer,
                          innerAngle=outer*(1-data.spot_blend))
    surfaces.profile(data, result, export)
    return result


@contextmanager
def object_mode():
    # Leave edit mode before capturing evaluated geometry. Restore the original selection afterwards.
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


class Capture(bpy.types.RenderEngine):
    bl_idname = "MUTRACER_EXPORT"
    bl_label = "MuTracer Export"

    def render(self, depsgraph):
        try:
            if depsgraph.mode != "RENDER":
                raise RuntimeError("Expected a render dependency graph")
            job.capture(depsgraph)
            self.end_result(self.begin_result(0, 0, 1, 1))
        except Exception as error:
            job.error = error


class Export:
    def __init__(self, args):
        self.args = args
        self.root = args.out.resolve()
        self.root.mkdir(parents=True, exist_ok=True)
        self.scene = bpy.context.scene
        self.scale = self.scene.unit_settings.scale_length
        self.warnings = []
        self.assets = {}
        self.cache = reuse.Cache(self)
        self.error = None
        self.frame = None
        self.materials = []
        self.geometries = []
        self.ids = {}
        self.reused = 0
        self.check_noise = (args.mtlx_mode == "auto" and any(
            mat.node_tree and any(n.type == "TEX_NOISE" for n in mat.node_tree.nodes)
            for mat in bpy.data.materials))
        self.deformations = geometry.Deformations(self)

    def warn(self, code, target, message, hint="Compare with a Cycles reference."):
        warning = dict(code=code, target=target, message=message, hint=hint)
        if warning not in self.warnings:
            self.warnings.append(warning)

    def asset(self, folder, blob, suffix):
        checksum = hashlib.sha256(blob).hexdigest()
        path = f"{folder}/{checksum}{suffix}"
        if path not in self.assets:
            fingerprint = reuse.fingerprint(blob).hexdigest()
            if not reuse.verified(self.root / path, fingerprint):
                reuse.atomic(self.root / path, blob)
            self.cache.checksums[path] = fingerprint
            self.assets[path] = len(blob)
        return path

    def register(self, table, entry):
        key = (id(table), json.dumps(entry, sort_keys=True))
        if key not in self.ids:
            self.ids[key] = len(table)
            table.append(dict(entry, id=len(table)))
        return self.ids[key]

    def capture(self, graph):
        self.extents = geometry.world_extents(graph) if self.check_noise else {}
        scene = graph.scene_eval
        meshes, lights, volumes = [], [], []
        self.frame = dict(camera=camera(scene, self), meshes=meshes, lights=lights, volumes=volumes)
        cache, shared = {}, {}
        for instance in graph.object_instances:
            obj = instance.object
            if not instance.show_self or obj.hide_render:
                continue
            matrix = instance.matrix_world.copy()
            identity = (obj.name_full, instance.parent.name_full if instance.parent else "",
                        tuple(instance.persistent_id) if instance.is_instance else ())
            linking = getattr(obj, "light_linking", None)
            if linking and (linking.receiver_collection or linking.blocker_collection):
                self.warn("UNSUPPORTED_LIGHT_LINKING", obj.name, "Light linking ignored.")
            if getattr(obj, "particle_systems", None):
                self.warn("UNSUPPORTED_HAIR_CURVES", obj.name, "Only mesh instances from particles are retained.")
            if obj.type == "LIGHT":
                lights.append(dict(light(obj, matrix, self, graph), key=identity, visible=True))
            elif obj.type in ("CURVES", "VOLUME", "POINTCLOUD", "GREASEPENCIL"):
                code = {"CURVES": "HAIR_CURVES", "VOLUME": "VDB_VOLUME"}.get(obj.type, obj.type)
                self.warn("UNSUPPORTED_" + code, obj.name, "Object omitted.", "Convert to mesh first.")
            elif obj.type in ("MESH", "CURVE", "SURFACE", "FONT", "META"):
                if not all(getattr(obj, "visible_" + ray, True) for ray in (
                        "camera", "diffuse", "glossy", "transmission", "shadow")):
                    self.warn("UNSUPPORTED_RAY_VISIBILITY", obj.name, "Individual ray visibility flags are ignored.")
                if surfaces.volume_only(obj, matrix, self, volumes):
                    continue
                key = obj.as_pointer()
                if key not in cache:
                    cache[key] = self.mesh_target(obj, graph, shared)
                if cache[key]:
                    meshes.append(dict(cache[key], key=identity, name=obj.name_full, visible=True,
                                       transform=geometry.transform(matrix, self.scale)))

    def mesh_target(self, obj, graph, shared):
        reusable = not self.args.frames and geometry.static_mesh(obj)
        data = obj.data.as_pointer(), obj.is_shadow_catcher
        if reusable and data in shared:
            self.reused += 1
            return shared[data]
        target = self.mesh(obj, graph)
        if reusable and target:
            shared[data] = target
        return target

    def mesh(self, obj, graph):
        mesh = obj.to_mesh(preserve_all_data_layers=True, depsgraph=graph)
        try:
            if not mesh or not mesh.polygons:
                self.warn("EMPTY_MESH", obj.name, "No renderable faces in the evaluated geometry.")
                return
            mats = [slot.material for slot in obj.material_slots] or [None]
            # Keep slot indices stable without processing unused materials.
            used = {0} if len(mats) == 1 else set(geometry.read(
                mesh.polygons, "material_index", 1, np.int32).ravel().clip(0, len(mats)-1))
            extent = self.extents.get(obj.data.as_pointer(), math.inf)
            items = [materials.plan(mat if i in used else None, mesh, obj.is_shadow_catcher, self, extent)
                     for i, mat in enumerate(mats)]
            # Vector attributes consume both free UV channels. Replan them
            # without attributes if another slot needs image coordinates.
            if any(item["maps"] for item in items):
                for i, item in enumerate(items):
                    if "graphVector" in item:
                        items[i] = materials.plan(mats[i], mesh, obj.is_shadow_catcher, self, extent, attributes=False)
            return self.commit_mesh(mesh, items, obj.name_full)
        finally:
            obj.to_mesh_clear()

    def commit_mesh(self, mesh, items, key):
        for item in items:
            if "document" in item:
                mtlx.save(item, self)
        target = {}

        def attributes():
            return geometry.attributes(mesh, self.scale, items, self.warn)

        if self.args.frames:
            target.update(self.deformations.store(key, attributes()))
        else:
            inputs = None
            if self.cache.enabled and not any(
                    k in item for item in items for k in ("attribute", "vertexColor", "graphInputs")):
                mixes = [item.get("islandMix") for item in items]
                mesh_key = reuse.mesh_digest(mesh, islands=any(mixes))
                if mesh_key:
                    inputs = (mesh_key, self.scale, mixes)
            packed = self.cache.compute(inputs, lambda: geometry.pack(attributes(), self.asset))
            target["geometry"] = self.register(self.geometries, packed)
        for item in items:
            item.pop("islandMix", None)
            item.pop("attribute", None)
            item.pop("graphInputs", None)
            item.pop("graphVector", None)
        target["materials"] = [self.register(self.materials, item) for item in items]
        return target

    def sample(self, number):
        scene = self.scene
        scene.frame_set(number)
        if scene.render.engine != Capture.bl_idname:
            scene.render.engine = Capture.bl_idname
        self.frame = None
        bpy.ops.render.render(scene=scene.name, layer=bpy.context.view_layer.name)
        if self.error:
            raise self.error
        if self.frame is None:
            raise RuntimeError(f"No render graph for frame {number}")
        return self.frame

    def run(self):
        start = time.monotonic()
        scene = self.scene
        if not scene.camera:
            raise ValueError("Assign a render camera before exporting.")
        r = scene.render
        fps = r.fps / r.fps_base
        if not fps.is_integer():
            self.warn("NON_INTEGER_FPS", scene.name, f"Rounded {fps} to {round(fps)} fps.")
        if getattr(scene, "compositing_node_group", None) or getattr(scene, "node_tree", None):
            self.warn("UNSUPPORTED_COMPOSITOR", scene.name, "Compositing is omitted.")
        editor = scene.sequence_editor
        strips = getattr(editor, "strips", getattr(editor, "sequences", None))
        if r.use_border or getattr(r, "use_motion_blur", False) or strips or len(scene.view_layers) > 1:
            self.warn("UNSUPPORTED_RENDER_SETTINGS", scene.name,
                      "Using the full active layer without sequencer, border crop or shutter integration.")
        for image in bpy.data.images:
            if image.source == "FILE" and image.filepath and not image.packed_file and not Path(
                    bpy.path.abspath(image.filepath, library=image.library)).is_file():
                self.warn("MISSING_IMAGE_FILE", image.name, image.filepath, "Relink this image before rendering.")
        size = [round(dim*r.resolution_percentage/100) for dim in (r.resolution_x, r.resolution_y)]
        if not 1 <= round(fps) <= 240:
            self.warn("FPS_LIMIT", scene.name, "Clamped output frame rate to the CLI range of 1–240 fps.")
        if max(size) > 8192 or size[0]*size[1] > 16777216:
            self.warn("OUTPUT_SIZE_LIMIT", scene.name, "Size exceeds CLI limits.", "Use --size with smaller dimensions.")
        if not 1 <= scene.cycles.max_bounces <= 20:
            self.warn("BOUNCE_LIMIT", scene.name, "Clamped bounces to the CLI range of 1–20.")
        output = dict(size=size, fps=min(240, max(1, round(fps))),
                      render=dict(bounces=max(1, min(20, scene.cycles.max_bounces))))
        still = scene.frame_current if self.args.still_frame == "auto" else int(self.args.still_frame)
        first = last = still
        if self.args.frames:
            match = re.fullmatch(r"(-?\d+)-(-?\d+)", self.args.frames)
            if not match:
                raise ValueError("Use --frames START-END")
            first, last = map(int, match.groups())
            if not 1 <= last-first+1 <= 100000:
                raise ValueError("Export between 1 and 100000 frames.")
            count = last-first+1
            duration = count / output["fps"]
            output["duration"] = math.nextafter(duration, 0) if duration * output["fps"] > count else duration
        scene.frame_set(first)
        output["display"] = display(scene, self)
        source = dict(file=bpy.data.filepath, blenderVersion=bpy.app.version_string,
                      unitScale=self.scale, frameStart=first, frameEnd=last, fps=fps, stillFrame=first)
        world = procedural.direct_world(scene, self)
        engine = r.engine
        bpy.utils.register_class(Capture)
        r.use_sequencer = r.use_compositing = False
        r.use_border = False
        try:
            frames = [self.sample(f) for f in range(first, last+1)]
        finally:
            r.engine = engine
            bpy.utils.unregister_class(Capture)
        if last > first:
            self.warn("STATIC_SETTINGS", scene.name, "World, volumes and display settings use the first frame.")
        combined = geometry.combine(frames)
        data = dict(version=1, source=source, output=output, world=world, materials=self.materials,
                    geometries=self.geometries, **combined)
        meshes = data["meshes"]
        if not meshes:
            self.warn("NO_RENDERABLE_MESH", scene.name, "The native worker requires at least one surface mesh.",
                      "Check render visibility and the active view layer.")
        stats = dict(meshCount=len(meshes), instanceCount=len(frames[0]["meshes"]),
                     sharedMeshHits=self.reused,
                     deformBytes=self.deformations.used, lightCount=len(data["lights"]),
                     triangles=sum(self.geometries[m["geometry"]]["indexCount"]//3 for m in frames[0]["meshes"]),
                     tier1Count=sum(m["tier"] == 1 for m in self.materials),
                     tier2Count=sum(m["tier"] == 2 for m in self.materials))
        manifest = json.dumps(data, indent=2, allow_nan=False).encode()
        stats.update(bytes=len(manifest)+sum(self.assets.values()), seconds=time.monotonic()-start)
        self.report(stats)
        reuse.atomic(self.root / "blender-scene.json", manifest)
        print("MuTracer", stats)

    def report(self, stats):
        stats["cache"] = self.cache.stats
        reuse.atomic(self.root / "report.json", json.dumps(dict(stats=stats, warnings=self.warnings), indent=2).encode())


job = Export(options())
# Publish a loadable scene last. An interrupted revision must not look complete.
(job.root / "blender-scene.json").unlink(missing_ok=True)
job.report(dict(incomplete=True))
with object_mode():
    job.run()
