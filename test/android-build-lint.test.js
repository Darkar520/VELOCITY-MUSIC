import test from 'node:test';
import assert from 'node:assert/strict';
import { ESLint } from 'eslint';

test('Gradle reports are ignored but the same browser global fails in backend code', async () => {
  const lint = new ESLint();
  const source = 'window.onload = () => {};';
  for (const dir of ['android/build', 'android/.gradle', 'android/out']) {
    const filePath = dir + '/reports/tests/testProdDebugUnitTest/js/report.js';
    assert.equal(await lint.isPathIgnored(filePath), true);
    assert.deepEqual(await lint.lintText(source, { filePath, warnIgnored: false }), []);
  }
  const [control] = await lint.lintText(source, { filePath: 'src/report.js' });
  assert.ok(control.messages.some(m => m.ruleId === 'no-undef' && m.severity === 2));
});
