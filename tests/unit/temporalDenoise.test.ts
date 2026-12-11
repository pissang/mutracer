import {expect, it} from 'vitest';
import {Render} from '../../src/main';
import {TemporalDenoiser} from '../../src/temporal';
import {renderFixture} from '../helpers/renderPipeline';

it('rejects denoise() in offline mode, where output trails input', async () => {
  const {engine} = renderFixture();
  const render = new Render(engine);
  const temporal = new TemporalDenoiser(engine, {denoiser: null});
  temporal.attach(render);
  await expect(temporal.denoise(render)).rejects.toThrow(/only in interactive mode/);
  temporal.dispose(); render.dispose(); engine.dispose();
});
