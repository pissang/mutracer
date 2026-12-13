// Blender 5.2 OCIO, Linear Rec.709 -> AgX contrast -> AgX sRGB, 0 EV.
// Save the entire chart before checking the neutral ramp so failures are inspectable.
export async function checkAgX(pipeline, input, {stops, colors, pureLevels, references}, save) {
  const patches = [
    ...stops.map(stop => Array(3).fill(2 ** stop)), ...colors,
    ...pureLevels.flatMap(x => [[x,0,0], [0,x,0], [0,0,x], [0,x,x], [x,0,x], [x,x,0]])
  ];
  const {width, height, samples} = input;
  const primaryStart = stops.length + colors.length + pureLevels.indexOf(1) * 6;
  if (patches.length > width * height) throw Error('AgX chart exceeds target');
  patches.forEach((rgb, i) => {
    const pixel = (height - 1 - Math.floor(i / width)) * width + i % width;
    input.color.set(rgb.map(v => v * samples), 4 * pixel);
  });
  const target = pipeline.createTarget('agx');
  try {
    target.activate();
    target.setOutput('final');
    target._displayParity().load(input);
    const rows = new Uint8Array(references.length * patches.length * 4);
    const errors = [];
    for (const [index, {contrast, gray, webPrimaries}] of references.entries()) {
      target.setToneMappingParams(contrast === 1 ? {} : {agxContrast: contrast});
      target.drawPostProcess();
      target.present();
      const {data} = await target.readPresentation();
      if (!data.every(Number.isFinite)) errors.push('Non-finite AgX output at ' + contrast);
      const row = Uint8Array.from(data.subarray(0, patches.length * 4), x => Math.round(x * 255));
      rows.set(row, index * row.length);
      const error = Math.max(...gray.flatMap((v, i) => [0, 1, 2].map(c => Math.abs(row[i * 4 + c] - v))));
      // Track the fitted Web output separately from the Blender neutral reference.
      const primaryError = Math.max(...webPrimaries.flatMap((rgb, i) =>
        rgb.map((v, c) => Math.abs(row[(primaryStart + i) * 4 + c] - v))));
      if (primaryError > 2) errors.push('AgX contrast ' + contrast + ' primary error ' + primaryError);
      if (error > 2) errors.push('AgX contrast ' + contrast + ' ramp error ' + error + ': ' + row);
    }
    await save('agx.rgba8', rows);
    await save('agx.json', JSON.stringify({patches, contrasts: references.map(r => r.contrast)}));
    if (errors.length) throw Error(errors.join('\n'));
  } finally {
    pipeline.releaseTarget(target);
  }
}
