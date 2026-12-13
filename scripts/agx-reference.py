"""Compare saved Web charts to a local Blender config with PyOpenColorIO.

After npm run test:parity, run
python scripts/agx-reference.py /path/to/colormanagement/config.ocio [.cache/display-parity]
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


def main():
    parser = ArgumentParser(description="Absolute RGB channel errors in 8-bit sRGB levels")
    parser.add_argument("config")
    parser.add_argument("evidence", type=Path, nargs="?", default=Path(".cache/display-parity"))
    args = parser.parse_args()
    config = ocio.Config.CreateFromFile(args.config)
    names = {0.7: "Very Low", 0.8: "Low", 0.9: "Medium Low", 1: "Base",
             1.2: "Medium High", 1.4: "High", 1.57: "Very High"}
    results = {}
    for backend in ("webgpu", "webgl"):
        chart = json.loads((args.evidence / f"{backend}-agx.json").read_text())
        pixels = (args.evidence / f"{backend}-agx.rgba8").read_bytes()
        stride = 4 * len(chart["patches"])
        if len(pixels) != stride * len(chart["contrasts"]):
            raise ValueError(f"Unexpected {backend} chart size")
        results[backend] = {}
        for i, contrast in enumerate(chart["contrasts"]):
            transform = processor(config, names[contrast])
            row = pixels[i * stride:(i + 1) * stride]
            results[backend][contrast] = errors(transform, chart["patches"], row)
    print(json.dumps(results, indent=2))


if __name__ == "__main__":
    main()
