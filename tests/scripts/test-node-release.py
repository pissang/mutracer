"""Run with python3 -B tests/scripts/test-node-release.py. Never contacts npm."""
from pathlib import Path
import sys
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "native/cli"))
import publish

VERSION = "0.1.0-alpha.2"
WRAPPER = publish.NAME
PACKAGES = {name: (Path(name + ".tgz"), name) for name in
            [WRAPPER, *(WRAPPER + "-" + target for target in publish.PLATFORMS)]}


class Release(unittest.TestCase):
    def setUp(self):
        self.events = []
        self.info = {name: {"versions": {}, "dist-tags": {"latest": "0.0.1", "alpha": "0.1.0-alpha.1"}}
                     for name in PACKAGES}
        self.enterContext(patch.object(publish, "metadata", side_effect=self.info.__getitem__))
        self.run_npm = self.enterContext(patch.object(publish.subprocess, "run", side_effect=self.npm))
        self.verify = self.enterContext(patch.object(publish, "verify",
                                        side_effect=lambda name, *_: self.events.append(("verify", name))))

    def npm(self, args, check):
        self.assertTrue(check)
        self.assertEqual(args[args.index("--tag") + 1], "alpha")
        self.events.append(("dry" if "--dry-run" in args else "publish", Path(args[2]).stem))

    def test_order(self):
        publish.release(PACKAGES, VERSION, True)
        self.assertEqual([kind for kind, _ in self.events], ["publish"] * 3 + ["verify"] * 3 + ["publish", "verify"])
        self.assertEqual(self.events[-2:], [("publish", WRAPPER.split("/")[-1]), ("verify", WRAPPER)])

    def test_dry_run(self):
        publish.release(PACKAGES, VERSION, False)
        self.assertEqual([kind for kind, _ in self.events], ["dry"] * 4)

    def test_partial_retry(self):
        name = next(iter(set(PACKAGES) - {WRAPPER}))
        self.info[name]["versions"][VERSION] = {"dist": {"integrity": name}}
        self.info[name]["dist-tags"]["alpha"] = VERSION
        publish.release(PACKAGES, VERSION, True)
        self.assertNotIn(("publish", name.split("/")[-1]), self.events)
        self.assertIn(("verify", name), self.events)

    def test_mismatch_blocks_wrapper(self):
        self.verify.side_effect = ValueError("Download mismatch")
        with self.assertRaises(ValueError):
            publish.release(PACKAGES, VERSION, True)
        self.assertEqual(len(self.events), 3)

    def test_conflict_before_any_write(self):
        last = list(PACKAGES)[-1]
        self.info[last]["versions"][VERSION] = {"dist": {"integrity": "other"}}
        self.info[last]["dist-tags"]["alpha"] = VERSION
        with self.assertRaises(ValueError):
            publish.release(PACKAGES, VERSION, True)
        self.run_npm.assert_not_called()

    def test_no_rollback_or_stable(self):
        self.info[WRAPPER]["dist-tags"]["alpha"] = "0.1.0-alpha.10"
        for version in [VERSION, "0.1.0", "0.1.0-beta.1", "0.1.0-alpha.02", VERSION + "\n"]:
            with self.assertRaises(ValueError):
                publish.release(PACKAGES, version, True)
        self.run_npm.assert_not_called()


if __name__ == "__main__":
    unittest.main()
