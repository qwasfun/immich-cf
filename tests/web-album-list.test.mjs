import test from 'node:test';
import assert from 'node:assert/strict';
import { albumList } from '../web/src/album-list.ts';

test('置顶相册和普通相册各自遵循所选排序，搜索后仍保持分组', () => {
  const albums = [1, 2, 3, 4].map((n) => ({
    id: String(n),
    albumName: '相册 ' + n,
    description: n < 4 ? '旅行' : '',
    isPinned: n % 2 === 0,
    assetCount: [2, 3, 1, 4][n - 1],
    createdAt: '2026-01-0' + n,
    updatedAt: '2026-02-0' + (5 - n),
  }));
  const ids = (order, query = '') =>
    albumList(albums, query, order)
      .map((a) => a.id)
      .join('');
  assert.equal(ids('updated'), '2413');
  assert.equal(ids('created'), '4231');
  assert.equal(ids('count'), '4213');
  assert.equal(ids('name'), '2413');
  assert.equal(ids('created', '旅行'), '231');
  assert.equal(ids('name', '相册 1'), '1');
  assert.equal(albums.map((a) => a.id).join(''), '1234');
});
