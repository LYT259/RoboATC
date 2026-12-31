import test from 'node:test';
import assert from 'node:assert/strict';
import { findNonSystemDylibs, parseOtoolDeps } from './prepare-sidecars.mjs';

test('parseOtoolDeps 与 findNonSystemDylibs 放行官方独立版 Node（单架构与 universal）', () => {
  const sample = `
node-universal-apple-darwin (architecture x86_64):
\t/System/Library/Frameworks/CoreFoundation.framework/Versions/A/CoreFoundation (compatibility version 150.0.0, current version 3502.1.255)
\t/System/Library/Frameworks/Security.framework/Versions/A/Security (compatibility version 1.0.0, current version 61439.120.27)
\t/usr/lib/libc++.1.dylib (compatibility version 1.0.0, current version 1900.180.0)
\t/usr/lib/libSystem.B.dylib (compatibility version 1.0.0, current version 1351.0.0)
node-universal-apple-darwin (architecture arm64):
\t/System/Library/Frameworks/CoreFoundation.framework/Versions/A/CoreFoundation (compatibility version 150.0.0, current version 3502.1.255)
\t/usr/lib/libSystem.B.dylib (compatibility version 1.0.0, current version 1351.0.0)
`;
  const deps = parseOtoolDeps(sample);
  assert.equal(deps.length, 6);
  assert.deepEqual(findNonSystemDylibs(deps), []);
});

test('findNonSystemDylibs 拦截 Homebrew @rpath 与 /opt/homebrew 动态库依赖（Issue #24）', () => {
  const sample = `
node-aarch64-apple-darwin:
\t@rpath/libnode.147.dylib (compatibility version 0.0.0, current version 0.0.0)
\t/usr/lib/libz.1.dylib (compatibility version 1.0.0, current version 1.2.12)
\t/opt/homebrew/opt/libuv/lib/libuv.1.dylib (compatibility version 1.0.0, current version 1.0.0)
\t/opt/homebrew/opt/simdjson/lib/libsimdjson.38.dylib (compatibility version 38.0.0, current version 38.0.0)
\t/usr/local/Cellar/openssl@3/3.4.0/lib/libcrypto.3.dylib (compatibility version 3.0.0, current version 3.0.0)
\t/usr/lib/libSystem.B.dylib (compatibility version 1.0.0, current version 1359.40.3)
`;
  const deps = parseOtoolDeps(sample);
  assert.deepEqual(findNonSystemDylibs(deps), [
    '@rpath/libnode.147.dylib',
    '/opt/homebrew/opt/libuv/lib/libuv.1.dylib',
    '/opt/homebrew/opt/simdjson/lib/libsimdjson.38.dylib',
    '/usr/local/Cellar/openssl@3/3.4.0/lib/libcrypto.3.dylib',
  ]);
});
