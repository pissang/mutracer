"""Preview approximations expressed with MuTracer's existing MaterialX operations."""
import math
import xml.etree.ElementTree as ET

from mtlx import Graph, NOISE_COORD_LIMIT, Unsupported, Value, literal


class PreviewGraph(Graph):
    # A bump needs two more evaluations of its height branch. Bound the
    # expanded DAG including all layers, even when groups are nested.
    step = .0001
    limit = 1024
    ramp_limit = 8
    ramps = (*Graph.ramps, "EASE")

    def __init__(self, export, extent, mesh, normal_weight):
        super().__init__(export, extent)
        self.mesh = mesh
        self.normal_weight = normal_weight
        self.groups = ()
        self.offset = None
        self.basis = None
        self.positions = {}
        self.notes = set()
        self.inputs = {}
        self.bricks = {}
        self.shadow = None
        self.ray_dependent = False

    def report(self, item):
        if self.inputs:
            item["graphInputs"] = self.inputs
            if self.inputs.get(1) and self.mesh.attributes[self.inputs[1]].data_type == "FLOAT_VECTOR":
                item["graphVector"] = self.inputs[1]
        if self.notes:
            self.export.warn("PREVIEW_MATERIAL", item["name"], "Approximate " + ", ".join(sorted(self.notes)) + ".",
                             "Omit --bake-preview or force baking for this material.")

    def socket_key(self, out):
        return self.groups, self.offset, self.shadow, out.as_pointer()

    def group(self, node, out):
        previous = self.groups
        if node.type == "GROUP":
            if not node.node_tree or len(previous) >= 8:
                raise Unsupported("nested node group")
            target = next((n for n in node.node_tree.nodes if n.type == "GROUP_OUTPUT" and n.is_active_output), None)
            parents = (*previous, node)
        else:
            target = previous[-1] if previous else None
            parents = previous[:-1]
        socket = next((s for s in target.inputs if s.identifier == out.identifier), None) if target else None
        if not socket or not socket.enabled or target.mute:
            raise Unsupported("group socket")
        self.groups = parents
        try:
            return self.read(socket)
        finally:
            self.groups = previous

    def position(self, space):
        key = space, self.offset
        if key not in self.positions:
            v = self.node("position", "vector3", space=literal(space, "string"))
            if self.export.scale != 1:
                v = self.node("divide", "vector3", in1=v, in2=self.export.scale)
            if self.offset is not None:
                delta = self.basis[self.offset]
                if space == "object":
                    delta = self.node("transformvector", "vector3", in_=delta,
                                      fromspace=literal("world", "string"), tospace=literal("object", "string"))
                v = self.node("add", "vector3", in1=v, in2=delta)
            self.positions[key] = self.blender_axes(v)
        return self.positions[key]

    def noise(self, node, out):
        vector, scale, detail, roughness, lacunarity, distortion = self.noise_parameters(node)
        frequency = abs(scale)*max(1, lacunarity)**math.ceil(detail)
        # Leave headroom for transformed coordinates and reject extreme
        # frequencies where a float32 lattice is no longer meaningful.
        span = self.extent*frequency
        if out.type not in ("VALUE", "RGBA") or not span < 2**20 or not math.isfinite(distortion):
            raise Unsupported("Noise coordinate range")
        if span >= NOISE_COORD_LIMIT or vector.links[0].from_node.type != "NEW_GEOMETRY":
            self.notes.add("high-frequency noise coordinates")
        coords = self.read(vector)
        if "position" not in coords.dependencies:
            raise Unsupported("Noise coordinates")
        position = self.node("multiply", "vector3", in1=coords, in2=scale)
        if distortion:
            delta = self.node("noise3d", "vector3", position=position, amplitude=distortion)
            position = self.node("add", "vector3", in1=position, in2=delta)
            self.notes.add("noise distortion")
        if out.type == "RGBA":
            self.notes.add("noise color")
        return self.fractal(node, position, detail, roughness, lacunarity,
                            "color3" if out.type == "RGBA" else "float")

    def voronoi(self, node, out):
        vector = node.inputs["Vector"]
        edge = node.feature == "DISTANCE_TO_EDGE"
        if (out.name != "Distance" or node.voronoi_dimensions != "3D" or not vector.is_linked
                or any(i.is_linked and i != vector for i in node.inputs)
                or not node.inputs.get("Detail") or node.inputs["Detail"].default_value != 0
                or getattr(node, "normalize", False)
                or not edge and (node.feature != "F1" or node.distance != "EUCLIDEAN")):
            raise Unsupported(node.name)
        p = self.node("multiply", "vector3", in1=self.read(vector), in2=self.read(node.inputs["Scale"]))
        distances = self.node("worleynoise3d", "vector2" if edge else "float", position=p,
                              jitter=self.read(node.inputs["Randomness"]))
        self.notes.add("Voronoi cells")
        if not edge:
            return distances
        gap = self.node("subtract", in1=self.extract(distances, 1), in2=self.extract(distances, 0))
        return self.node("multiply", in1=gap, in2=.5)

    def brick(self, node, out):
        key = self.groups, self.offset, self.shadow, node.as_pointer()
        if key not in self.bricks:
            v = node.inputs["Vector"]
            if not v.is_linked or any(i.is_linked and i != v for i in node.inputs):
                raise Unsupported(node.name)
            def number(name):
                return node.inputs[name].default_value
            w, h, margin = map(number, ("Brick Width", "Row Height", "Mortar Size"))
            if min(w, h, node.squash, node.squash_frequency, node.offset_frequency) <= 0 or margin < 0:
                raise Unsupported(node.name)
            p = self.node("multiply", "vector3", in1=self.read(v), in2=number("Scale"))
            x, y = self.extract(p, 0), self.extract(p, 1)
            row = self.node("floor", in_=self.node("divide", in1=y, in2=h))

            def periodic(frequency, value, other):
                return self.node("ifequal", value1=self.node("modulo", in1=row, in2=frequency),
                                 value2=0, in1=value, in2=other)

            width = periodic(node.squash_frequency, w*node.squash, w)
            shift = self.node("multiply", in1=width, in2=periodic(node.offset_frequency, node.offset, 0))
            x = self.node("add", in1=x, in2=shift)

            def border(coord, size):
                d = self.node("modulo", in1=coord, in2=size)
                return self.node("min", in1=d, in2=self.node("subtract", in1=size, in2=d))

            d = self.node("min", in1=border(x, width), in2=border(y, h))
            smooth = number("Mortar Smooth")
            if smooth and margin:
                mask = self.node("invert", in_=self.node("smoothstep", in_=d, low=margin*(1-smooth), high=margin))
            else:
                mask = self.node("ifgreater", value1=margin, value2=d, in1=1, in2=0)
            self.bricks[key] = mask, x, width, row
            self.notes.add("brick tint and mortar")
        mask, x, width, row = self.bricks[key]
        if out.type == "VALUE":
            return mask
        col = self.node("floor", in_=self.node("divide", in1=x, in2=width))
        tile = self.node("combine3", "vector3", in1=col, in2=row, in3=0)
        tint = self.node("add", in1=self.node("cellnoise3d", position=tile), in2=self.read(node.inputs["Bias"]))
        a, b, mortar = (self.read(node.inputs[k]) for k in ("Color1", "Color2", "Mortar"))
        color = self.node("mix", "color3", bg=a, fg=b, mix=self.node("clamp", in_=tint))
        return self.node("mix", "color3", bg=color, fg=mortar, mix=mask)

    def bump(self, node):
        height, normal = node.inputs["Height"], node.inputs["Normal"]
        if (self.offset is not None or not height.is_linked or getattr(node, "space", "WORLD") != "WORLD"
                or any(i.is_linked and i.name == "Filter Width" for i in node.inputs)):
            raise Unsupported("Bump settings")
        # Use a fixed world-space footprint in Blender units. A hit shader
        # has no screen derivatives. Reuse the displaced samples across layers.
        step = self.step
        if self.basis is None:
            n = self.node("normal", "vector3", space=literal("world", "string"))
            axis = self.node("ifgreater", "vector3", value1=self.node("abs", in_=self.extract(n, 2)),
                             value2=.9, in1=literal((1, 0, 0), "vector3"), in2=literal((0, 0, 1), "vector3"))
            u = self.node("normalize", "vector3", in_=self.node("crossproduct", "vector3", in1=axis, in2=n))
            v = self.node("crossproduct", "vector3", in1=n, in2=u)
            self.basis = [self.node("multiply", "vector3", in1=t, in2=step) for t in (u, v)]
            self.frame = n, u, v
        n, u, v = self.frame
        if normal.is_linked:
            n = self.read(normal)
        center = self.read(height)
        if not center.dependencies:
            # A spatially constant height has an identically zero gradient.
            return n
        if "attribute" in center.dependencies:
            if center.dependencies != {"attribute"}:
                raise Unsupported("mixed attribute height")
            self.notes.add("attribute XY slopes in a unit tangent frame")
            u, v = (self.node(axis, "vector3", space=literal("world", "string"))
                    for axis in ("tangent", "bitangent"))
        elif "position" not in center.dependencies or center.dependencies.intersection(("texcoord", "image")):
            raise Unsupported("Bump needs a position-based height")
        slopes = []
        try:
            for i, direction in enumerate((u, v)):
                self.offset = i
                diff = self.node("subtract", in1=self.read(height), in2=center)
                slopes.append(self.node("multiply", "vector3", in1=direction, in2=diff))
        finally:
            self.offset = None
        grad = self.node("add", "vector3", in1=slopes[0], in2=slopes[1])
        amount = self.node("multiply", in1=self.read(node.inputs["Distance"]),
                           in2=self.node("clamp", in_=self.read(node.inputs["Strength"])))
        scale = self.node("multiply", in1=amount, in2=(1 if node.invert else -1)/step)
        self.notes.add("Bump slopes and filtering")
        delta = self.node("multiply", "vector3", in1=grad, in2=scale)
        return self.node("normalize", "vector3", in_=self.node("add", "vector3", in1=n, in2=delta))

    def texcoord(self):
        if self.inputs.get(1) and self.mesh.attributes[self.inputs[1]].data_type == "FLOAT_VECTOR":
            raise Unsupported("attribute chart conflicts with texture coordinates")
        return super().texcoord()

    def channel(self, name, index):
        if not self.mesh or self.mesh.uv_layers or index in self.inputs and self.inputs[index] != name:
            raise Unsupported("no free attribute channel")
        self.inputs[index] = name
        return self.extract(self.node("texcoord", "vector2", index=literal(1, "integer")), index)

    def coverage(self, shader, bsdf):
        # Specialize only the visibility predicate. Other ray queries still fall back.
        def evaluate(shadow):
            self.shadow = shadow
            factor = self.read(shader.inputs[0])
            alpha = self.read(bsdf.inputs["Alpha"])
            if (factor.dependencies | alpha.dependencies).intersection(("normal", "normalmap", "bump")):
                raise Unsupported("Shading frame in opacity")
            factor = self.node("clamp", in_=factor, low=0, high=1)
            if shader.inputs[1].links[0].from_node == bsdf:
                factor = self.node("subtract", in1=1, in2=factor)
            return self.node("multiply", in1=factor, in2=alpha)

        try:
            ports = {"geometry_opacity": evaluate(False)}
            if self.ray_dependent:
                ports["shadow_opacity"] = evaluate(True)
            return ports
        finally:
            self.shadow = None

    def translate(self, node, out):
        op = node.type
        if op == "LIGHT_PATH" and out.name == "Is Shadow Ray" and self.shadow is not None:
            self.ray_dependent = True
            return literal(int(self.shadow))
        if op in ("GROUP", "GROUP_INPUT"):
            return self.group(node, out)
        if op == "NEW_GEOMETRY":
            if out.name == "Position":
                return self.position("world")
            if out.name == "Normal":
                self.notes.add("interpolated normals")
                return self.blender_axes(self.node("normal", "vector3", space=literal("world", "string")))
            if out.name == "Random Per Island":
                self.notes.add("island seeds")
                return self.channel(None, 0)
        if op == "ATTRIBUTE" and self.mesh and node.attribute_type == "GEOMETRY":
            layer = self.mesh.attributes.get(node.attribute_name)
            if layer and layer.domain in ("POINT", "CORNER"):
                if layer.data_type == "FLOAT" and out.type == "VALUE":
                    return self.channel(layer.name, 1)
                if layer.data_type == "FLOAT_VECTOR" and out.type == "VECTOR":
                    if self.uv is not None:
                        raise Unsupported("attribute chart conflicts with texture coordinates")
                    z = self.channel(layer.name, 1)
                    xy = self.node("texcoord", "vector2", index=literal(0, "integer"))
                    xyz = self.node("combine3", "vector3", in1=self.extract(xy, 0), in2=self.extract(xy, 1), in3=z)
                    if self.offset is not None:
                        dv = [0, 0, 0]
                        dv[self.offset] = self.step
                        xyz = self.node("add", "vector3", in1=xyz, in2=literal(dv, "vector3"))
                    return Value("vector3", xyz.attrs, frozenset({"attribute"}))
        if op == "BUMP":
            result = self.bump(node)
            return Value(result.kind, result.attrs, result.dependencies | {"bump"})
        if op == "TEX_BRICK":
            return self.brick(node, out)
        if op == "TEX_VORONOI":
            return self.voronoi(node, out)
        if op == "VECT_MATH" and node.operation in ("MULTIPLY", "ADD", "SUBTRACT"):
            a, b = (self.read(i) for i in node.inputs if i.enabled)
            return self.node(node.operation.lower(), "vector3", in1=a, in2=b)
        if op == "MATH" and node.operation == "GREATER_THAN":
            return self.node("ifgreater", value1=self.read(node.inputs[0]), value2=self.read(node.inputs[1]),
                             in1=1, in2=0)
        return super().translate(node, out)

    def mix_normal(self, value, weight):
        self.notes.add("mixed surface normals")
        smooth = self.node("normal", "vector3", space=literal("world", "string"))
        mixed = self.node("mix", "vector3", bg=smooth, fg=value, mix=weight)
        return self.node("normalize", "vector3", in_=mixed)

    def terminal(self, key, socket, emission):
        if key in ("Normal", "Coat Normal") and socket.links[0].from_node.type in ("BUMP", "GROUP"):
            normal = self.read(socket)
            if "bump" in normal.dependencies and not normal.dependencies.intersection(("normalmap", "image")):
                if self.normal_weight is not None:
                    normal = self.mix_normal(normal, self.normal_weight)
                return ("coat_normal" if key == "Coat Normal" else "geometry_normal"), normal
        if key == "Normal" and self.normal_weight is not None:
            raise Unsupported("mixed normals")
        return super().terminal(key, socket, emission)


class WorldGraph(PreviewGraph):
    """Evaluate the world at a direction, independent of scene units and translation."""

    def __init__(self, export, camera):
        super().__init__(export, 1, None, None)
        self.camera = camera
        self.camera_switch = False

    def translate(self, node, out):
        if node.type == "TEX_COORD" and out.name == "Generated":
            return self.blender_axes(self.node("position", "vector3", space=literal("world", "string")))
        if node.type == "LIGHT_PATH" and out.name == "Is Camera Ray":
            self.camera_switch = True
            return literal(int(self.camera))
        if node.type in ("NEW_GEOMETRY", "TEX_COORD", "BUMP", "TEX_IMAGE", "NORMAL_MAP", "ATTRIBUTE"):
            raise Unsupported(node.name)
        return super().translate(node, out)

    def document(self, background):
        color = self.read(background.inputs["Color"])
        strength = self.read(background.inputs["Strength"])
        radiance = self.node("multiply", "color3", in1=color, in2=strength)
        if radiance.dependencies != {"position"}:
            raise Unsupported("World requires a procedural direction")
        return ET.tostring(self.surface({"emission_color": radiance}, {}), encoding="utf-8")


def world_graph(scene, export):
    from surfaces import output, source
    world = scene.world
    out = output(world)
    if not out or out.mute or out.inputs["Volume"].is_linked:
        return
    surface = out.inputs["Surface"]
    background = source(surface)
    if (not background or background.type != "BACKGROUND" or background.mute
            or surface.links[0].is_muted or not surface.links[0].is_valid):
        return
    try:
        graph = WorldGraph(export, False)
        lighting = graph.document(background)
        separate = graph.camera_switch and not scene.render.film_transparent
        camera = WorldGraph(export, True).document(background) if separate else None
    except (Unsupported, RecursionError):
        return
    export.warn("WORLD_APPROXIMATION", world.name,
                "Directional world graph with uniform map sampling. Procedural patterns can differ from Cycles.",
                "Omit --bake-preview for a Cycles panorama.")
    return dict(mode="graph", filmTransparent=scene.render.film_transparent,
                radianceGraph=export.asset("env", lighting, ".mtlx"),
                cameraGraph=export.asset("env", camera, ".mtlx") if camera else None)
