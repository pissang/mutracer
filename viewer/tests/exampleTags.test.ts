import { expect, it } from 'vitest';
import { EXAMPLE_FEATURES, EXAMPLE_KINDS } from '../src/engine/exampleTags';
import { MODEL_PRESETS } from '../src/engine/presets';

it('gives every example a known type and distinct known feature tags', () => {
  for (const preset of MODEL_PRESETS) {
    expect(Object.keys(EXAMPLE_KINDS), preset.id).toContain(preset.kind);
    expect(new Set(preset.tags).size, preset.id).toBe(preset.tags.length);
    for (const tag of preset.tags) expect(EXAMPLE_FEATURES, preset.id).toContain(tag);
  }
});
