import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

import {
  QUALITY_ORDER,
  QUALITY_MODES,
  PROCESSED_QUALITIES,
  normalizeQualityMode,
  qualityModeFloor,
  actualQualityFromInfo,
} from '../shared/audio-probe.js';

const root = fileURLToPath(new URL('../', import.meta.url));

test('plugin.json quality setting excludes master and other processed tiers', () => {
  const manifest = JSON.parse(readFileSync(path.join(root, 'plugin.json'), 'utf8'));
  const qualitySetting = manifest.settings.find((s) => s.key === 'quality');
  assert.ok(qualitySetting, 'missing quality setting');
  const values = qualitySetting.options.map((o) => o.value);
  assert.deepEqual(values, ['auto_best', 'hires', 'lossless', 'high', 'standard']);
  for (const processed of PROCESSED_QUALITIES) {
    assert.equal(values.includes(processed), false, `processed quality ${processed} must not appear in plugin.json`);
  }
});

test('audio-probe caps quality tiers at original hires and downgrades legacy processed modes', () => {
  assert.deepEqual(QUALITY_ORDER, ['128k', '192k', '320k', 'flac', 'flac24bit', 'hires']);
  assert.deepEqual(QUALITY_MODES, ['auto_best', 'hires', 'lossless', 'high', 'standard']);
  for (const legacy of ['master', 'jymaster', 'jyeffect', 'sky', 'atmos', 'atmos2', 'atmos_plus']) {
    assert.equal(normalizeQualityMode(legacy), 'hires', `${legacy} should normalize to hires`);
  }
  assert.equal(qualityModeFloor('master'), 'hires');
  assert.equal(
    actualQualityFromInfo({ container: 'flac', lossless: true, bitsPerSample: 24, sampleRate: 192000 }),
    'hires',
  );
});

test('providers do not request NetEase jymaster/jyeffect/sky or QQ AI00/Q000 processed tiers', () => {
  const ne = readFileSync(path.join(root, 'providers/netease/api.js'), 'utf8');
  const qq = readFileSync(path.join(root, 'providers/qq/api.js'), 'utf8');
  assert.equal(ne.includes("'jymaster'"), false, 'netease provider must not request jymaster');
  assert.equal(ne.includes("'jyeffect'"), false, 'netease provider must not request jyeffect');
  assert.equal(qq.includes("'AI00'"), false, 'qq provider must not request AI00 master');
  assert.equal(qq.includes("'Q000'"), false, 'qq provider must not request Q000 atmos2');
});
