"""Verified geometry cache and atomic asset writes."""
import hashlib
import json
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


def mesh_digest(mesh, *, islands=False):
    try:
        return evaluated_mesh(mesh, islands)
    except (AttributeError, ValueError, TypeError, RuntimeError):
        # Some Blender versions cannot bulk-read all corner attributes.
        return None


def evaluated_mesh(mesh, islands):
    # Hash the evaluated corners (including the actual unwrap), not object
    # names or revision counters. Vertex colors are handled outside this path.
    h = fingerprint()
    mesh.calc_loop_triangles()

    def add(collection, name, size, dtype=np.float32):
        h.update(len(collection).to_bytes(8, "little"))
        h.update(geometry.read(collection, name, size, dtype))

    add(mesh.vertices, "co", 3)
    if islands:
        add(mesh.edges, "vertices", 2, np.int32)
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
    return digest([islands, h.hexdigest(), list(mesh.texspace_location), list(mesh.texspace_size),
                   [(u.name, u.active, u.active_render) for u in mesh.uv_layers]])


class Cache:
    def __init__(self, export):
        self.export = export
        self.enabled = not export.args.no_cache
        self.checksums = {}
        self.root = export.root / ".mutracer-cache"
        self.stats = {"geometry": dict(hits=0, misses=0, skipped=0)}
        if self.enabled:
            scripts = [hashlib.sha256(Path(__file__).with_name(name + ".py").read_bytes()).hexdigest()
                       for name in ("reuse", "geometry", "export")]
            self.version = digest([scripts, bpy.app.version_string, str(bpy.app.build_hash),
                                   platform.system(), platform.machine(), platform.processor()])

    def compute(self, inputs, create):
        stats = self.stats["geometry"]
        if not self.enabled or inputs is None:
            stats["skipped"] += 1
            return create()
        key = digest([self.version, inputs])
        path = self.root / (key + ".json")
        if not self.export.args.refresh_cache:
            result = self.restore(path, key)
            if result is not None:
                stats["hits"] += 1
                return result
        stats["misses"] += 1
        before = len(self.export.warnings)
        result = create()
        name = result["file"]
        record = [key, result, self.checksums[name], self.export.warnings[before:]]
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
            saved, result, checksum_file, warnings = record
            if saved != key or digest(record) != checksum:
                return
            name = result["file"]
            if self.checksums.get(name) != checksum_file:
                relative = Path(name)
                if len(relative.parts) != 2 or relative.parts[0] != "geo":
                    return
                asset = self.export.root / relative
                if not verified(asset, checksum_file):
                    return
                self.export.assets[name] = asset.stat().st_size
                self.checksums[name] = checksum_file
        except (OSError, ValueError, KeyError, TypeError, RecursionError):
            return
        for warning in warnings:
            self.export.warn(**warning)
        return result
