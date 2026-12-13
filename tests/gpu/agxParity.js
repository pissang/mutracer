// Blender 5.2 OCIO, Linear Rec.709 -> named AgX Look -> AgX sRGB, 0 EV.
// Each neutral input is 2^stop. The final two columns exercise saturated colors.
export async function checkAgX(pipeline, input, {stops, srgb8}, save) {
  const target = pipeline.createTarget('agx');
  target.activate();
  const colors = [...stops.map(stop => Array(3).fill(2 ** stop)), [1, .03, .02], [.04, .1, 2]];
  for (let i = 0; i < input.width * input.height; i++) {
    input.color.set(colors[i % colors.length].map(v => v * input.samples), 4 * i);
  }
  target.setOutput('final');
  target._displayParity().load(input);
  const capture = async params => {
    target.setToneMappingParams({toneMapping: 'agx-blender', ...params});
    target.drawPostProcess();
    target.present();
    const {data} = await target.readPresentation();
    if (!data.every(Number.isFinite)) throw Error('Non-finite AgX output');
    return Uint8Array.from(data.slice(0, colors.length * 4), x => Math.round(x * 255));
  };
  const rows = {};
  for (const [agxLook, expected] of Object.entries(srgb8)) {
    const row = rows[agxLook] = await capture({agxLook});
    const error = Math.max(...expected.flatMap((v, i) => [0, 1, 2].map(c => Math.abs(row[i * 4 + c] - v))));
    if (error > 2) throw Error(agxLook + ' ramp error ' + error + ': ' + row);
  }
  const red = stops.length * 4, blue = red + 4;
  for (const name of ['base', 'high-contrast', 'punchy']) {
    const row = rows[name];
    if (!(row[red] > row[red + 1] && row[red + 1] > row[red + 2]
      && row[blue + 2] > row[blue + 1] && row[blue + 1] > row[blue])) {
      throw Error('Unexpected AgX primary order in ' + name);
    }
  }
  for (const offset of [red, blue]) {
    const [r, g, b] = rows.greyscale.slice(offset, offset + 3);
    if (Math.max(r, g, b) - Math.min(r, g, b) > 1) throw Error('Tinted AgX Greyscale');
  }
  rows.alias = await capture({toneMapping: 'agx-high-contrast'});
  rows.hue = await capture({agxLook: 'hue'});
  rows.custom = await capture({agxSlope: 1.1, agxPower: 1.1, agxSaturation: 1.3});
  if (rows.alias.some((v, i) => v !== rows['high-contrast'][i]) || rows.hue.some((v, i) => v !== rows.custom[i])) {
    throw Error('AgX preset mismatch');
  }
  for (const [key, value] of Object.entries({agxContrast: 1.3, agxPower: 1.1, agxSlope: 1.1, agxSaturation: 0})) {
    rows[key] = await capture({[key]: value});
    if (rows[key].every((v, i) => v === rows.base[i])) throw Error('Missing adjustment ' + key);
  }
  await save('agx.rgba8', Uint8Array.from(Object.values(rows).flatMap(row => Array.from(row))));
  pipeline.releaseTarget(target);
}
