// Generated from presets.json by scripts/generate-video-presets.mjs.
export default {
  "version": 1,
  "default": "balanced",
  "profiles": {
    "draft": {
      "spp": 1,
      "denoise": "oidn3Temporal"
    },
    "fast": {
      "spp": 2,
      "denoise": "oidn3Temporal"
    },
    "balanced": {
      "spp": 4,
      "denoise": "temporal"
    },
    "high": {
      "spp": 8,
      "denoise": "temporal"
    },
    "final": {
      "spp": 16,
      "denoise": "temporal"
    }
  }
} as const;
