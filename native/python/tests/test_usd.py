import json
from math import pi
from pathlib import Path
import struct
import tempfile
import unittest

from mutracer.usd import main, triangulate

try:
    from pxr import Usd
except ImportError:
    Usd = None

FIXTURE = Path(__file__).with_name("fixtures") / "animated-card.usda"


class Triangulation(unittest.TestCase):
    def test_concave_polygon_keeps_the_polygon_area(self):
        points = [(0,0,0),(2,0,0),(2,2,0),(1,1,0),(0,2,0)]
        triangles = triangulate(points, "/Concave")
        self.assertEqual(len(triangles),3)
        double_area = 0
        for i, j, k in triangles:
            a,b,c = points[i],points[j],points[k]
            area = (b[0]-a[0])*(c[1]-a[1]) - (b[1]-a[1])*(c[0]-a[0])
            self.assertGreater(area,0)
            double_area += area
        self.assertEqual(double_area,6)


@unittest.skipUnless(Usd, "optional OpenUSD is unavailable")
class OpenUsdImport(unittest.TestCase):
    def test_spot_and_constant_dome_preserve_animated_photometry(self):
        with tempfile.TemporaryDirectory() as root:
            src = Path(root) / "lights.usda"
            dst = src.with_suffix(".json")
            src.write_text(FIXTURE.read_text().replace("metersPerUnit = 1", "metersPerUnit = 0.01") + """
def SphereLight "Beam" (prepend apiSchemas = ["ShapingAPI"])
{
    float inputs:radius = 25
    float inputs:intensity = 8
    float inputs:exposure = 1
    float inputs:shaping:cone:angle.timeSamples = { 1: 20, 24: 35 }
    float3 xformOp:scale = (2, 2, 2)
    uniform token[] xformOpOrder = ["xformOp:scale"]
}
def DomeLight "Sky"
{
    color3f inputs:color = (0.25, 0.5, 1)
    float inputs:intensity = 2
    float inputs:exposure.timeSamples = { 1: -1, 24: 1 }
}
""")
            self.assertEqual(main([str(src), "-o", str(dst)]), 0)
            shot = json.loads(dst.read_text())
            beam = shot["lights"][-1]
            self.assertEqual(beam["type"], "spot")
            self.assertNotIn("radius", beam)
            self.assertAlmostEqual(beam["intensity"], 4 * pi)
            self.assertEqual(beam["angle"]["keys"], [[0, 40], [23/24, 70]])
            self.assertEqual(shot["environment"], {"color": [.25, .5, 1],
                             "intensity": {"keys": [[0, 1], [23/24, 4]]}})

    def test_invalid_cones_and_unresolved_dome_textures_are_rejected(self):
        import contextlib, io
        with tempfile.TemporaryDirectory() as root:
            src = Path(root) / "bad.usda"
            for light, pointer in [
                ('SphereLight "Beam" (prepend apiSchemas = ["ShapingAPI"])\n{\n'
                 'float inputs:shaping:cone:angle.timeSamples = { 1: 95, 24: 20 }\n}',
                 "/Beam.inputs:shaping:cone:angle"),
                ('DomeLight "Sky"\n{\nasset inputs:texture:file = @missing.hdr@\n}', "/Sky")
            ]:
                with self.subTest(pointer=pointer):
                    src.write_text(FIXTURE.read_text() + "\ndef " + light + "\n")
                    stderr = io.StringIO()
                    with contextlib.redirect_stderr(stderr):
                        self.assertEqual(main([str(src), "--lint"]), 2)
                    self.assertEqual(json.loads(stderr.getvalue())["pointer"], pointer)

    def test_converts_z_up_camera_material_and_time_samples(self):
        with tempfile.TemporaryDirectory() as root:
            file = Path(root) / "shot.json"
            self.assertEqual(main([str(FIXTURE), "-o",str(file)]),0)
            shot = json.loads(file.read_text())
            obj = shot["objects"][0]
            self.assertEqual(obj["name"],"/Motion/Card")
            self.assertEqual(obj["position"]["keys"],[[0,[-.3,0,0]],[23/24,[.3,0,0]]])
            self.assertAlmostEqual(obj["material"]["specularRoughness"],.45)
            self.assertAlmostEqual(shot["camera"]["position"][1],1.2)
            self.assertAlmostEqual(shot["camera"]["position"][2],4)
            index = obj["geometry"]["indices"]
            self.assertEqual(struct.unpack_from("<3I",(file.parent / index["file"]).read_bytes(),index["offset"]),(0,1,2))

    def test_bad_bindings_and_local_light_normalization_fail(self):
        text = FIXTURE.read_text()
        invalid_cases = [
            (text.replace('prepend apiSchemas = ["MaterialBindingAPI"]',''), "/Motion/Card", "MaterialBindingAPI"),
            (text.replace("</Paint>","</Missing>"), "/Motion/Card", "/Missing"),
            (text.replace("float inputs:intensity = 12","bool inputs:normalize = true\n    float inputs:intensity = 12"),
             "/Key.inputs:normalize", "Disable normalize"),
        ]
        import contextlib, io
        with tempfile.TemporaryDirectory() as root:
            file = Path(root) / "source.usda"
            for invalid, pointer, message in invalid_cases:
                with self.subTest(pointer=pointer,message=message):
                    file.write_text(invalid)
                    stderr=io.StringIO()
                    with contextlib.redirect_stderr(stderr):
                        self.assertEqual(main([str(file), "--lint"]),2)
                    error=json.loads(stderr.getvalue())
                    self.assertEqual(error["pointer"],pointer)
                    self.assertIn(message,error["message"])
