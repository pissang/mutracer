import { simulate } from './dynamics.mjs';
import { duration } from './lens.mjs';
import { poseRate, lanes, columns } from './track.mjs';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
const began = performance.now();
const { layout, frames, total, last, hits } = await simulate(duration);
const { tiles } = layout;
const groups = Object.groupBy(tiles, (d) => d.part);
const report = {
  fps: poseRate,
  total,
  n: tiles.length,
  last,
  seconds: (frames.length - 1) / poseRate,
  groups: {},
};
const summary = (list) => ({
  n: list.length,
  first: Math.min(...list.map((d) => d.time)),
  last: Math.max(...list.map((d) => d.time)),
  minFinalTilt: Math.min(...list.map((d) => (Math.acos(Math.max(-1, d.final)) * 180) / Math.PI)),
});
for (const [name, list] of Object.entries(groups)) report.groups[name] = summary(list);
report.lanes = Object.values(Object.groupBy(groups.mural, (d) => d.row)).map(summary);
if (
  total !== tiles.length ||
  report.lanes.length !== lanes ||
  report.lanes.some((row) => row.n !== columns) ||
  tiles.some((d) => !(d.final < 0.65)) ||
  !frames.every((frame) => frame.every(Number.isFinite))
)
  throw Error('Broken cascade');
const union = tiles.indexOf(groups.union[0]);
const joins = hits.filter(
  ([a, b]) =>
    [a, b].includes(union) && [a, b].some((id) => ['north', 'south'].includes(tiles[id]?.part))
);
report.joinContacts = joins;
const incoming = new Set(
  joins
    .flatMap(([a,b]) => [a,b])
    .filter((id) => id !== union)
    .map((id) => tiles[id].part)
);
if (incoming.size !== 2) throw Error('Both branches must hit the merge');
report.linked = tiles.filter(
  (d) =>
    d.hit &&
    d.hit < d.time &&
    (d.source === tiles.length ? d === tiles[0] : tiles[d.source].hit < d.hit)
).length;
if (report.linked !== tiles.length) throw Error('Unlinked tiles ' + report.linked);
mkdirSync('scratch', { recursive: true });
mkdirSync('output', { recursive: true });
writeFileSync(
  'scratch/events.json',
  JSON.stringify(
    tiles.map(({ part, hit, source, time, final }, id) => ({ id, part, hit, source, time, final }))
  )
);
const poses = Buffer.concat(frames.map((f) => Buffer.from(f.buffer)));
report.sha256 = createHash('sha256').update(poses).digest('hex');
report.ms = performance.now() - began;
writeFileSync('scratch/rigid.bin', poses);
writeFileSync('scratch/route.json', JSON.stringify(layout));
writeFileSync('scratch/chain.json', JSON.stringify(report, null, 2));
console.log({ total, last, linked: report.linked, ms: report.ms });
