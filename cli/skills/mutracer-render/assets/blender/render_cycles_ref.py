"""Render the active Blender scene for comparison with a MuTracer still."""
import argparse
import sys
from pathlib import Path

import bpy

parser = argparse.ArgumentParser()
parser.add_argument("--frame", default="auto")
parser.add_argument("--size")
parser.add_argument("--spp", type=int, default=16)
parser.add_argument("-o", "--output", required=True)
args = parser.parse_args(sys.argv[sys.argv.index("--") + 1:])
scene = bpy.context.scene
if args.frame != "auto":
    scene.frame_set(int(args.frame))
r = scene.render
r.engine = "CYCLES"
r.use_sequencer = False
scene.cycles.samples = args.spp
scene.cycles.use_denoising = False
scene.cycles.use_adaptive_sampling = False
if args.size:
    r.resolution_x, r.resolution_y = map(int, args.size.lower().split("x"))
    r.resolution_percentage = 100
r.filepath = str(Path(args.output).resolve())
r.image_settings.file_format = "PNG"
r.image_settings.color_mode = "RGBA"
r.image_settings.color_depth = "8"
bpy.ops.render.render(write_still=True)
