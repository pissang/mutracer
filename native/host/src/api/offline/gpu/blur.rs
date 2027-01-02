//! Filter published colors only. The inverse map aliases the output until
//! expansion completes. No neighboring colors or filtered history are read.
use super::*;
use crate::api::offline::replay_compute;

impl Passes {
    pub(super) fn prepare_blur(&mut self, names: &mut Vec<&'static str>) {
        if !self.plan.motion_blur.enabled() {
            return;
        }
        self.buffer("vectors", self.bytes / 2);
        self.buffer("sweep", self.bytes / 2);
        self.buffer("blurOutput", self.bytes);
        names.extend(["invertMotion", "expandMotion", "gatherMotion"]);
        if self.plan.stabilization_radius > 0 {
            names.extend(["resolveBlurHDR", "packBlurHDR"]);
        }
    }

    fn blur_groups(&self) -> Result<[u32; 2]> {
        let group = crate::postprocess::sources()?.blur_group;
        Ok(self.size.map(|v| v.div_ceil(group)))
    }

    pub(in crate::api::offline) fn blur(
        &self,
        i: u32,
        [past, future]: [bool; 2],
        color: &Resource,
        encoded: bool,
    ) -> Result<&Resource> {
        let [w, h] = self.size;
        let params = [
            w,
            h,
            i % self.slots(),
            (i + 1) % self.slots(),
            past.into(),
            encoded.into(),
            self.plan.motion_blur.half_frames().to_bits(),
            0,
        ];
        let output = &self["blurOutput"];
        let groups = self.blur_groups()?;
        replay_compute(&self.gpu, "temporal vector blur", || {
            self.clear("blurOutput", 0, self.bytes / 4);
            self.clear("sweep", 0, self.bytes / 2);
            if future {
                self.dispatch(
                    "invertMotion",
                    &params,
                    &[&self["motion"], &self["id"], output],
                    groups,
                );
            }
            self.dispatch(
                "expandMotion",
                &params,
                &[
                    &self["motion"],
                    output,
                    &self["vectors"],
                    &self["sweep"],
                    &self["surface"],
                ],
                groups,
            );
            self.dispatch(
                "gatherMotion",
                &params,
                &[
                    &self["surface"],
                    &self["vectors"],
                    &self["sweep"],
                    color,
                    output,
                ],
                groups,
            );
            Ok(output)
        })
    }

    pub(in crate::api::offline) fn pack_blur_hdr(
        &self,
        color: &Resource,
        target: &Resource,
        flat: bool,
    ) -> Result<()> {
        let [w, h] = self.size;
        replay_compute(&self.gpu, "temporal HDR packing", || {
            self.dispatch(
                "packBlurHDR",
                &[w, h, flat.into()],
                &[color, target, &self["postOutput"]],
                self.blur_groups()?,
            );
            Ok(())
        })
    }
}
