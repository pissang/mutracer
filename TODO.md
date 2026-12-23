# TODO

- [x] Add automatic WebGPU [spatial light sampling](docs/api.md#engine).
  Keep the analytic hit tree and power-weighted Alias + RIS as the baseline. Score
  finite lights using power, distance, emitter orientation and beam spread.
  Preserve the environment and emissive-mesh probabilities. Use the same
  selection probability for direct lighting, RIS and MIS on light hits.
  Keep zero-power geometry hittable and update power without rebuilding bounds.
- [x] Port [automatic light sampling](native/docs/scene.md#light-sampling) to
  native hardware and software traversal.
- [ ] Compare native raw HDR error at equal time and fixed sample counts in
  partitioned interiors, crossed spotlights, glossy streets and studio lighting.
  Check animated lights and low-resolution previews.
