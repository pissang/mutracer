# TODO

- [ ] Evaluate spatial Light Tree sampling for WebGPU and native. Keep the
  analytic hit tree and power-weighted Alias + RIS as the baseline. Score
  finite lights using power, distance, emitter orientation and beam spread.
  Preserve the environment and emissive-mesh probabilities. Use the same
  selection probability for direct lighting, RIS and MIS on light hits.
  Keep zero-power geometry hittable and update power without rebuilding bounds.
  Compare raw HDR error at equal time and fixed sample counts in partitioned
  interiors, crossed spotlights, glossy streets and studio lighting. Check
  animated lights and low-resolution previews before choosing a default.
