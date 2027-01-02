"""Run with python3 -B tests/scripts/test-node-release.py. Never contacts npm."""
from hashlib import sha256
from io import BytesIO
from pathlib import Path
from tempfile import TemporaryDirectory
from zipfile import ZipFile
import sys
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "native/cli"))
import publish
import recover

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


class Recovery(unittest.TestCase):
    def setUp(self):
        self.run_info = dict(event="push", path=".github/workflows/node-release.yml",
                             head_branch="node-v" + VERSION, head_sha="reviewed",
                             status="completed", conclusion="failure")
        self.tag = {"object": {"sha": "reviewed"}}
        self.approvals = [{"state": "approved", "environments": [{"name": "npm-node"}]}]
        self.jobs = [dict(name=f"check ({os})", conclusion="success") for os in recover.ARTIFACTS]
        self.jobs.append(dict(name="publish", conclusion="failure"))

    def authorize(self):
        recover.authorize(VERSION, self.run_info, self.tag, self.approvals, self.jobs)

    def test_only_original_approved_tag(self):
        self.authorize()
        for key, value in [("event", "workflow_dispatch"), ("path", "other.yml"),
                           ("head_sha", "wrong"), ("head_branch", "dev"), ("status", "waiting")]:
            with patch.dict(self.run_info, {key: value}), self.assertRaises(ValueError):
                self.authorize()
        self.approvals.clear()
        with self.assertRaises(ValueError):
            self.authorize()

    def test_no_recovery_if_other_checks_failed(self):
        for job in self.jobs:
            with patch.dict(job, conclusion="skipped"), self.assertRaises(ValueError):
                self.authorize()

    def test_rejects_expired_artifacts_before_download(self):
        import json
        artifacts = [{"name": name, "expired": True} for name in recover.ARTIFACTS]
        answers = [self.run_info, self.tag, self.approvals, {"jobs": self.jobs}, {"artifacts": artifacts}]
        with patch.object(recover, "api", side_effect=map(json.dumps, answers)):
            with self.assertRaisesRegex(ValueError, "expired"):
                recover.recover(VERSION, 1, Path("."))

    def test_only_checked_tarballs(self):
        with TemporaryDirectory() as directory:
            root = Path(directory)
            for name in ["package.tgz", "../bad.tgz", "script.js"]:
                buffer = BytesIO()
                with ZipFile(buffer, "w") as archive:
                    archive.writestr(name, b"candidate")
                data = buffer.getvalue()
                digest = "sha256:" + sha256(data).hexdigest()
                with self.assertRaises(ValueError):
                    recover.unpack(root, data, "wrong")
                if name == "package.tgz":
                    recover.unpack(root, data, digest)
                    self.assertEqual((root / name).read_bytes(), b"candidate")
                    with self.assertRaises(FileExistsError):
                        recover.unpack(root, data, digest)
                else:
                    with self.assertRaises(ValueError):
                        recover.unpack(root, data, digest)


if __name__ == "__main__":
    unittest.main()
