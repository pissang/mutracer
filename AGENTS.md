# MuTracer contributor and agent guide

For usage, see [llms.txt](llms.txt) and [docs/](docs/). For setup and development
commands, see [CONTRIBUTING.md](CONTRIBUTING.md#development).

## Task handoff

At the end of every task, explain what changed and why. For each substantive
change, describe its effect and the specific problem or goal it addresses.

## Layout

- `src/` contains the public APIs, scene objects and WebGPU renderer.
- `native/` contains the Rust/C SDK, shared TypeScript AOT core and native viewer.
- `viewer/` hosts the React web viewer and `site/` the project website.
- `examples/` contains browser examples and `tools/` includes the PBRT importer.
- `tests/` covers the library and GPU rendering. Viewer tests live in `viewer/tests/`.
- `docs/` holds usage guides and `docs/technical/` holds contributor design notes.

## Checks

- During iteration, typecheck the affected area and run [related tests](tests/README.md).
  Select tests explicitly for generators, fixtures and other dependencies outside
  the static import graph.
- Before committing code, run the [full checks](CONTRIBUTING.md#development),
  including the extra viewer or distribution checks when applicable. Repeat
  passing checks only when their inputs change. Skip code checks for docs-only edits.
- For native changes, follow [native validation](native/CONTRIBUTING.md#iteration).
  Run the applicable full gate once before merge.
- For shader, sampling or post-processing changes, compare WebGPU
  `render.readPixels('hdr')` before and after on a real GPU with the same scene,
  seed and sample count. See [Rendering changes](#rendering-changes) for parity checks.
- Run browser GPU tests, captures and benchmarks in Chrome with `--headless=new`
  and a temporary profile. Use a visible window only for presentation tests.
  If unavailable, report the blocker. Never lock, sleep or suspend the session
  or change display or power settings.
- Record timings. Treat sub-millisecond CPU differences as regressions only when
  reproducible and explained by the change. Report noise and known flaky tests
  with evidence and continue.

### Test cleanup

Use a scratch directory per thread. After last use, even on failure or cancellation,
remove only this thread's temporary builds, caches, binaries, profiles, fixtures
and frames, including MuTracer and OIDN outputs outside the repo. Never purge
shared caches or whole evidence roots. Verify videos before deleting frames.
Preserve sources, assets, weights, deliverables, reports, logs and review evidence.
Before handoff or exit, verify cleanup and report links. List large leftovers
with paths and reasons.

## Rules

- Exports from `src/main.ts`, `src/three.ts`, `src/materialx.ts` and `src/oidn.ts`
  are public contracts. Renames and removals are breaking changes. Document every
  public option and default in TSDoc.
- Prefer platform APIs and existing dependencies. Avoid new dependencies for
  trivial helpers.
- Keep copyleft code out of MuTracer and its dependencies. Use only modeling
  runtimes and adapted code that allow MIT redistribution. Cite the source
  in code, add a notice to `THIRD_PARTY_NOTICES.md` and include the license
  in `LICENSES/`. Keep component-only notices with the component. List only
  Web SDK licenses in the root `package.json` files array.
- Use Three.js `GLTFLoader` with `THREESync` for glTF examples and comparisons.
  Use only small procedural or CC0 assets in examples.
- Keep one-off scripts and experiment evidence outside the repo. Put reusable
  tests in `tests/` and drivers in `tests/scripts/`. Run them from a test or
  package script, or document how to run them.

## Code structure rules

- Keep every implementation change in sync across all applicable platforms and
  entry points, including features, fixes, optimizations and refactors. Check
  WebGPU, native HWRT and native software, their SDKs, CLIs and viewers. Trace
  the actual execution paths, including fallbacks. Update each affected path
  and its regression tests in the same change, even when only one platform
  exposed the problem.
- Share core logic where possible. Where implementations must stay independent,
  keep behavior and contracts aligned and verify parity. Report any blocked or
  untested path, its reason and the next check. Treat missing implementations
  as unfinished work.
- Fix the owning abstraction. Report out-of-scope fixes instead of duplicating
  paths, accessing private state or special-casing named scenes or backends.
- Resolve options, defaults and deprecated aliases once at the API boundary.
  Use only the normalized type internally.
- Define limits, thresholds, alignments, flags and bindings once. Generate shared
  TypeScript and shader constants from one source.
- Express variants as typed generator options. Never patch generated text in
  TypeScript or Rust.
- Split mixed responsibilities before extending a function. Keep new TypeScript
  and Rust files within 800 lines, excluding tests and generated files.
- Test behavior and contracts through public APIs or injected dependencies.
  Do not assert on source text or assign private fields in new tests.
- [Structural checks](tests/unit/codeRules.test.ts) are the exception for source
  inspection. Never expand exceptions or raise caps. Tighten them in the same
  change when files shrink, exceptions disappear or private assignments decrease.

## Rendering changes

- Update TypeScript packing and WGSL uniform or storage layouts together and
  run contract tests. For large WGSL value structs, update [layout contracts
  and GPU benchmarks](docs/technical/megakernel-value-layouts.md).
- Plan features and optimizations for stills and animation on WebGPU, native
  HWRT and native software across macOS, Windows and Linux (including Colab).
  Include ordinary, spatially denoised and temporal rendering with single and
  batched sampling.
- Optimizations apply to all scenes and rendering paths by default. Do not add
  restrictions or opt-in flags unless the user explicitly requests them.
  Reuse shared code and treat blocked paths as unfinished work.
- Verify which paths actually ran. Report fallbacks, performance and image
  comparisons, and flag unsupported, deferred or untested paths explicitly.
  Track each temporary gap, its reason and next step in the plan or a linked
  issue. Report open gaps to the user at each handoff and before merge.
- For display composition, denoising order or scheduling, keep Web and native
  implementations independent, with no shared runtime frame plan. Update both,
  their execution and event tests, and the relevant fixture in
  `tests/fixtures/` (`display-order.json` or `display-schedule.json`).
  During iteration run only affected tests and `npm run test:parity` on real GPUs.
  Follow the [parity instructions](native/CONTRIBUTING.md#focused-regression-runs)
  for the frozen highlight comparison.
- When matching a paper or renderer, align data semantics, pass order, random
  streams, candidate counts, scene and display settings before judging quality.
  Investigate mismatches and keep even subtle correctness fixes. Only maintainers
  decide to remove algorithms or quality features. Retain the implementation
  and A/B evidence and report regressions.

## Documentation

- Limit user docs and public API comments to behavior, usage, costs and limits
  that affect decisions. Keep implementation, maintenance and release details
  in code comments, commit bodies or contributor guides.
- Review each edited passage separately, sentence by sentence, including retained
  text. Remove irrelevant details and briefly report the review.
- Use `README.md` for the overview and `llms.txt` for one or two lines per topic
  linking to guides. Order guides by usage, options and caveats. Link to the
  canonical guide for [updates](docs/updates.md), [BVH](docs/bvh.md) or
  [API defaults](docs/api.md) instead of repeating it.
- Keep native API contracts on C declarations and Rust `///` comments.
  Use `native/docs/` for workflows, cross-call behavior, costs and limits.
  Document descriptor layouts and validation in [Scene format](native/docs/scene-format.md).
- Index contributor design notes in [docs/technical/README.md](docs/technical/README.md)
  and link them from the relevant usage guides.

## Multi-session tasks

Read this guide, the plan and its progress file first. Consult evidence as needed.
When blocked, record the evidence, continue independent work and report open
issues together.

Maintain one progress file beside the plan in `plans/` (up to 150 lines and
15,000 characters). Rewrite it in place at handoff. Include task status and
commits, ordered next steps, blockers and evidence links, current decisions,
worktree, branch, hardware and reference commits. Keep logs and measurements
in the plan's external evidence directory and durable conclusions in the plan
or docs.

## Site deployment

Use `npm run deploy` on `main` for `mutracer.meimu-studio.com` and
`npm run deploy:dev` on `dev` for `mutracer-dev.meimu-studio.com`.
Workers Builds for `mutracer-dev` watches only `dev`. Leave the build command
empty and set the deploy command to `npm run deploy:dev`.

## Commit messages and pull requests

Keep subjects concise and use the `viewer` scope for viewer changes.
Follow the [pull request template](.github/pull_request_template.md). Summarize
what changed and why. Include `Try it` only when a usage example helps.

Keep validation results and documentation review notes out of commit messages
and pull request descriptions. Do not add a `Validation` section to a PR.
Report these details in the task reply or evidence files.
