"""Conservative subset of Blender shader sockets accepted by the native MaterialX loader."""
from dataclasses import dataclass
import math
import re
import xml.etree.ElementTree as ET

import surfaces

# Keep float32 spacing below 0.001 lattice cells, well below
# the range where Cycles changes its noise coordinates.
NOISE_COORD_LIMIT = 8192
# Bound even a linear graph by the native MaterialX dependency depth.
MAX_GRAPH_NODES = 64
TYPES = {"VALUE": "float", "VECTOR": "vector3", "RGBA": "color3"}
UNARY = {"ABSOLUTE": "abs", "FLOOR": "floor", "CEIL": "ceil", "SINE": "sin", "COSINE": "cos"}
BINARY = {"ADD": "add", "SUBTRACT": "subtract", "MULTIPLY": "multiply", "MINIMUM": "min",
          "MAXIMUM": "max", "POWER": "power"}
BLENDS = {"MIX": "mix", "ADD": "plus", "SUBTRACT": "minus", "SCREEN": "screen",
          "OVERLAY": "overlay", "DIFFERENCE": "difference"}


class Unsupported(Exception):
    """Reject a socket before publishing its graph."""


@dataclass
class Value:
    kind: str
    attrs: dict
    dependencies: frozenset = frozenset()


def literal(value, kind="float"):
    if kind.startswith(("color", "vector")):
        value = ", ".join(str(x) for x in value[:int(kind[-1])])
    return Value(kind, {"value": str(value)})


def connect(parent, name, value):
    ET.SubElement(parent, "input", name=name, type=value.kind, **value.attrs)


class Graph:
    def __init__(self, export, extent):
        self.extent = extent
        self.export = export
        self.xml = ET.Element("materialx", version="1.39", colorspace="lin_rec709")
        self.cache = {}
        self.images = {}
        self.uv = None

    def node(self, op, kind="float", **inputs):
        if len(self.xml) >= MAX_GRAPH_NODES:
            raise Unsupported("graph node limit")
        name = f"n{len(self.xml)}"
        element = ET.SubElement(self.xml, op, name=name, type=kind)
        dependencies = {op} if op in ("texcoord", "position", "normal", "normalmap", "image") else set()
        for port, value in inputs.items():
            if not isinstance(value, Value):
                value = literal(value)
            dependencies.update(value.dependencies)
            connect(element, port.rstrip("_"), value)
        return Value(kind, {"nodename": name}, frozenset(dependencies))

    def extract(self, value, index):
        return self.node("extract", in_=value, index=literal(index, "integer"))

    def convert(self, value, kind):
        if value.kind == kind:
            return value
        if kind == "float":
            if value.kind == "color3":
                gray = self.node("luminance", "color3", in_=value,
                                 lumacoeffs=literal((.2126, .7152, .0722), "color3"))
                return self.extract(gray, 0)
            return self.node("dotproduct", in1=self.convert(value, "vector3"),
                             in2=literal([1/3]*3, "vector3"))
        return self.node("convert", kind, in_=value)

    def read(self, socket):
        kind = TYPES.get(socket.type)
        if not kind:
            raise Unsupported(socket.name)
        if not socket.is_linked:
            return literal(socket.default_value, kind)
        link = socket.links[0]
        if link.is_muted or not link.is_valid:
            raise Unsupported(socket.name)
        out = link.from_socket
        key = out.as_pointer()
        if key not in self.cache:
            node = out.node
            if node.mute or not out.enabled or any(i.is_linked and not i.enabled for i in node.inputs):
                raise Unsupported(node.name)
            self.cache[key] = self.translate(node, out)
        return self.convert(self.cache[key], kind)

    def texcoord(self):
        if self.uv is None:
            self.uv = self.node("texcoord", "vector2")
        return self.uv

    def coordinate(self, node, out):
        if node.from_instancer:
            raise Unsupported(node.name)
        if out.name == "UV":
            return self.convert(self.texcoord(), "vector3")
        if out.name == "Normal":
            v = self.node("normal", "vector3")
        elif out.name == "Object" and not node.object:
            return self.position("object")
        else:
            raise Unsupported(out.name)
        return self.blender_axes(v)

    def position(self, space):
        v = self.node("position", "vector3", space=literal(space, "string"))
        if self.export.scale != 1:
            v = self.node("divide", "vector3", in1=v, in2=self.export.scale)
        return self.blender_axes(v)

    def blender_axes(self, v):
        # Undo geometry.rotate's Blender-to-Y-up basis change.
        return self.node("combine3", "vector3", in1=self.extract(v, 0),
                         in2=self.node("multiply", in1=self.extract(v, 2), in2=-1), in3=self.extract(v, 1))

    def noise(self, node, out):
        # Unconnected Vector uses Generated coordinates, not a constant or world position.
        vector = node.inputs["Vector"]
        if (out.type != "VALUE" or out.identifier not in ("Fac", "Factor")
                or node.noise_dimensions != "3D" or getattr(node, "noise_type", None) != "FBM"
                or not hasattr(node, "normalize") or not vector.is_linked
                or any(i.is_linked and i != vector for i in node.inputs)):
            raise Unsupported(node.name)
        link = vector.links[0]
        if (link.is_muted or not link.is_valid or link.from_node.mute or link.from_node.type != "NEW_GEOMETRY"
                or link.from_socket.name != "Position"):
            raise Unsupported("Noise requires Geometry Position")
        scale, detail, roughness, lacunarity, distortion = (
            node.inputs[k].default_value for k in ("Scale", "Detail", "Roughness", "Lacunarity", "Distortion"))
        if (distortion != 0 or not 0 <= detail <= 15 or not 0 <= roughness <= 1
                or not 0 < lacunarity <= 16 or not math.isfinite(scale)):
            raise Unsupported("Noise parameters")
        frequency = abs(scale) * max(1, lacunarity) ** math.ceil(detail)
        if not self.extent * frequency < NOISE_COORD_LIMIT:
            raise Unsupported("Noise coordinate range")

        position = self.node("multiply", "vector3", in1=self.position("world"), in2=scale)

        def fbm(count):
            amplitude = 1
            if node.normalize:
                amplitude = .5 / sum(roughness ** i for i in range(count))
            return self.node("fractal3d", position=position, octaves=literal(count, "integer"),
                             lacunarity=lacunarity, diminish=roughness, amplitude=amplitude)

        count = int(detail) + 1
        result = fbm(count)
        fraction = detail % 1
        if fraction:
            # Each endpoint has its own normalization before interpolation.
            result = self.node("mix", bg=result, fg=fbm(count + 1), mix=fraction)
        return self.node("add", in1=result, in2=.5) if node.normalize else result

    def mapping(self, node):
        vector, location, rotation, scale = node.inputs
        if node.vector_type != "POINT":
            raise Unsupported(node.name)
        v = self.read(vector)
        x, y, z = rotation.default_value
        sx, sy, sz = scale.default_value
        dx, dy, dz = location.default_value
        if x or y or not sx or not sy or any(s.is_linked for s in (location, rotation, scale)):
            # In 3D the rotate3d angle is clockwise, unlike place2d.
            v = self.node("multiply", "vector3", in1=v, in2=self.read(scale))
            angles = self.read(rotation)
            for index, axis in enumerate(((1, 0, 0), (0, 1, 0), (0, 0, 1))):
                angle = self.node("multiply", in1=self.extract(angles, index), in2=-180/math.pi)
                v = self.node("rotate3d", "vector3", in_=v, axis=literal(axis, "vector3"), amount=angle)
            return self.node("add", "vector3", in1=v, in2=self.read(location))
        # place2d divides by scale, rotates counterclockwise, then subtracts offset.
        xy = self.node("place2d", "vector2", texcoord=self.convert(v, "vector2"),
                       scale=literal((1/sx, 1/sy), "vector2"), rotate=math.degrees(z),
                       offset=literal((-dx, -dy), "vector2"))
        height = self.node("add", in1=self.node("multiply", in1=self.extract(v, 2), in2=sz), in2=dz)
        return self.node("combine3", "vector3", in1=self.extract(xy, 0), in2=self.extract(xy, 1), in3=height)

    def image(self, node, out):
        key = node.as_pointer()
        if key not in self.images:
            wrap = {"REPEAT": "periodic", "MIRROR": "mirror", "EXTEND": "clamp"}.get(node.extension)
            if (not wrap or node.projection != "FLAT" or node.interpolation != "Linear"
                    or not node.image or node.image.source != "FILE"):
                raise Unsupported(node.name)
            spec = surfaces.image_map(node, self.export, encoded_only=True)
            if not spec:
                raise Unsupported(node.name)
            path = spec["file"]
            vector = node.inputs["Vector"]
            uv = self.convert(self.read(vector), "vector2") if vector.is_linked else self.texcoord()
            # Blender starts at the lower left. Flip only after all UV transforms.
            uv = self.node("place2d", "vector2", texcoord=uv, scale=literal((1, -1), "vector2"),
                           offset=literal((0, -1), "vector2"))
            address = literal(wrap, "string")
            self.images[key] = self.node("image", "color4", texcoord=uv,
                                         file=literal(path if path.startswith("file:") else "../"+path, "filename"),
                                         uaddressmode=address, vaddressmode=address)
            if spec["colorSpace"] == "srgb":
                self.xml[-1].set("colorspace", "srgb_texture")
        rgba = self.images[key]
        if out.name == "Alpha":
            return literal(1) if node.image.alpha_mode == "NONE" else self.extract(rgba, 3)
        return self.convert(rgba, "color3")

    def math(self, node, args):
        op = node.operation
        a = args[0]
        if op in UNARY:
            result = self.node(UNARY[op], in_=a)
        elif op in BINARY:
            result = self.node(BINARY[op], in1=a, in2=args[1])
        elif op == "ROUND":
            result = self.node("floor", in_=self.node("add", in1=a, in2=.5))
        elif op == "SQRT":
            result = self.node("sqrt", in_=self.node("max", in1=a, in2=0))
        elif op in ("DIVIDE", "MODULO"):
            b = args[1]
            divisor = self.node("ifequal", value1=b, value2=0, in1=1, in2=b)
            if op == "MODULO":
                magnitude = self.node("modulo", in1=self.node("abs", in_=a), in2=self.node("abs", in_=divisor))
                value = self.node("multiply", in1=self.node("sign", in_=a), in2=magnitude)
            else:
                value = self.node("divide", in1=a, in2=divisor)
            result = self.node("ifequal", value1=b, value2=0, in1=0, in2=value)
        else:
            raise Unsupported(op)
        return self.node("clamp", in_=result) if node.use_clamp else result

    def ramp(self, node, out, factor):
        ramp = node.color_ramp
        stops = list(ramp.elements)
        if (ramp.color_mode != "RGB" or ramp.interpolation not in ("LINEAR", "CONSTANT")
                or not 2 <= len(stops) <= 4):
            raise Unsupported(node.name)

        def color(stop):
            return literal(stop.alpha) if out.name == "Alpha" else literal(stop.color, "color3")

        result = color(stops[0])
        for left, right in zip(stops, stops[1:]):
            if right.position <= left.position:
                raise Unsupported(node.name)
            if ramp.interpolation == "CONSTANT":
                result = self.node("ifgreater", result.kind, value1=right.position, value2=factor,
                                   in1=result, in2=color(right))
            else:
                t = self.node("remap", in_=factor, inlow=left.position, inhigh=right.position)
                result = self.node("mix", result.kind, bg=result, fg=color(right), mix=self.node("clamp", in_=t))
        return result

    def mix(self, node, factor, a, b):
        legacy = node.type == "MIX_RGB"
        if legacy and node.use_alpha:
            raise Unsupported(node.name)
        if legacy or node.clamp_factor:
            factor = self.node("clamp", factor.kind, in_=factor)
        kind = a.kind
        op = node.blend_type if kind == "color3" else "MIX"
        if op in BLENDS:
            result = self.node(BLENDS[op], kind, bg=a, fg=b, mix=factor)
        elif op == "MULTIPLY":
            result = self.node("mix", kind, bg=a, fg=self.node("multiply", kind, in1=a, in2=b), mix=factor)
        elif op in ("DODGE", "BURN"):
            # Blender applies the factor to the divisor, not to the final blend.
            dodge = op == "DODGE"
            white = literal([1]*3, kind)
            f = self.node("multiply", kind, in1=b if dodge else self.node("invert", kind, in_=b), in2=factor)
            divisor = self.node("max", kind, in1=self.node("subtract", kind, in1=white, in2=f), in2=1e-8)
            ratio = self.node("divide", kind, in1=a if dodge else self.node("invert", kind, in_=a), in2=divisor)
            result = self.node("clamp", kind, in_=ratio if dodge else self.node("invert", kind, in_=ratio))
        else:
            raise Unsupported(op)
        clamp = node.use_clamp if legacy else kind == "color3" and node.clamp_result
        return self.node("clamp", kind, in_=result) if clamp else result

    def translate(self, node, out):
        op = node.type
        if op in ("VALUE", "RGB"):
            return literal(out.default_value, TYPES[out.type])
        if op == "TEX_COORD":
            return self.coordinate(node, out)
        if op == "MAPPING":
            return self.mapping(node)
        if op == "NEW_GEOMETRY":
            raise Unsupported(f"Geometry.{out.name}")
        if op == "TEX_NOISE":
            return self.noise(node, out)
        if op == "TEX_IMAGE":
            return self.image(node, out)
        if op == "NORMAL_MAP" and node.space == "TANGENT" and not node.uv_map:
            return self.node("normalmap", "vector3", in_=self.convert(self.read(node.inputs["Color"]), "vector3"),
                             scale=self.read(node.inputs["Strength"]))
        if op in ("SEPARATE_COLOR", "COMBINE_COLOR") and node.mode != "RGB":
            raise Unsupported(node.name)
        if op in ("SEPARATE_COLOR", "SEPXYZ"):
            return self.extract(self.read(node.inputs[0]), list(node.outputs).index(out))
        if op in ("COMBINE_COLOR", "COMBXYZ"):
            a, b, c = [self.read(i) for i in node.inputs]
            return self.node("combine3", TYPES[out.type], in1=a, in2=b, in3=c)
        if op == "VALTORGB":
            return self.ramp(node, out, self.read(node.inputs[0]))
        if op == "RGBTOBW":
            return self.convert(self.read(node.inputs[0]), "float")
        if op == "MATH":
            return self.math(node, [self.read(i) for i in node.inputs if i.enabled])
        if op == "MAP_RANGE" and node.interpolation_type in ("LINEAR", "SMOOTHSTEP"):
            sockets = [i for i in node.inputs if i.enabled]
            # remap divides by the source range. Reject ambiguous or zero widths.
            low, high = sockets[1:3]
            if low.is_linked or high.is_linked:
                raise Unsupported(node.name)
            a, b = low.default_value, high.default_value
            if a == b or (low.type == "VECTOR" and any(x == y for x, y in zip(a, b))):
                raise Unsupported(node.name)
            value, low, high, start, end = map(self.read, sockets)
            kind = value.kind
            t = self.node("remap", kind, in_=value, inlow=low, inhigh=high)
            if node.interpolation_type == "SMOOTHSTEP":
                t = self.node("smoothstep", kind, in_=t)
            elif node.clamp:
                t = self.node("clamp", kind, in_=t)
            return self.node("mix", kind, bg=start, fg=end, mix=t)
        if op == "CLAMP":
            value, low, high = [self.read(i) for i in node.inputs]
            if node.clamp_type == "RANGE":
                low, high = self.node("min", in1=low, in2=high), self.node("max", in1=low, in2=high)
            return self.node("clamp", in_=value, low=low, high=high)
        if op in ("MIX", "MIX_RGB"):
            return self.mix(node, *(self.read(i) for i in node.inputs if i.enabled))
        if op == "INVERT":
            factor, color = [self.read(i) for i in node.inputs]
            return self.node("mix", "color3", bg=color, fg=self.node("invert", "color3", in_=color), mix=factor)
        if op == "HUE_SAT":
            hue, saturation, value, factor, color = [self.read(i) for i in node.inputs]
            amount = self.node("combine3", "vector3", in1=self.node("subtract", in1=hue, in2=.5),
                               in2=saturation, in3=value)
            adjusted = self.node("hsvadjust", "color3", in_=color, amount=amount)
            return self.node("mix", "color3", bg=color, fg=adjusted, mix=factor)
        if op == "BRIGHTCONTRAST":
            color, bright, contrast = [self.read(i) for i in node.inputs]
            adjusted = self.node("contrast", "color3", in_=color, amount=self.node("add", in1=contrast, in2=1))
            return self.node("max", "color3", in1=self.node("add", "color3", in1=adjusted, in2=bright), in2=0)
        raise Unsupported(node.name)

    def terminal(self, key, socket, emission):
        field = surfaces.FIELDS.get(key, (None,))[0]
        if key == "Normal" and surfaces.source(socket).type == "NORMAL_MAP":
            field = "geometryNormal"
        if not field or field.startswith("subsurface") or field in ("thinWalled", "specularAnisotropyRotation"):
            raise Unsupported(key)
        value = self.read(socket)
        if field == "geometryOpacity" and value.dependencies.intersection(("normal", "normalmap")):
            raise Unsupported("Shading frame in opacity")
        # Native light sampling cannot evaluate varying graph emission or
        # coat absorption. Uniform expressions fold in load.materialX.
        lit_coat = field in ("coatColor", "coatWeight") and emission and (
            emission.is_linked or emission.default_value > 0)
        if value.dependencies and (field.startswith("emission") or lit_coat):
            raise Unsupported("Varying emission or emissive coat")
        if field in ("specularWeight", "thinFilmThickness"):
            value = self.node("multiply", in1=value, in2=2 if field == "specularWeight" else .001)
        return re.sub("[A-Z]", lambda m: "_"+m.group().lower(), field), value

    def surface(self, ports, params):
        if "geometry_opacity" in ports:
            params["alphaMode"] = "blend"
        if "thin_film_thickness" in ports:
            params["thinFilmWeight"] = 1
        surface = ET.SubElement(self.xml, "open_pbr_surface", name="surface", type="surfaceshader")
        for name, value in ports.items():
            connect(surface, name, value)
        material = ET.SubElement(self.xml, "surfacematerial", name="material", type="material")
        ET.SubElement(material, "input", name="surfaceshader", type="surfaceshader", nodename="surface")
        return self.xml


def translate(mat, item, export, kept, extent, color, *, rebake_normals=False):
    out = surfaces.output(mat)
    shader = surfaces.source(out.inputs["Surface"]) if out else None
    if not shader or shader.mute:
        return set()
    if surfaces.source(out.inputs["Displacement"]):
        extent = math.inf
    graph = Graph(export, extent)
    emission = shader.inputs.get("Emission Strength")
    partial = shader.type not in ("BSDF_PRINCIPLED", "EMISSION")
    if partial:
        # A shared color is independent of the Mix Shader weight. Leave
        # coverage, normals and all other closure inputs to the bake planner.
        if not color or "Base Color" in kept or "map" in item["maps"]:
            return set()
        inputs = {"Base Color": color}
    else:
        aliases = {"Color": "Emission Color", "Strength": "Emission Strength"}
        inputs = {aliases.get(s.name, s.name): s for s in shader.inputs if s.is_linked and s.name not in kept}
    if not inputs:
        return set()
    ports, rejected = {}, []
    if rebake_normals:
        rejected.append("normals in the new UV frame")
    if any(s.is_linked and s.name != "Surface" for s in out.inputs):
        rejected.append("additional material outputs")
    for key, socket in inputs.items():
        try:
            ports[key] = graph.terminal(key, socket, emission)
        except (Unsupported, RecursionError) as error:
            rejected.append(f"{key} ({error})")
            # An incomplete branch must not consume the budget of later ports.
            graph = Graph(export, extent)
            ports = {k: graph.terminal(k, inputs[k], emission) for k in ports}
    if not rejected:
        if not partial:
            item.update(tier=2, maps={})
    else:
        if export.args.bake_mode != "never":
            export.warn("MTLX_FALLBACK_TO_BAKE", item["name"], "Unsupported inputs: " + ", ".join(rejected))
        # Bake normals in the new UV frame and emission as a unit.
        independent = [k for k in ports if k not in ("Normal", "Coat Normal", "Emission Strength", "Emission Color")
                       and surfaces.FIELDS[k][1] not in item["maps"]]
        if len(independent) != len(ports):
            graph = Graph(export, extent)
            ports = {k: graph.terminal(k, inputs[k], emission) for k in independent}
    if ports:
        item["document"] = graph.surface(dict(ports.values()), item["openPbr"])
    return set(ports)


def save(item, export, uv_channel):
    # A neighbouring baked material can move the original UV set to UV1.
    document = item.pop("document")
    for coord in document.findall("texcoord"):
        connect(coord, "index", literal(uv_channel, "integer"))
    ET.indent(document)
    item["mtlx"] = export.asset("mtlx", ET.tostring(document, encoding="utf-8"), ".mtlx")
