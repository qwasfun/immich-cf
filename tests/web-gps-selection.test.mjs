import { test } from 'node:test';
import assert from 'node:assert/strict';
import { hasPhotoCoordinates } from '../src/photo-info.ts';
import { reconcilePhotoLocations } from '../web/src/photo-selection.ts';

test('查看详情提取到零坐标后，仅移除不再符合无 GPS 筛选的照片，保留跨月选择', () => {
  const selected = new Set(['located', 'missing', 'another-month']);
  const locations = new Map([
    ['located', hasPhotoCoordinates({ latitude: 0, longitude: 0 })],
    ['missing', hasPhotoCoordinates({ latitude: null, longitude: null })],
    ['unselected', true],
  ]);
  const result = reconcilePhotoLocations('false', locations, selected);
  assert.deepEqual([...result.excluded], ['located', 'unselected']);
  assert.deepEqual([...result.selected], ['missing', 'another-month']);
  assert.equal(selected.size, 3);
  assert.deepEqual(
    [...reconcilePhotoLocations('false', locations, new Set(['located'])).selected],
    [],
  );
});

test('有效定位被手动清除后离开有 GPS 结果，未设筛选和仍匹配时无需重查', () => {
  const selected = new Set(['photo']);
  const locations = new Map([['photo', true]]);
  assert.equal(reconcilePhotoLocations('true', locations, selected), null);
  locations.set('photo', false);
  assert.equal(reconcilePhotoLocations('all', locations, selected), null);
  assert.equal(reconcilePhotoLocations('false', locations, selected), null);
  assert.equal(reconcilePhotoLocations('true', locations, selected).selected.size, 0);
  assert.equal(hasPhotoCoordinates({ latitude: -90, longitude: 180 }), true);
  assert.equal(hasPhotoCoordinates({ latitude: 0, longitude: null }), false);
  assert.equal(hasPhotoCoordinates({ latitude: 91, longitude: 0 }), false);
  assert.equal(hasPhotoCoordinates({ latitude: 1, longitude: NaN }), false);
});

test('提取结果晚于批量确认框时，废弃包含已移出项的目标，保留无关操作', () => {
  const selected = new Set(['a', 'b']);
  const locations = new Map([['a', true]]);
  assert.equal(
    reconcilePhotoLocations('false', locations, selected, ['a', 'b']).dismissAction,
    true,
  );
  assert.equal(reconcilePhotoLocations('false', locations, selected, ['b']).dismissAction, false);
  assert.equal(reconcilePhotoLocations('false', locations, selected).dismissAction, false);
});
