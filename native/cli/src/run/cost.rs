use super::{Denoise, Input, Settings};
use serde_json::json;

impl Input {
    pub(super) fn estimate(
        &self,
        settings: Settings,
        count: u32,
        [first, last]: [u32; 2],
    ) -> serde_json::Value {
        let [width, height] = settings.trace_size();
        let pixels = u64::from(width) * u64::from(height);
        let frames = (last - first) / settings.stride + 1;
        let config = &self.shot.output.temporal;
        let mut cost = json!({});
        if settings.denoise == Denoise::Temporal {
            config.estimate(settings, self.shot.objects.len(), &mut cost);
        }
        let latency = cost["latency"].as_u64().unwrap_or(0) as u32;
        let context = match settings.denoise {
            Denoise::Temporal | Denoise::Oidn3Temporal if self.shot.output.preset.is_some() => {
                first + latency.min(count - last - 1)
            }
            _ => 0,
        };
        let samples = u64::from(frames + config.warmup_count(settings.denoise) + context);
        let workload = pixels * u64::from(settings.spp) * samples;
        let complex = self
            .shot
            .objects
            .iter()
            .filter(|obj| {
                obj.asset.is_some()
                    || obj
                        .material
                        .as_ref()
                        .is_some_and(crate::material::Material::has_layered_shading)
            })
            .count();
        let material_factor = 1. + 0.75 * complex as f64 / self.shot.objects.len() as f64;
        cost["frames"] = json!(frames);
        cost["estimatedContextFrames"] = json!(context);
        cost["pixelsPerFrame"] = json!(pixels);
        cost["spp"] = json!(settings.spp);
        cost["pixelSamples"] = json!(workload);
        cost["materialFactor"] = json!(material_factor);
        cost["weightedPixelSamples"] = json!(workload as f64 * material_factor);
        cost
    }
}
