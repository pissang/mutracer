import {readFileSync} from 'node:fs';
import {expect, it} from 'vitest';

const read = (path: string) => readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8');

// typecheck:examples compiles the copies; this keeps the guide's code blocks identical to them.
it('keeps the temporal guide examples identical to their compiled copies', () => {
  const blocks = [...read('docs/temporal-denoising.md').matchAll(/```ts\n([\s\S]*?)```/g)].map(match => match[1]);
  expect(blocks).toHaveLength(2);
  expect(read('tests/docExamples/temporalAnimation.ts')).toContain(blocks[0]);
  expect(read('tests/docExamples/temporalInteractive.ts')).toContain(blocks[1]);
});
