import assert from 'node:assert/strict';
import {test} from 'node:test';
import {resolveNativePackage} from '../src/native-package.mjs';

const manifest = {name:'@scope/sdk', version:'1.2.3', optionalDependencies:{'@scope/sdk-linux-x64':'1.2.3'}};
const resolve = (lookup, arch='x64', glibc=true) => resolveNativePackage(manifest, 'linux', arch, glibc, lookup);

test('unsupported targets never suggest a nonexistent package', () => {
  for (const [arch,glibc] of [['arm64',true],['x64',false]]) {
    assert.throws(() => resolve(assert.fail, arch, glibc), error => {
      assert.match(error.message, glibc ? /linux-arm64/ : /glibc required/);
      assert.doesNotMatch(error.message, /npm install/);
      return true;
    });
  }
});

test('missing and hoisted stale packages give an exact repair command', () => {
  const repair = /npm install @scope\/sdk-linux-x64@1\.2\.3 /;
  assert.throws(() => resolve(() => { throw Object.assign(new Error(),{code:'MODULE_NOT_FOUND'}); }), repair);
  assert.throws(() => resolve(() => ({version:'1.2.2'})), repair);
  assert.equal(resolve(name => ({version:'1.2.3',directory:name})), '@scope/sdk-linux-x64');
});
