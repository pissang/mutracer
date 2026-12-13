"""Compare saved Web and native charts to a local Blender config with PyOpenColorIO.

After npm run test:parity, run
python scripts/agx-reference.py /path/to/colormanagement/config.ocio [.cache/display-parity]
Add --scene .cache/agx after node scripts/agx.mjs to include the sphere scene.
"""

import json
from argparse import ArgumentParser
from pathlib import Path
from statistics import mean

import PyOpenColorIO as ocio


def processor(config, name):
    space = "Linear Rec.709"
    look = ocio.LookTransform(src=space, dst=space, looks="AgX - " + name + " Contrast")
    view = ocio.DisplayViewTransform(src=space, display="sRGB", view="AgX")
    return config.getProcessor(ocio.GroupTransform(transforms=[look, view])).getDefaultCPUProcessor()


def errors(transform, patches, row):
    groups = {"gray": [], "mixed": [], "pure": []}
    for index, rgb in enumerate(patches):
        expected = transform.applyRGB(rgb)
        group = "gray" if min(rgb) == max(rgb) else "pure" if min(rgb) == 0 else "mixed"
        for channel, value in enumerate(expected):
            code = round(255 * min(1, max(0, value)))
            groups[group].append(abs(row[4 * index + channel] - code))
    return {key: {"mean": round(mean(values), 3), "max": max(values)} for key, values in groups.items()}


def scene_errors(directory, transform, contrast):
    import numpy as np
    from PIL import Image

    with Image.open(directory / f"agx-{contrast:g}.png") as image:
        actual = np.asarray(image.convert("RGB"), dtype=np.int16)
    hdr = np.fromfile(directory / "input.f32", dtype=np.float32).reshape(*actual.shape[:2], 4)
    expected = hdr[:, :, :3].copy()
    transform.applyRGB(expected)
    delta = np.abs(actual - np.rint(np.clip(expected, 0, 1) * 255))
    return {"mean": round(float(delta.mean()), 3), "max": int(delta.max())}


def main():
    parser = ArgumentParser(description="Absolute RGB channel errors in 8-bit sRGB levels")
    parser.add_argument("config")
    parser.add_argument("evidence", type=Path, nargs="?", default=Path(".cache/display-parity"))
    parser.add_argument("--scene", type=Path, help="WebGPU sphere capture directory (requires NumPy and Pillow)")
    args = parser.parse_args()
    config = ocio.Config.CreateFromFile(args.config)
    names = {0.7: "Very Low", 0.8: "Low", 0.9: "Medium Low", 1: "Base",
             1.2: "Medium High", 1.4: "High", 1.57: "Very High"}
    results = {}
    chart = json.loads((args.evidence / "webgpu-agx.json").read_text())
    for backend in ("webgpu", "webgl", "native"):
        if backend == "native" and not (args.evidence / "native-agx.rgba8").exists():
            continue
        pixels = (args.evidence / f"{backend}-agx.rgba8").read_bytes()
        stride = 4 * len(chart["patches"])
        if len(pixels) != stride * len(chart["contrasts"]):
            raise ValueError(f"Unexpected {backend} chart size")
        results[backend] = {}
        for i, contrast in enumerate(chart["contrasts"]):
            transform = processor(config, names[contrast])
            row = pixels[i * stride:(i + 1) * stride]
            results[backend][contrast] = errors(transform, chart["patches"], row)
    if args.scene:
        results["scene"] = {k: scene_errors(args.scene, processor(config, name), k)
                            for k, name in names.items()}
    print(json.dumps(results, indent=2))


if __name__ == "__main__":
    main()
