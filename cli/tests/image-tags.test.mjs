import assert from 'node:assert/strict';
import {test} from 'node:test';
import {imageTags} from '../../native/scripts/cli-image-tags.mjs';

test('only stable native releases move the minor and latest image tags', () => {
  assert.deepEqual(imageTags('refs/tags/native-v0.1.2'),
    ['type=sha', 'type=raw,value=0.1.2', 'type=raw,value=0.1', 'type=raw,value=latest']);
  assert.deepEqual(imageTags('refs/tags/native-v0.1.2-rc.1'), ['type=sha', 'type=raw,value=0.1.2-rc.1']);
  for (const branch of ['dev', 'native-v0.1.2']) {
    assert.deepEqual(imageTags('refs/heads/' + branch), ['type=sha', 'type=ref,event=branch']);
  }
  for (const ref of ['refs/heads/latest', 'refs/tags/native-v1.0', 'refs/tags/v1.0.0']) {
    assert.deepEqual(imageTags(ref), ['type=sha']);
  }
});
