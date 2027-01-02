import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createFile} from 'mp4box';

const png = readFileSync('pose.png');
assert.equal(png.toString('hex',0,8),'89504e470d0a1a0a');
assert.deepEqual([png.readUInt32BE(16),png.readUInt32BE(20)],[640,360]);
const file = createFile();
let track;
file.onReady = info => { [track] = info.videoTracks; };
const data = Uint8Array.from(readFileSync('draft.mp4')).buffer;
data.fileStart = 0;
file.appendBuffer(data);
file.flush();
assert.ok(track);
assert.equal(track.nb_samples,48);
assert.equal(track.duration / track.timescale,2);
assert.deepEqual([track.video.width,track.video.height],[640,360]);
console.log('Verified 640x360 PNG and 48-frame, 2-second MP4');
