"""Resolve direct material inputs, editable graphs and per-channel fallbacks."""
import numpy as np

import mtlx
import surfaces
from surfaces import FIELDS, output, source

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
                    "Connected islands use stable random colors. Cycles seeds differ.")
    else:
        return False
    item["openPbr"]["baseColor"] = [1, 1, 1]
    return True


def plan(mat, mesh, shadow, export, extent, *, attributes=True):
    item = surfaces.material(mat, shadow, export)
    if not item.pop("needsGraph", False):
        return item
    out = output(mat)
    root = source(out.inputs["Surface"]) if out else None
    if not root:
        export.warn("UNSUPPORTED_SURFACE", item["name"], "No active surface.")
        return item
    covered = surfaces.transparent_mix(root)
    if covered:
        if surfaces.shadow_emitter(out, root, covered, item, export):
            return item
        root = covered
    kept = set()
    color = shared_color(root)
    if color and vertex_input(mesh, color, item, export):
        kept.add("Base Color")
    if export.args.mtlx_mode == "auto":
        kept.update(mtlx.translate(mat, item, export, kept, extent, color, mesh if attributes else None))
        if item["tier"] == 2:
            return item
    kept.update(name for name, (_, slot) in FIELDS.items() if slot in item["maps"])
    if "bevelSize" in item["openPbr"]:
        kept.add("Normal")
    skipped = list(resolve_channels(mat, item, export, kept))
    for name in skipped:
        if covered and name == "Roughness":
            roughness = nominal_scalar(covered.inputs[name])
            if roughness is not None:
                item["openPbr"]["specularRoughness"] = min(1, max(0, roughness))
        if name == "Emission Color" or (name == "Base Color" and root.type == "MIX_SHADER"):
            item["openPbr"][FIELDS[name][0]] = list(mat.diffuse_color[:3])
    if skipped:
        export.warn("UNSUPPORTED_SURFACE", item["name"],
                    "Using fallback values for " + ", ".join(skipped) + ".")
    if "document" in item:
        item["tier"] = 2
    return item


def nominal_scalar(socket, depth=0):
    """Nominal camera-ray value for fallbacks only."""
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
        fac = nominal_scalar(node.inputs[0], depth+1)
        if fac is not None:
            r, g, b, a = node.color_ramp.evaluate(fac)
            return a if port.type == "VALUE" else .2126*r + .7152*g + .0722*b
    if node.type == "MATH" and node.operation in ("MAXIMUM", "MINIMUM"):
        a, b = (nominal_scalar(s, depth+1) for s in node.inputs[:2])
        if a is not None and b is not None:
            value = max(a, b) if node.operation == "MAXIMUM" else min(a, b)
            return min(1, max(0, value)) if node.use_clamp else value


def coverage_inputs(root, bsdf, item, export):
    factor = root.inputs[0]
    alpha = bsdf.inputs["Alpha"]
    varying = factor.is_linked or alpha.is_linked
    if varying:
        export.warn("TRANSPARENT_MIX_APPROXIMATION", item["name"],
                    "Coverage is fixed across ray types. Linked masks use nominal values.")
    weight = nominal_scalar(factor)
    weight = .5 if weight is None else min(1, max(0, weight))
    if source(root.inputs[1]) == bsdf:
        weight = 1-weight
    opacity = nominal_scalar(alpha)
    item["openPbr"]["geometryOpacity"] = weight * (1 if opacity is None else min(1, max(0, opacity)))
    return varying


def resolve_channels(mat, item, export, kept):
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
                yield name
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
        field, _ = FIELDS[name]
        if name == "Emission Color":
            strengths = [n.inputs.get("Strength" if n.type == "EMISSION" else "Emission Strength") for n in leaves]
            if not any(s and (s.is_linked or s.default_value) for s in strengths):
                continue
            if factor is not None and None not in values and not any(s and s.is_linked for s in strengths):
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
            yield name
        elif values:
            v = values[0]
            if name.endswith("Color") and not isinstance(v, list):
                v = [v]*3
            item["openPbr"][field] = v
    disp = source(output(mat).inputs["Displacement"])
    if disp and disp.type == "DISPLACEMENT" and "displacementMap" not in item["maps"]:
        yield "Height"
    if "Normal" not in kept and any(source(n.inputs.get("Normal")) for n in leaves):
        item["openPbr"].pop("bevelSize", None)
        yield "Normal"
    shader = covered or root
    if ("Coat Normal" not in kept and shader.type == "BSDF_PRINCIPLED"
            and source(shader.inputs.get("Coat Normal"))):
        kept.add("Coat Normal")
        yield "Coat Normal"
    for n in leaves:
        for socket in n.inputs:
            if (socket.is_linked and socket.name not in kept
                    and socket.name not in (*DEFAULTS, "Normal", "Emission Strength", "Color", "Strength")):
                export.warn("UNSUPPORTED_INPUT", item["name"], f"{socket.name} uses its constant value.")
