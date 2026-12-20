import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID, randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import bcrypt from 'bcryptjs';
import { getPlatformProxy, unstable_dev } from 'wrangler';
import { liveJpeg, liveMov, liveHeic, pairId } from './fixtures/live-photo-media.mjs';
import { photoJpeg, photoTiff, pngWithExif } from './fixtures/photo-metadata.mjs';

const state = path.resolve('work', `web-v1-${randomUUID()}`),
  root = '/api/immich-cf/web',
  adminRoot = '/api/immich-cf/admin/users';
const password = 'web-v1-test-private-password';
const manifest = JSON.parse(await readFile('docs/compatibility-manifest.json', 'utf8'));
let worker, platform, db, bucket, passwordHash, origin;
before(async () => {
  await mkdir(state, { recursive: true });
  const require = createRequire(import.meta.url),
    cli = path.resolve(path.dirname(require.resolve('wrangler')), '../bin/wrangler.js');
  execFileSync(
    process.execPath,
    [
      cli,
      'd1',
      'migrations',
      'apply',
      'IMMICH_CF_DB',
      '--env',
      'dev',
      '--local',
      '--persist-to',
      state,
    ],
    { stdio: 'pipe' },
  );
  platform = await getPlatformProxy({
    configPath: 'wrangler.json',
    environment: 'dev',
    persist: { path: path.join(state, 'v3') },
    remoteBindings: false,
  });
  db = platform.env.IMMICH_CF_DB;
  bucket = platform.env.IMMICH_CF_MEDIA;
  passwordHash = await bcrypt.hash(password, 12);
  worker = await unstable_dev('tests/fixtures/web-worker.ts', {
    config: 'wrangler.json',
    env: 'dev',
    local: true,
    ip: '127.0.0.1',
    port: 0,
    persist: true,
    persistTo: state,
    experimental: { forceLocal: true, watch: false, disableExperimentalWarning: true },
  });
  origin = await (await worker.fetch('/__test/origin')).text();
});
after(async () => {
  await worker?.stop();
  await platform?.dispose();
});
async function user(operator = false) {
  const id = randomUUID(),
    token = randomBytes(32).toString('hex'),
    email = id + '@example.invalid';
  await db
    .prepare(
      'INSERT INTO users(id,email,name,password_hash,created_at,update_id) VALUES(?,?,?,?,?,?)',
    )
    .bind(id, email, '网页测试', passwordHash, new Date().toISOString(), randomUUID())
    .run();
  const sessionId = randomUUID();
  await db
    .prepare('INSERT INTO sessions(id,user_id,token_hash,expires_at) VALUES(?,?,?,?)')
    .bind(sessionId, id, createHash('sha256').update(token).digest('hex'), Date.now() + 3600000)
    .run();
  if (operator) await db.prepare('INSERT INTO operations_admins VALUES(?)').bind(id).run();
  return { id, token, email, sessionId };
}
const call = (route, u, method = 'GET', body, extra = {}) =>
  worker.fetch(route, {
    method,
    headers: {
      ...(u ? { Authorization: `Bearer ${u.token}` } : {}),
      Origin: origin,
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      ...extra,
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
async function seed(u, content = liveJpeg(pairId()), mime = 'image/jpeg', fields = {}) {
  const id = fields.id ?? randomUUID(),
    key = `${u.id}/${id}`,
    checksum = createHash('sha1').update(content).digest('base64');
  await bucket.put(key, content, { sha1: createHash('sha1').update(content).digest() });
  await db
    .prepare(
      `INSERT INTO assets(id,owner_id,checksum,object_key,filename,mime,bytes,width,height,created_at,file_created_at,file_modified_at,favorite,r2_sha1_verified,media_type,visibility,pair_id,logical_key,live_photo_video_id)
    VALUES(?,?,?,?,?,?,?,64,48,?,?,?,0,1,?,?,?,?,?)`,
    )
    .bind(
      id,
      u.id,
      checksum,
      key,
      fields.filename ??
        'private-photo.' + (mime === 'image/heic' ? 'heic' : mime === 'image/png' ? 'png' : 'jpg'),
      mime,
      content.length,
      new Date().toISOString(),
      fields.date ?? '2026-11-02T00:00:00.000Z',
      '2026-11-02T00:00:00.000Z',
      fields.type ?? 'IMAGE',
      fields.visibility ?? 'timeline',
      fields.pair ?? null,
      fields.pair ? 'live:' + fields.pair : '',
      fields.video ?? null,
    )
    .run();
  return { id, content, key };
}
test('照片资料提取相机、GPS和原件日期，旧照片时间及原件字节和 App 标识保持', async () => {
  const u = await user(),
    foreign = await user(),
    photo = await seed(u, photoJpeg());
  const opaque = JSON.stringify([
    { key: 'mobile-app', value: { iCloudId: 'private-cloud-id', location: { test: true } } },
  ]);
  await db.prepare('UPDATE assets SET metadata=? WHERE id=?').bind(opaque, photo.id).run();
  const route = `${root}/assets/${photo.id}/metadata`,
    before = await (await call(route, u)).json();
  assert.equal(before.extracted, false);
  const read = await call(route + '/extract', u, 'POST', { version: before.version });
  assert.equal(read.status, 200);
  const data = await read.json();
  assert.equal(data.make, 'Example Camera');
  assert.equal(data.model, 'Test Model');
  assert.equal(data.iso, 200);
  assert.equal(data.latitude, 31.2083333);
  assert.equal(data.longitude, 121.5);
  assert.equal(data.source.originalDateTime, '2020-01-01T00:30:00.125');
  assert.equal(data.source.originalOffset, '+08:00');
  assert.equal(data.fileCreatedAt, before.fileCreatedAt);
  assert.doesNotMatch(JSON.stringify(data), /object_key|iCloudId|private-cloud-id|checksum|token/);
  assert.equal(
    (await db.prepare('SELECT metadata FROM assets WHERE id=?').bind(photo.id).first()).metadata,
    opaque,
  );
  assert.equal((await call(route, foreign)).status, 404);
  assert.equal((await call(route, null)).status, 401);
  assert.equal(
    (
      await call(
        route + '/extract',
        u,
        'POST',
        { version: data.version },
        { Origin: 'https://foreign.invalid' },
      )
    ).status,
    403,
  );
  assert.equal(
    (
      await call(root + '/photo-metadata', u, 'PATCH', {
        ids: [photo.id],
        version: data.version,
        description: '手动说明',
        latitude: null,
        longitude: null,
      })
    ).status,
    200,
  );
  const updated = await (await call(route, u)).json();
  const repeat = await (
    await call(route + '/extract', u, 'POST', { version: updated.version })
  ).json();
  assert.equal(repeat.description, '手动说明');
  assert.equal(repeat.latitude, null);
  assert.equal(repeat.longitude, null);
  const original = await bucket.get(photo.key);
  assert.deepEqual(Buffer.from(await original.arrayBuffer()), photo.content);
});

test('照片资料修改同步官方 EXIF 与本地拍摄时间，重定位跟随改时照片且游标失效', async () => {
  const u = await user(),
    livePair = pairId(),
    motion = await seed(u, liveMov(livePair), 'video/quicktime', {
      type: 'VIDEO',
      visibility: 'hidden',
      pair: livePair,
    }),
    photo = await seed(u, photoJpeg({ pair: livePair }), 'image/jpeg', {
      pair: livePair,
      video: motion.id,
    }),
    other = await seed(u, photoJpeg({ local: '2021:01:01 12:00:00' }));
  const album = await (
    await call('/api/albums', u, 'POST', { albumName: '资料同步', assetIds: [photo.id] })
  ).json();
  const route = `${root}/assets/${photo.id}/metadata`,
    prior = await (await call(route, u)).json();
  const oldPage = await (await call(root + '/assets?limit=1', u)).json();
  const r = await call(root + '/photo-metadata', u, 'PATCH', {
    ids: [photo.id],
    version: prior.version,
    description: '新描述',
    latitude: 0,
    longitude: 0,
    dateTime: '2020-01-01T00:30:00.125',
    timeZone: 'Asia/Shanghai',
  });
  assert.equal(r.status, 200);
  const updated = await (await call('/api/assets/' + photo.id, u)).json();
  assert.equal(updated.fileCreatedAt, '2019-12-31T16:30:00.125Z');
  assert.equal(updated.localDateTime, '2020-01-01T00:30:00.125Z');
  assert.equal(updated.livePhotoVideoId, motion.id);
  assert.equal(updated.exifInfo.description, '新描述');
  assert.equal(updated.exifInfo.latitude, 0);
  assert.equal(updated.exifInfo.timeZone, 'Asia/Shanghai');
  const seek = await (
    await call(
      root +
        '/assets?anchorTime=' +
        encodeURIComponent(prior.fileCreatedAt) +
        '&anchorId=' +
        photo.id,
      u,
    )
  ).json();
  assert.equal(seek.items[0].id, photo.id);
  assert.equal((await call(root + '/assets?cursor=' + oldPage.nextCursor, u)).status, 409);
  const syncResponse = await call('/api/sync/stream', u, 'POST', {
    types: ['AssetsV2', 'AssetExifsV1', 'AlbumAssetsV2', 'AlbumAssetExifsV1'],
    reset: true,
  });
  assert.equal(syncResponse.status, 200);
  const events = (await syncResponse.text()).trim().split('\n').map(JSON.parse);
  const exif = events.find((e) => e.type === 'AssetExifV1' && e.data.assetId === photo.id);
  assert.ok(
    events.findIndex((e) => e.type === 'AssetV2' && e.data.id === photo.id) < events.indexOf(exif),
  );
  assert.ok(
    events.some((e) => e.type === 'AlbumAssetCreateV2' && e.data.id === photo.id) &&
      events.findIndex((e) => e.type === 'AlbumAssetCreateV2' && e.data.id === photo.id) <
        events.findIndex((e) => e.type === 'AlbumAssetExifCreateV1' && e.data.assetId === photo.id),
  );
  assert.equal(exif.data.description, '新描述');
  assert.equal(exif.data.dateTimeOriginal, updated.fileCreatedAt);
  assert.equal(exif.data.timeZone, 'Asia/Shanghai');
  assert.ok(events.some((e) => e.type === 'AlbumAssetExifCreateV1' && e.data.assetId === photo.id));
  const spec = JSON.parse(await readFile(`docs/${manifest.upstream.openapi.file}`, 'utf8'))
    .components.schemas.SyncAssetExifV1;
  for (const key of spec.required) assert.ok(Object.hasOwn(exif.data, key), key);
  assert.equal(events.at(-1).type, 'SyncCompleteV1');
  assert.equal(
    (await call('/api/sync/ack', u, 'POST', { acks: events.map((e) => e.ack) })).status,
    204,
  );
  const current = await (await call(route, u)).json();
  assert.equal(
    (
      await call(root + '/photo-metadata', u, 'PATCH', {
        ids: [photo.id, other.id],
        version: current.version,
        shiftMinutes: -60,
      })
    ).status,
    200,
  );
  const delta = await (
    await call('/api/sync/stream', u, 'POST', {
      types: ['AssetsV2', 'AssetExifsV1', 'AlbumAssetExifsV1'],
    })
  ).text();
  assert.match(delta, /AlbumAssetExifUpdateV1/);
  assert.match(delta, /2019-12-31T15:30:00.125Z/);
  assert.equal((await (await call('/api/albums/' + album.id, u)).json()).assetCount, 1);
  const original = await call(`${root}/assets/${photo.id}/download`, u);
  assert.deepEqual(Buffer.from(await original.arrayBuffer()), photo.content);
  const originalMotion = await call(`${root}/assets/${photo.id}/download?component=motion`, u);
  assert.deepEqual(Buffer.from(await originalMotion.arrayBuffer()), motion.content);
});

test('照片资料批量时间修正保留间隔，字段错误、过期版本、账号和事务中撤销均不部分写入', async () => {
  const u = await user(),
    foreign = await user(),
    a = await seed(u, photoJpeg(), 'image/jpeg', { date: '2026-01-01T00:00:00.125Z' }),
    b = await seed(u, photoJpeg({ local: '2022:01:01 00:00:00' }), 'image/jpeg', {
      date: '2026-01-01T01:20:00.500Z',
    }),
    f = await seed(foreign);
  const get = async () => await (await call(`${root}/assets/${a.id}/metadata`, u)).json();
  const before = await get(),
    patch = { ids: [a.id, b.id], version: before.version, shiftMinutes: 480 };
  assert.equal((await call(root + '/photo-metadata', u, 'PATCH', patch)).status, 200);
  const [one, two] = await Promise.all([
    db.prepare('SELECT file_created_at FROM assets WHERE id=?').bind(a.id).first(),
    db.prepare('SELECT file_created_at FROM assets WHERE id=?').bind(b.id).first(),
  ]);
  assert.equal(one.file_created_at, '2026-01-01T08:00:00.125Z');
  assert.equal(Date.parse(two.file_created_at) - Date.parse(one.file_created_at), 80 * 60000 + 375);
  assert.equal((await call(root + '/photo-metadata', u, 'PATCH', patch)).status, 409);
  const current = await get();
  for (const [extra, field] of [
    [{ latitude: 20 }, 'latitude/longitude'],
    [{ latitude: 91, longitude: 0 }, 'latitude'],
    [{ dateTime: '2026-03-08T02:30', timeZone: 'America/Los_Angeles' }, 'dateTime/timeZone'],
    [{ dateTime: '2026-02-30T00:00', timeZone: 'UTC' }, 'dateTime'],
    [{ timeZone: 'bad-zone' }, 'timeZone'],
    [{ shiftMinutes: 0 }, 'shiftMinutes'],
    [{ description: 'x'.repeat(2001) }, 'description'],
  ]) {
    const response = await call(root + '/photo-metadata', u, 'PATCH', {
      ids: [a.id, b.id],
      version: current.version,
      ...extra,
    });
    assert.equal(response.status, 400);
    assert.deepEqual((await response.json()).errors[0].path, [field]);
  }
  assert.equal(
    (
      await call(root + '/photo-metadata', u, 'PATCH', {
        ids: [a.id, f.id],
        version: current.version,
        shiftMinutes: 10,
      })
    ).status,
    404,
  );
  const unchanged = await get();
  assert.equal(unchanged.fileCreatedAt, one.file_created_at);
  assert.equal(unchanged.version, current.version);
  const revoke = await call(
    root + '/photo-metadata',
    u,
    'PATCH',
    { ids: [a.id, b.id], version: current.version, shiftMinutes: 10 },
    { 'x-test-revoke-photo-session': u.sessionId },
  );
  assert.equal(revoke.status, 401);
  assert.equal(
    (await db.prepare('SELECT file_created_at FROM assets WHERE id=?').bind(a.id).first())
      .file_created_at,
    one.file_created_at,
  );
  assert.equal((await db.prepare('SELECT COUNT(*) n FROM web_photo_guards').first()).n, 0);
});

test('照片资料新 Web 上传优先 EXIF 时间，JPEG/PNG/HEIC 提取一致，无偏移使用浏览器时区，原生上传尊重提交时间', async () => {
  const u = await user();
  const send = async (content, name, route = root + '/upload', zone = 'Asia/Shanghai') => {
    const form = new FormData();
    form.append('assetData', new File([content], name));
    form.append('fileCreatedAt', '2026-11-11T00:00:00.000Z');
    form.append('fileModifiedAt', '2026-11-10T00:00:00.000Z');
    const encoded = new Request('http://localhost', { method: 'POST', body: form });
    const response = await worker.fetch(route, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + u.token,
        Origin: origin,
        'x-immich-cf-time-zone': zone,
        'Content-Type': encoded.headers.get('content-type'),
      },
      body: await encoded.arrayBuffer(),
    });
    assert.equal(response.status, 201, await response.clone().text());
    return (await response.json()).id;
  };
  const png = pngWithExif(await readFile('tests/fixtures/small.png'));
  for (const [bytes, name] of [
    [photoJpeg(), 'meta.jpg'],
    [png, 'meta.png'],
    [liveHeic('unused', photoTiff()), 'meta.heic'],
  ]) {
    const id = await send(bytes, name),
      data = await (await call(`${root}/assets/${id}/metadata`, u)).json();
    assert.equal(data.fileCreatedAt, '2019-12-31T16:30:00.125Z');
    assert.equal(data.fileModifiedAt, '2026-11-10T00:00:00.000Z');
    assert.equal(data.timeSource, 'exif');
    assert.equal(data.iso, 200);
    assert.equal(data.latitude, 31.2083333);
  }
  const noOffset = await send(
    photoJpeg({ offset: null }),
    'no-zone.jpg',
    root + '/upload',
    'America/Los_Angeles',
  );
  assert.equal(
    (await (await call(`${root}/assets/${noOffset}/metadata`, u)).json()).fileCreatedAt,
    '2020-01-01T08:30:00.125Z',
  );
  const native = await send(
    photoJpeg({ local: '2023:01:01 12:00:00' }),
    'native.jpg',
    '/api/assets',
  );
  assert.equal(
    (await (await call(`${root}/assets/${native}/metadata`, u)).json()).fileCreatedAt,
    '2026-11-11T00:00:00.000Z',
  );
});

test('照片资料批量修正覆盖 1000 项，未选项目不变，超过上限拒绝且可按修改后时间定位', async () => {
  const u = await user(),
    ids = Array.from({ length: 1001 }, () => randomUUID()),
    start = Date.parse('2024-01-01T00:00:00.125Z');
  for (let at = 0; at < ids.length; at += 40)
    await db.batch(
      ids
        .slice(at, at + 40)
        .map((id, n) =>
          db
            .prepare(
              "INSERT INTO assets(id,owner_id,checksum,object_key,filename,mime,bytes,width,height,created_at,file_created_at,file_modified_at,favorite) VALUES(?,?,?,?,?,'image/jpeg',4,1,1,?,?,?,0)",
            )
            .bind(
              id,
              u.id,
              id,
              u.id + '/' + id,
              'bulk-time.jpg',
              new Date(start).toISOString(),
              new Date(start + (at + n) * 1000).toISOString(),
              new Date(start).toISOString(),
            ),
        ),
    );
  const original = await (await call(`${root}/assets/${ids[0]}/metadata`, u)).json();
  const response = await call(root + '/photo-metadata', u, 'PATCH', {
    ids: ids.slice(0, 1000),
    version: original.version,
    shiftMinutes: 90,
  });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).updated, 1000);
  const aggregate = await db
    .prepare(
      "SELECT COUNT(*) n,MIN(file_created_at) first,MAX(file_created_at) last FROM assets WHERE owner_id=? AND photo_metadata<>'{}'",
    )
    .bind(u.id)
    .first();
  assert.equal(aggregate.n, 1000);
  assert.equal(aggregate.first, '2024-01-01T01:30:00.125Z');
  assert.equal(aggregate.last, '2024-01-01T01:46:39.125Z');
  const untouched = await (await call(`${root}/assets/${ids[1000]}/metadata`, u)).json();
  assert.equal(untouched.fileCreatedAt, '2024-01-01T00:16:40.125Z');
  assert.equal(
    (
      await call(root + '/photo-metadata', u, 'PATCH', {
        ids,
        version: untouched.version,
        shiftMinutes: 10,
      })
    ).status,
    400,
  );
  const seek = await (
    await call(
      root +
        '/assets?anchorId=' +
        ids[0] +
        '&anchorTime=' +
        encodeURIComponent(original.fileCreatedAt),
      u,
    )
  ).json();
  assert.equal(seek.items[0].id, ids[0]);
});

test('网页入口与深链接可用，API/未知路径不回落 HTML，未登录数据私有', async () => {
  for (const route of [
    '/',
    '/photos',
    '/archive',
    '/map',
    '/map/library/30,120,32,122',
    '/map/library/30%2C120%2C32%2C122',
    '/memories',
    '/memories/2026-01-01',
    '/memories/2026-01-01/2024',
    '/albums',
    '/account',
    '/admin/users',
    '/share',
    '/shares',
  ]) {
    const r = await call(route);
    assert.equal(r.status, 200);
    assert.match(r.headers.get('content-type'), /html/);
    assert.match(await r.text(), /lang="zh-CN"/);
    assert.match(r.headers.get('content-security-policy'), /frame-ancestors 'none'/);
    if (route.startsWith('/share')) {
      assert.equal(r.headers.get('referrer-policy'), 'no-referrer');
      assert.match(r.headers.get('x-robots-tag'), /noindex/);
    }
  }
  const unknown = await call('/api/unknown');
  assert.equal(unknown.status, 501);
  assert.match(unknown.headers.get('content-type'), /json/);
  assert.equal((await call('/unknown')).status, 404);
  assert.equal((await call('/memories/invalid')).status, 404);
  assert.equal((await call('/map/invalid')).status, 404);
  assert.equal((await call('/assets/missing-file.js')).status, 404);
  const r = await call(root + '/bootstrap');
  assert.equal(r.status, 401);
  assert.equal(r.headers.get('cache-control'), 'no-store');
  assert.equal((await call(root + '/wrong/bootstrap')).status, 404);
});
test('初始化权限独立于官方 isAdmin，名额来自服务端且无密码/令牌泄露', async () => {
  const u = await user(true),
    r = await call(root + '/bootstrap', u),
    data = await r.json();
  assert.equal(data.canManageAccounts, true);
  assert.equal(data.limits.assetLimit, 10000);
  assert.equal(data.support.upload, true);
  assert.equal(data.support.share, true);
  assert.equal(data.limits.upload.photoBytes, 20_000_000);
  assert.equal(data.limits.upload.motionBytes, 64 * 1024 ** 2);
  assert.equal(data.user.id, u.id);
  assert.doesNotMatch(JSON.stringify(data), /password_hash|token_hash|object_key/);
  assert.equal((await (await call('/api/users/me', u)).json()).isAdmin, false);
});

const shares = root + '/shares';
const shared = root + '/shared';
const previewOf = (id) => `${shared}/assets/${id}/preview`;
const gpsRoot = root + '/gps-jobs';
async function gpsPlan(u, scope = 'mapView=library') {
  const response = await call(gpsRoot + '/preview?' + scope, u);
  assert.equal(response.status, 200);
  return response.json();
}
async function gpsStart(u, scope = 'mapView=library') {
  const plan = await gpsPlan(u, scope),
    response = await call(gpsRoot, u, 'POST', { scope, version: plan.version });
  assert.equal(response.status, 201);
  return response.json();
}
async function gpsStep(u, id, headers = {}) {
  const response = await call(gpsRoot + '/' + id + '/step', u, 'POST', {}, headers);
  assert.equal(response.status, 200);
  return response.json();
}
async function gpsControl(u, id, action, ids) {
  const response = await call(gpsRoot + '/' + id, u, 'PATCH', { action, ...(ids ? { ids } : {}) });
  assert.equal(response.status, 200);
  return response.json();
}
test('旧照片 GPS 批量计划包含尚未定位的完整来源，组合筛选/相册/归档与账号隔离', async () => {
  const u = await user(),
    foreign = await user(),
    a = await seed(u, photoJpeg(), undefined, { filename: 'GPS旧照_a.jpg' }),
    b = await seed(u),
    fresh = await seed(u),
    trash = await seed(u);
  await db
    .prepare('UPDATE assets SET favorite=1,tags=?,rating=4 WHERE id=?')
    .bind('["旅行"]', a.id)
    .run();
  await db.prepare('UPDATE assets SET archived=1 WHERE id=?').bind(b.id).run();
  await db
    .prepare('UPDATE assets SET photo_metadata=? WHERE id=?')
    .bind('{"extracted":true,"source":{}}', fresh.id)
    .run();
  await db
    .prepare('UPDATE assets SET deleted_at=? WHERE id=?')
    .bind(new Date().toISOString(), trash.id)
    .run();
  const pair = pairId();
  await seed(u, liveMov(pair), 'video/quicktime', { type: 'VIDEO', visibility: 'hidden', pair });
  await seed(foreign);
  const album = await (
    await call('/api/albums', u, 'POST', { albumName: '旧照', assetIds: [a.id, b.id] })
  ).json();
  assert.equal((await gpsPlan(u)).count, 2);
  assert.equal((await gpsPlan(u, 'mapView=photos')).count, 1);
  assert.equal((await gpsPlan(u, 'mapView=archive')).count, 1);
  assert.equal((await gpsPlan(u, 'mapView=favorites')).count, 1);
  const scope =
    'mapView=album&albumId=' +
    album.id +
    '&tag=' +
    encodeURIComponent('旅行') +
    '&rating=gte4&type=jpeg&q=GPS';
  assert.equal((await gpsPlan(u, scope)).count, 1);
  assert.equal(
    (await call(gpsRoot + '/preview?mapView=album&albumId=' + album.id, foreign)).status,
    404,
  );
  const job = await gpsStart(u, scope);
  assert.equal(job.total, 1);
  assert.equal(job.pending, 1);
  assert.doesNotMatch(JSON.stringify(job), /object_key|checksum|session_id|token|lease":/);
  assert.equal((await call(gpsRoot + '/' + job.id, foreign)).status, 404);
  assert.equal((await call(gpsRoot + '/' + job.id + '/step', foreign, 'POST', {})).status, 404);
  assert.equal(
    (await call(gpsRoot + '/' + job.id, foreign, 'PATCH', { action: 'cancel' })).status,
    404,
  );
});
test('批量 GPS 读取进度区分可定位/无定位，保留手动覆盖清除、时间、原件和 App 私有资料', async () => {
  const u = await user(),
    a = await seed(u, photoJpeg()),
    b = await seed(u),
    cleared = await seed(u, photoJpeg({ local: '2021:01:01 00:00:00' })),
    overridden = await seed(u, photoJpeg({ local: '2022:01:01 00:00:00' }));
  const opaque = JSON.stringify([
    { key: 'mobile-app', value: { opaqueCloudId: 'unchanged-private-id' } },
  ]);
  await db
    .prepare('UPDATE assets SET metadata=?,favorite=1,tags=?,rating=5 WHERE id=?')
    .bind(opaque, '["保持"]', a.id)
    .run();
  await db
    .prepare('UPDATE assets SET photo_metadata=?,local_date_time=?,archived=1 WHERE id=?')
    .bind(
      JSON.stringify({
        extracted: false,
        source: {},
        overrides: { latitude: null, longitude: null, description: '手动说明' },
        timeZone: 'Asia/Shanghai',
        timeSource: 'manual',
      }),
      '2026-11-02T08:00:00.000Z',
      cleared.id,
    )
    .run();
  await db
    .prepare('UPDATE assets SET photo_metadata=? WHERE id=?')
    .bind(JSON.stringify({ overrides: { latitude: 0, longitude: 0 } }), overridden.id)
    .run();
  const before = await db
    .prepare(
      'SELECT id,file_created_at,local_date_time,metadata FROM assets WHERE owner_id=? ORDER BY id',
    )
    .bind(u.id)
    .all();
  let job = await gpsStart(u);
  assert.equal(job.total, 4);
  const sourceVersion = (await (await call(root + '/map', u)).json()).version;
  for (let i = 0; i < 4; i++) {
    job = await gpsStep(u, job.id);
    assert.equal(job.processed, i + 1);
    assert.equal(job.pending, 3 - i);
  }
  assert.equal(job.state, 'complete');
  assert.equal(job.succeeded, 4);
  assert.equal(job.located, 2);
  assert.equal(job.noGps, 2);
  assert.equal(job.failed, 0);
  assert.equal((await gpsPlan(u)).count, 0);
  const after = await db
    .prepare(
      'SELECT id,file_created_at,local_date_time,metadata FROM assets WHERE owner_id=? ORDER BY id',
    )
    .bind(u.id)
    .all();
  assert.deepEqual(after.results, before.results);
  const manual = await (await call(root + '/assets/' + cleared.id + '/metadata', u)).json();
  assert.equal(manual.latitude, null);
  assert.equal(manual.description, '手动说明');
  assert.equal(manual.timeSource, 'manual');
  assert.equal(manual.timeZone, 'Asia/Shanghai');
  const override = await (await call(root + '/assets/' + overridden.id + '/metadata', u)).json();
  assert.equal(override.latitude, 0);
  assert.equal(override.longitude, 0);
  const photo = await (await call('/api/assets/' + a.id, u)).json();
  assert.equal(photo.isFavorite, true);
  assert.equal(photo.exifInfo.rating, 5);
  assert.equal(photo.exifInfo.make, 'Example Camera');
  const map = await (await call(root + '/map', u)).json();
  assert.equal(map.total, 2);
  assert.notEqual(map.version, sourceVersion);
  for (const seeded of [a, b, cleared, overridden])
    assert.deepEqual(
      Buffer.from(await (await call(root + '/assets/' + seeded.id + '/download', u)).arrayBuffer()),
      seeded.content,
    );
  assert.equal((await gpsStep(u, job.id)).succeeded, 4);
});
test('GPS 批量失败记录具体原因，单张/全部重试只重读失败照片并保留成功进度', async () => {
  const u = await user(),
    success = await seed(u, photoJpeg()),
    missing = await seed(u, photoJpeg({ local: '2020:02:01 00:00:00' })),
    corrupt = await seed(u, photoJpeg({ local: '2020:03:01 00:00:00' }));
  await bucket.delete(missing.key);
  await bucket.put(corrupt.key, Buffer.from('wrong-bytes'));
  let job = await gpsStart(u);
  while (job.state === 'running') job = await gpsStep(u, job.id);
  assert.equal(job.succeeded, 1);
  assert.equal(job.failed, 2);
  assert.equal(job.processed, 3);
  assert.ok(job.failures.every((f) => f.message.includes('照片原件：') && f.tries === 1));
  await bucket.delete(success.key);
  for (const photo of [missing, corrupt])
    await bucket.put(photo.key, photo.content, {
      sha1: createHash('sha1').update(photo.content).digest(),
    });
  job = await gpsControl(u, job.id, 'retry', [missing.id]);
  assert.equal(job.pending, 1);
  assert.equal(job.failed, 1);
  assert.equal(job.succeeded, 1);
  job = await gpsStep(u, job.id);
  assert.equal(job.succeeded, 2);
  assert.equal(job.failed, 1);
  assert.equal(job.state, 'complete');
  job = await gpsControl(u, job.id, 'retry');
  job = await gpsStep(u, job.id);
  assert.equal(job.succeeded, 3);
  assert.equal(job.failed, 0);
  assert.equal(job.located, 3);
  assert.equal(job.processed, 3);
  const rows = await db
    .prepare('SELECT asset_id,tries FROM web_gps_items WHERE job_id=?')
    .bind(job.id)
    .all();
  assert.equal(rows.results.find((r) => r.asset_id === success.id).tries, 1);
  assert.equal(rows.results.find((r) => r.asset_id === missing.id).tries, 2);
});
test('GPS 任务暂停、重开进度、结束和替换有界，原筛选快照不随之后编辑变化', async () => {
  const u = await user(),
    a = await seed(u, photoJpeg()),
    b = await seed(u, photoJpeg({ local: '2021:01:01 00:00:00' }));
  let job = await gpsStart(u);
  job = await gpsControl(u, job.id, 'pause');
  assert.equal(job.state, 'paused');
  assert.equal((await gpsStep(u, job.id)).processed, 0);
  const preview = await gpsPlan(u);
  assert.equal(
    (await call(gpsRoot, u, 'POST', { scope: 'mapView=library', version: preview.version })).status,
    409,
  );
  job = await (await call(gpsRoot, u)).json();
  assert.equal(job.id, (await (await call(gpsRoot + '/' + job.id, u)).json()).id);
  await db.prepare('UPDATE assets SET archived=1 WHERE id=?').bind(a.id).run();
  job = await gpsControl(u, job.id, 'resume');
  job = await gpsStep(u, job.id);
  assert.equal(job.succeeded, 1);
  assert.equal(job.pending, 1);
  const previous = job.id;
  job = await gpsControl(u, job.id, 'cancel');
  assert.equal(job.state, 'cancelled');
  assert.equal(job.pending, 1);
  assert.equal((await gpsStep(u, job.id)).processed, 1);
  job = await gpsStart(u);
  assert.equal(job.total, 1);
  assert.equal((await call(gpsRoot + '/' + previous, u)).status, 404);
  job = await gpsStep(u, job.id);
  assert.equal(job.state, 'complete');
  assert.equal((await gpsPlan(u)).count, 0);
  assert.equal(
    (await db.prepare('SELECT COUNT(*) n FROM web_gps_jobs WHERE owner_id=?').bind(u.id).first()).n,
    1,
  );
  assert.equal(
    (await db.prepare('SELECT COUNT(*) n FROM web_gps_items WHERE job_id=?').bind(job.id).first())
      .n,
    1,
  );
  assert.ok(
    [a.id, b.id].includes(
      job.lastResult
        ? (
            await db
              .prepare('SELECT last_asset_id id FROM web_gps_jobs WHERE id=?')
              .bind(job.id)
              .first()
          ).id
        : '',
    ),
  );
});
const mapRead = async (u, suffix = '') => {
  const response = await call(`${root}/map${suffix ? '?' + suffix : ''}`, u);
  assert.equal(response.status, 200);
  return response.json();
};
test('GPS 1001 张旧照片完整读取，暂停恢复与进度计数准确且每张只处理一次', async () => {
  const u = await user(),
    ids = [];
  for (let start = 0; start < 1001; start += 25) {
    const statements = [];
    for (let i = start; i < Math.min(start + 25, 1001); i++) {
      const id = randomUUID(),
        key = u.id + '/' + id,
        date = '2026-01-01T00:00:00.000Z',
        local = new Date(Date.UTC(2020, 0, 1, 0, 0, i))
          .toISOString()
          .slice(0, 19)
          .replace(/-/g, ':')
          .replace('T', ' '),
        content = photoJpeg({ local }),
        hash = createHash('sha1').update(content).digest();
      ids.push(id);
      await bucket.put(key, content, { sha1: hash });
      statements.push(
        db
          .prepare(
            `INSERT INTO assets(id,owner_id,checksum,object_key,filename,mime,bytes,width,height,created_at,file_created_at,file_modified_at,favorite,r2_sha1_verified)
        VALUES(?,?,?,?,?,'image/jpeg',?,64,48,?,?,?,0,1)`,
          )
          .bind(
            id,
            u.id,
            hash.toString('base64'),
            key,
            'gps-old-' + i + '.jpg',
            content.length,
            date,
            date,
            date,
          ),
      );
    }
    await db.batch(statements);
  }
  let job = await gpsStart(u);
  assert.equal(job.total, 1001);
  assert.equal(job.pending, 1001);
  for (let processed = 0; processed < 1001; processed++) {
    if (processed === 127) {
      job = await gpsControl(u, job.id, 'pause');
      const saved = await (await call(gpsRoot, u)).json();
      assert.equal(saved.processed, 127);
      assert.equal(saved.pending, 874);
      job = await gpsControl(u, saved.id, 'resume');
    }
    job = await gpsStep(u, job.id);
    assert.equal(job.processed, processed + 1);
    assert.equal(job.succeeded, processed + 1);
    assert.equal(job.pending, 1000 - processed);
  }
  assert.equal(job.state, 'complete');
  assert.equal(job.located, 1001);
  assert.equal(job.failed, 0);
  assert.equal(job.skipped, 0);
  assert.equal(
    (await db.prepare('SELECT SUM(tries) n FROM web_gps_items WHERE job_id=?').bind(job.id).first())
      .n,
    1001,
  );
  assert.equal(
    (
      await db
        .prepare(
          "SELECT COUNT(*) n FROM assets WHERE owner_id=? AND json_extract(photo_metadata,'$.extracted')=1 AND file_created_at='2026-01-01T00:00:00.000Z'",
        )
        .bind(u.id)
        .first()
    ).n,
    1001,
  );
  const map = await (await call(root + '/map?zoom=19', u)).json();
  assert.equal(map.total, 1001);
  assert.equal(map.clusters[0].count, 1001);
  assert.equal((await gpsPlan(u)).count, 0);
});
test('GPS 批量兼容 PNG、HEIC 和配对照片，保持 MOV 原件并进入官方 EXIF 同步', async () => {
  const u = await user(),
    pictures = [],
    all = [];
  const png = await seed(u, pngWithExif(await readFile('tests/fixtures/small.png')), 'image/png');
  pictures.push(png);
  all.push(png);
  for (const mime of ['image/jpeg', 'image/heic']) {
    const pair = pairId(),
      video = await seed(u, liveMov(pair), 'video/quicktime', {
        pair,
        type: 'VIDEO',
        visibility: 'hidden',
      });
    const content =
      mime === 'image/heic'
        ? liveHeic(pair, photoTiff({ pair, local: '2021:01:01 00:00:00' }))
        : photoJpeg({ pair });
    const still = await seed(u, content, mime, { pair, video: video.id });
    pictures.push(still);
    all.push(still, video);
  }
  let job = await gpsStart(u);
  assert.equal(job.total, 3);
  while (job.state === 'running') job = await gpsStep(u, job.id);
  assert.equal(job.located, 3);
  assert.equal(job.failed, 0);
  const response = await call('/api/sync/stream', u, 'POST', {
    types: ['AssetsV2', 'AssetExifsV1'],
    reset: true,
  });
  assert.equal(response.status, 200);
  const events = (await response.text()).trim().split('\n').map(JSON.parse);
  assert.equal(events.at(-1).type, 'SyncCompleteV1');
  for (const image of pictures)
    assert.ok(
      events.some(
        (e) =>
          e.type === 'AssetExifV1' &&
          e.data.assetId === image.id &&
          e.data.latitude === 31.2083333 &&
          e.data.longitude === 121.5,
      ),
    );
  for (const original of all)
    assert.deepEqual(
      Buffer.from(await (await bucket.get(original.key)).arrayBuffer()),
      original.content,
    );
  assert.equal((await (await call(root + '/map', u)).json()).total, 3);
});
test('GPS 读取提交前并发编辑会合并最新手动资料，暂停在途读取只完成当前照片', async () => {
  for (const mode of ['edit', 'pause']) {
    const u = await user(),
      a = await seed(u, photoJpeg()),
      b = await seed(u, photoJpeg({ local: '2021:02:01 00:00:00' }));
    let job = await gpsStart(u);
    const first = await db
      .prepare('SELECT asset_id id FROM web_gps_items WHERE job_id=? ORDER BY seq LIMIT 1')
      .bind(job.id)
      .first();
    job = await gpsStep(u, job.id, {
      'x-test-gps-commit': mode,
      'x-test-gps-session': u.sessionId,
      'x-test-gps-job': job.id,
      'x-test-gps-asset': first.id,
    });
    assert.equal(job.succeeded, 1);
    assert.equal(job.pending, 1);
    if (mode === 'edit') {
      const detail = await (await call(root + '/assets/' + first.id + '/metadata', u)).json();
      assert.equal(detail.extracted, true);
      assert.equal(detail.latitude, null);
      assert.equal(detail.longitude, null);
      assert.equal(detail.description, '并发手动说明');
      assert.equal(detail.fileCreatedAt, '2010-01-02T03:04:05.000Z');
      assert.equal(job.noGps, 1);
    } else {
      assert.equal(job.state, 'paused');
      assert.equal((await gpsStep(u, job.id)).succeeded, 1);
      job = await gpsControl(u, job.id, 'resume');
    }
    job = await gpsStep(u, job.id);
    assert.equal(job.state, 'complete');
    assert.equal(job.succeeded, 2);
    assert.equal(job.failed, 0);
    assert.ok([a.id, b.id].includes(first.id));
  }
});
test('GPS 撤销、结束、过期租约及提交失败不产生半份资料或错误进度，租约可安全恢复', async () => {
  await db.prepare('CREATE TABLE gps_test_rollback(flag INTEGER CHECK(flag=0))').run();
  for (const mode of ['revoke', 'cancel', 'expire', 'rollback']) {
    const u = await user(),
      a = await seed(u, photoJpeg());
    const job = await gpsStart(u);
    const before = await db
      .prepare('SELECT photo_metadata,sync_seq FROM assets WHERE id=?')
      .bind(a.id)
      .first();
    const response = await call(
      gpsRoot + '/' + job.id + '/step',
      u,
      'POST',
      {},
      {
        'x-test-gps-commit': mode,
        'x-test-gps-session': u.sessionId,
        'x-test-gps-job': job.id,
        'x-test-gps-asset': a.id,
      },
    );
    assert.equal(response.status, mode === 'revoke' ? 401 : mode === 'rollback' ? 503 : 409);
    assert.deepEqual(
      await db.prepare('SELECT photo_metadata,sync_seq FROM assets WHERE id=?').bind(a.id).first(),
      before,
    );
    const progress = await db
      .prepare('SELECT pending,succeeded,failed FROM web_gps_jobs WHERE id=?')
      .bind(job.id)
      .first();
    assert.deepEqual(progress, { pending: 1, succeeded: 0, failed: 0 });
    if (mode === 'expire' || mode === 'rollback') {
      await db.prepare('UPDATE web_gps_jobs SET lease_until=0 WHERE id=?').bind(job.id).run();
      const resumed = await gpsStep(u, job.id);
      assert.equal(resumed.succeeded, 1);
      assert.equal(resumed.processed, 1);
      assert.equal(resumed.state, 'complete');
    }
  }
  assert.equal((await db.prepare('SELECT COUNT(*) n FROM web_gps_guards').first()).n, 0);
  assert.equal((await db.prepare('SELECT COUNT(*) n FROM web_photo_guards').first()).n, 0);
});
test('GPS 双标签页租约不会重复推进同一照片，删除和其他操作已读取的照片会跳过', async () => {
  const u = await user(),
    a = await seed(u, photoJpeg()),
    b = await seed(u, photoJpeg({ local: '2021:03:01 00:00:00' })),
    c = await seed(u, photoJpeg({ local: '2021:04:01 00:00:00' }));
  let job = await gpsStart(u);
  await db
    .prepare('UPDATE web_gps_jobs SET lease=?,lease_until=?,current_asset_id=? WHERE id=?')
    .bind(randomUUID(), Date.now() + 120000, a.id, job.id)
    .run();
  assert.equal((await call(gpsRoot + '/' + job.id + '/step', u, 'POST', {})).status, 409);
  await db.prepare('UPDATE web_gps_jobs SET lease_until=0 WHERE id=?').bind(job.id).run();
  await db
    .prepare('UPDATE assets SET deleted_at=? WHERE id=?')
    .bind(new Date().toISOString(), b.id)
    .run();
  await db
    .prepare('UPDATE assets SET photo_metadata=? WHERE id=?')
    .bind('{"extracted":true,"source":{}}', c.id)
    .run();
  await bucket.delete(c.key); // already-read entries must not fetch this missing original.
  while (job.state === 'running') job = await gpsStep(u, job.id);
  assert.equal(job.succeeded, 1);
  assert.equal(job.skipped, 2);
  assert.equal(job.failed, 0);
  assert.equal(job.processed, 3);
  const again = await gpsStep(u, job.id);
  assert.equal(again.processed, 3);
});
test('GPS 失败列表超过一页保持完整计数，重试整批失败且拒绝混入成功或其他照片', async () => {
  const u = await user(),
    photos = [];
  for (let i = 0; i < 53; i++) {
    const photo = await seed(u);
    photos.push(photo);
    await bucket.delete(photo.key);
  }
  let job = await gpsStart(u);
  while (job.state === 'running') job = await gpsStep(u, job.id);
  assert.equal(job.failed, 53);
  assert.equal(job.failures.length, 50);
  assert.ok(job.nextFailure);
  const rest = await (
    await call(gpsRoot + '/' + job.id + '?failureAfter=' + job.nextFailure, u)
  ).json();
  assert.equal(rest.failures.length, 3);
  assert.equal(rest.nextFailure, null);
  assert.equal(new Set([...job.failures, ...rest.failures].map((f) => f.id)).size, 53);
  assert.equal(
    (await call(gpsRoot + '/' + job.id, u, 'PATCH', { action: 'retry', ids: [randomUUID()] }))
      .status,
    400,
  );
  for (const photo of photos)
    await bucket.put(photo.key, photo.content, {
      sha1: createHash('sha1').update(photo.content).digest(),
    });
  job = await gpsControl(u, job.id, 'retry');
  while (job.state === 'running') job = await gpsStep(u, job.id);
  assert.equal(job.failed, 0);
  assert.equal(job.succeeded, 53);
  assert.equal(job.processed, 53);
  assert.equal(job.pending, 0);
  assert.equal(
    (await call(gpsRoot + '/' + job.id, u, 'PATCH', { action: 'retry', ids: [photos[0].id] }))
      .status,
    400,
  );
});
test('GPS 任务字段错误、同源保护、计划版本和会话隔离均可定位', async () => {
  const u = await user();
  await seed(u);
  assert.equal((await call(gpsRoot, null)).status, 401);
  assert.equal((await call(gpsRoot + '/preview', null)).status, 401);
  for (const [path, field] of [
    ['/preview?bounds=0,0,1,1', 'bounds'],
    ['/preview?zoom=1', 'zoom'],
    ['/preview?mapView=trash', 'mapView'],
    ['/preview?mapView=photos&mapView=archive', 'mapView'],
  ]) {
    const response = await call(gpsRoot + path, u);
    assert.equal(response.status, 400);
    const error = await response.json();
    assert.equal(error.errors[0].path[0], field);
    assert.match(error.message, /：/);
  }
  const plan = await gpsPlan(u);
  await seed(u);
  assert.equal(
    (await call(gpsRoot, u, 'POST', { scope: 'mapView=library', version: plan.version })).status,
    409,
  );
  const current = await gpsPlan(u);
  assert.equal(
    (
      await call(
        gpsRoot,
        u,
        'POST',
        { scope: 'mapView=library', version: current.version },
        { Origin: 'https://foreign.invalid' },
      )
    ).status,
    403,
  );
  for (const data of [
    { scope: 'mapView=library' },
    { scope: 123, version: current.version },
    { scope: 'mapView=library', version: 'private-invalid-token' },
    { scope: 'mapView=library', version: current.version, password: 'private-secret' },
  ]) {
    const response = await call(gpsRoot, u, 'POST', data);
    assert.equal(response.status, 400);
    assert.doesNotMatch(await response.text(), /private-secret|private-invalid-token/);
  }
  const job = await gpsStart(u);
  for (const data of [
    { action: 'invalid' },
    { action: 'pause', ids: [randomUUID()] },
    { action: 'retry', ids: [] },
    { action: 'retry', ids: [randomUUID(), randomUUID()] },
  ]) {
    const response = await call(gpsRoot + '/' + job.id, u, 'PATCH', data);
    assert.equal(response.status, 400);
    assert.ok((await response.json()).errors[0].path.length);
  }
  assert.equal((await call(gpsRoot + '/' + job.id + '?failureAfter=10001', u)).status, 400);
  assert.equal((await call(gpsRoot + '/preview/step', u)).status, 404);
  await db.prepare('UPDATE users SET disabled=1 WHERE id=?').bind(u.id).run();
  assert.equal((await call(gpsRoot + '/' + job.id, u)).status, 401);
  assert.equal((await call(gpsRoot + '/' + job.id + '/step', u, 'POST', {})).status, 401);
});
async function locate(photo, latitude, longitude, overrides = {}) {
  await db
    .prepare('UPDATE assets SET photo_metadata=? WHERE id=?')
    .bind(JSON.stringify({ extracted: true, source: { latitude, longitude }, overrides }), photo.id)
    .run();
}

test('GPS 筛选按有效坐标区分零值、空值、未提取和手动修改，绑定游标及月份统计', async () => {
  const u = await user(),
    zero = await seed(u),
    manual = await seed(u),
    cleared = await seed(u),
    unread = await seed(u),
    partial = await seed(u),
    invalid = await seed(u),
    archived = await seed(u);
  await locate(zero, 0, 0);
  await locate(manual, null, null, { latitude: -90, longitude: 180 });
  await locate(cleared, 30, 120, { latitude: null, longitude: null });
  await locate(partial, 0, undefined);
  await locate(invalid, '0', 0);
  await db.prepare('UPDATE assets SET archived=1 WHERE id=?').bind(archived.id).run();
  await seed(await user());

  const list = async (query) => {
    const response = await call(root + '/assets?' + query, u);
    assert.equal(response.status, 200);
    return response.json();
  };
  const present = await list('hasCoordinates=true');
  assert.deepEqual(new Set(present.items.map((p) => p.id)), new Set([zero.id, manual.id]));
  assert.equal((await list('hasCoordinates=all')).items.length, 6);
  assert.equal((await list('view=archive&hasCoordinates=false')).items[0].id, archived.id);
  assert.equal((await list('view=map&hasCoordinates=false')).items.length, 0);

  const query = 'hasCoordinates=false&type=jpeg&order=oldest';
  const first = await list(query + '&limit=2');
  assert.equal(first.items.length, 2);
  assert.ok(first.nextCursor);
  const cursor = '&cursor=' + encodeURIComponent(first.nextCursor);
  const next = await list(query + cursor);
  assert.deepEqual(
    new Set([...first.items, ...next.items].map((p) => p.id)),
    new Set([cleared.id, unread.id, partial.id, invalid.id]),
  );
  assert.equal((await call(root + '/assets?type=jpeg&order=oldest' + cursor, u)).status, 400);
  const bucket = await (await call(root + '/timeline?' + query, u)).json();
  assert.deepEqual(
    bucket.months.map((m) => m.count),
    [4],
  );
  for (const value of ['yes', '', 'false&hasCoordinates=true']) {
    const rejected = await call(root + '/assets?hasCoordinates=' + value, u);
    assert.equal(rejected.status, 400);
    assert.equal((await rejected.json()).errors[0].path[0], 'hasCoordinates');
  }
});

test('详情提取坐标后，原照片退出无 GPS 列表和月份计数，旧定位锚点可恢复', async () => {
  const u = await user();
  const photo = await seed(u, photoJpeg());
  const path = root + '/assets/' + photo.id + '/metadata';
  async function read(route) {
    const response = await call(root + route, u);
    assert.equal(response.status, 200);
    return response.json();
  }
  const before = await read('/assets?hasCoordinates=false');
  assert.deepEqual(
    before.items.map((p) => p.id),
    [photo.id],
  );
  const original = await read('/timeline?hasCoordinates=false');
  assert.deepEqual(
    original.months.map((m) => m.count),
    [1],
  );
  const details = await (await call(path, u)).json();
  const response = await call(path + '/extract', u, 'POST', { version: details.version });
  assert.equal(response.status, 200);
  const anchor = new URLSearchParams({
    anchorId: photo.id,
    anchorTime: before.items[0].fileCreatedAt,
  });
  const after = await read('/assets?hasCoordinates=false&' + anchor);
  const months = await read('/timeline?hasCoordinates=false');
  assert.notEqual(after.version, before.version);
  assert.equal(after.version, months.version);
  assert.deepEqual(after.items, []);
  assert.deepEqual(months.months, []);
  const located = await read('/assets?hasCoordinates=true');
  assert.deepEqual(
    located.items.map((p) => p.id),
    [photo.id],
  );
});

test('GPS 批量读取按缺少坐标筛选，已有手动定位和已提取照片不入队', async () => {
  const u = await user(),
    manual = await seed(u),
    unread = await seed(u, photoJpeg());
  await locate(await seed(u), null, null);
  await db
    .prepare('UPDATE assets SET photo_metadata=? WHERE id=?')
    .bind(JSON.stringify({ overrides: { latitude: 0, longitude: 0 } }), manual.id)
    .run();
  const query = 'mapView=library&hasCoordinates=false';
  assert.equal((await gpsPlan(u)).count, 2);
  assert.equal((await gpsPlan(u, query)).count, 1);
  const job = await gpsStart(u, query);
  assert.equal(job.total, 1);
  assert.equal(job.scope, query);
  const done = await gpsStep(u, job.id);
  assert.equal(done.located, 1);
  const metadata = await (await call(root + '/assets/' + unread.id + '/metadata', u)).json();
  assert.equal(metadata.extracted, true);
  assert.equal((await gpsPlan(u, query)).count, 0);
  assert.equal((await gpsPlan(u, 'mapView=library&hasCoordinates=true')).count, 1);
});

test('地图按有效 GPS 读取，手动覆盖优先且显式清除不回退；零坐标、归档和 Live Photo 主体保留', async () => {
  const u = await user(),
    other = await user();
  const zero = await seed(u),
    edited = await seed(u),
    cleared = await seed(u),
    archived = await seed(u),
    trashed = await seed(u);
  await locate(zero, 0, 0);
  await locate(edited, 31, 121, { latitude: -33, longitude: 151 });
  await locate(cleared, 31, 121, { latitude: null, longitude: null });
  await locate(archived, 31, 121);
  await db.prepare('UPDATE assets SET archived=1 WHERE id=?').bind(archived.id).run();
  await locate(trashed, 31, 121);
  await db
    .prepare('UPDATE assets SET deleted_at=? WHERE id=?')
    .bind(new Date().toISOString(), trashed.id)
    .run();
  for (const [latitude, longitude] of [
    [null, null],
    [31, null],
    ['31', 121],
    [true, 121],
    [false, 0],
    [91, 121],
    [31, -181],
  ])
    await locate(await seed(u), latitude, longitude);
  await locate(await seed(other), 31, 121);
  const pair = pairId(),
    video = await seed(u, liveMov(pair), 'video/quicktime', {
      type: 'VIDEO',
      visibility: 'hidden',
      pair,
    });
  await locate(video, 31, 121);
  const still = await seed(u, liveJpeg(pair), 'image/jpeg', { pair, video: video.id });
  await locate(still, 31, 121);
  const mapped = await mapRead(u);
  assert.equal(mapped.total, 4);
  assert.equal(mapped.visible, 4);
  assert.equal(
    mapped.clusters.reduce((sum, group) => sum + group.count, 0),
    4,
  );
  assert.doesNotMatch(
    JSON.stringify(mapped),
    /object_key|checksum|filename|password|token|source|overrides/,
  );
  const page = await (await call(`${root}/assets?view=map`, u)).json();
  assert.deepEqual(
    new Set(page.items.map((p) => p.id)),
    new Set([zero.id, edited.id, archived.id, still.id]),
  );
  const override = await (await call(`${root}/assets?view=map&bounds=-34,150,-32,152`, u)).json();
  assert.deepEqual(
    override.items.map((p) => p.id),
    [edited.id],
  );
  assert.equal((await mapRead(other)).total, 1);
});

test('地图支持收藏、归档、相册和组合筛选，计数/月份/位置照片范围一致且不读取原件', async () => {
  const u = await user(),
    other = await user(),
    a = await seed(u, undefined, undefined, {
      filename: '海边_100%.jpg',
      date: '2023-12-31T16:00:00.000Z',
    }),
    b = await seed(u, undefined, 'image/png', {
      filename: '山间.png',
      date: '2024-01-01T05:00:00.000Z',
    });
  await locate(a, 31.2083333, 121.5);
  await locate(b, 31.2083333, 121.5);
  await db
    .prepare('UPDATE assets SET favorite=1,tags=?,rating=5 WHERE id=?')
    .bind('["旅行"]', a.id)
    .run();
  await db.prepare('UPDATE assets SET archived=1 WHERE id=?').bind(b.id).run();
  const album = await (
    await call('/api/albums', u, 'POST', { albumName: '位置相册', assetIds: [a.id, b.id] })
  ).json();
  for (const [mapView, count] of [
    ['library', 2],
    ['photos', 1],
    ['favorites', 1],
    ['archive', 1],
  ])
    assert.equal((await mapRead(u, 'mapView=' + mapView)).total, count);
  const suffix = new URLSearchParams({
    view: 'map',
    mapView: 'album',
    albumId: album.id,
    bounds: '30,120,32,122',
    tag: '旅行',
    rating: 'gte4',
    type: 'jpeg',
    q: '_100%',
    from: '2023-12-31T16:00:00.000Z',
    to: '2024-01-01T16:00:00.000Z',
    order: 'oldest',
  }).toString();
  const map = await mapRead(u, suffix);
  assert.equal(map.visible, 1);
  const page = await (await call(`${root}/assets?${suffix}`, u)).json();
  assert.deepEqual(
    page.items.map((p) => p.id),
    [a.id],
  );
  const timeline = await (
    await call(`${root}/timeline?${suffix}&timeZone=Asia%2FShanghai`, u)
  ).json();
  assert.equal(timeline.months[0].count, 1);
  assert.equal(timeline.months[0].key, '2024-01');
  assert.equal(timeline.version, map.version);
  assert.equal((await mapRead(u, 'mapView=photos&q=山间')).total, 1);
  assert.equal((await call(`${root}/map?mapView=album&albumId=${album.id}`, other)).status, 404);
  await bucket.delete(a.key);
  await bucket.delete(b.key);
  assert.equal((await mapRead(u)).total, 2);
});

test('地图经纬度边界、日期变更线、极点和高精度退化范围在聚合与 SQL 列表中一致', async () => {
  const u = await user(),
    photos = [];
  for (const [latitude, longitude] of [
    [0, 179.9],
    [0, -179.8],
    [0, 180],
    [0, -180],
    [90, 0],
    [-90, 0],
    [31.123456789, 121.123456789],
    [0, 0.0000000001],
  ]) {
    const photo = await seed(u);
    await locate(photo, latitude, longitude);
    photos.push(photo);
  }
  for (const [bounds, count] of [
    ['-1,170,1,-170', 4],
    ['0,180,0,180', 2],
    ['0,-180,0,-180', 2],
    ['90,0,90,0', 1],
    ['-90,0,-90,0', 1],
    ['31.123456789,121.123456789,31.123456789,121.123456789', 1],
    ['0,1e-10,0,1e-10', 1],
  ]) {
    const overview = await mapRead(u, 'bounds=' + bounds + '&zoom=19');
    const page = await (await call(`${root}/assets?view=map&bounds=${bounds}`, u)).json();
    assert.equal(overview.visible, count, bounds);
    assert.equal(page.items.length, count, bounds);
  }
  const all = await mapRead(u, 'zoom=19');
  for (const cluster of all.clusters) {
    const bounds = [
      cluster.bounds.south,
      cluster.bounds.west,
      cluster.bounds.north,
      cluster.bounds.east,
    ].join(',');
    const detail = await (await call(`${root}/assets?view=map&bounds=${bounds}`, u)).json();
    assert.equal(detail.items.length, cluster.count);
  }
});

test('1001 张地图照片完整聚合、60 张双向分页和位置定位，游标隔离位置/范围/账号/筛选及版本', async () => {
  const u = await user(),
    other = await user(),
    ids = [];
  const record = JSON.stringify({ source: { latitude: 31.2083333, longitude: 121.5 } });
  for (let at = 0; at < 1001; at += 50)
    await db.batch(
      Array.from({ length: Math.min(50, 1001 - at) }, (_, offset) => {
        const id = randomUUID(),
          date = '2024-01-01T00:00:00.000Z';
        ids.push(id);
        return db
          .prepare(
            `INSERT INTO assets(id,owner_id,checksum,object_key,filename,mime,bytes,width,height,created_at,file_created_at,file_modified_at,favorite,photo_metadata)
      VALUES(?,?,?,?,?,'image/jpeg',4,1,1,?,?,?,0,?)`,
          )
          .bind(id, u.id, id, id, `map-${at + offset}.jpg`, date, date, date, record);
      }),
    );
  const overview = await mapRead(u, 'bounds=30,120,32,122&zoom=19');
  assert.equal(overview.total, 1001);
  assert.equal(overview.visible, 1001);
  assert.equal(overview.clusters[0].count, 1001);
  const scope = 'view=map&mapView=library&bounds=30,120,32,122';
  const first = await (await call(`${root}/assets?${scope}`, u)).json();
  assert.equal(first.items.length, 60);
  const id = [...ids].sort().reverse()[500],
    target = '&anchorTime=2024-01-01T00%3A00%3A00.000Z&anchorId=' + id;
  const middle = await (await call(`${root}/assets?${scope}${target}`, u)).json();
  assert.equal(middle.items[0].id, id);
  const all = [...middle.items];
  for (const side of ['previous', 'next']) {
    let cursor = middle[side + 'Cursor'];
    while (cursor) {
      const response = await call(
        `${root}/assets?${scope}&limit=100&cursor=${encodeURIComponent(cursor)}`,
        u,
      );
      assert.equal(response.status, 200);
      const page = await response.json();
      if (side === 'previous') all.unshift(...page.items);
      else all.push(...page.items);
      cursor = page[side + 'Cursor'];
    }
  }
  assert.deepEqual(
    all.map((p) => p.id),
    [...ids].sort().reverse(),
  );
  const cursor = '&cursor=' + encodeURIComponent(first.nextCursor);
  for (const [query, actor] of [
    ['view=map&bounds=29,120,32,122', u],
    [scope + '&order=oldest', u],
    [scope.replace('library', 'favorites'), u],
    [scope, other],
    ['view=library', u],
  ])
    assert.equal((await call(`${root}/assets?${query}${cursor}`, actor)).status, 400);
  await db
    .prepare('UPDATE assets SET photo_metadata=? WHERE id=?')
    .bind(JSON.stringify({ source: { latitude: 1, longitude: 1 } }), id)
    .run();
  assert.equal((await call(`${root}/assets?${scope}${cursor}`, u)).status, 409);
  const recovered = await (await call(`${root}/assets?${scope}${target}`, u)).json();
  assert.ok(!recovered.items.some((p) => p.id === id));
  assert.equal((await mapRead(u, 'bounds=30,120,32,122')).visible, 1000);
});

test('照片位置修正、清除、归档与删除恢复更新地图，保留原件及照片关联', async () => {
  const u = await user(),
    photo = await seed(u, photoJpeg());
  const read = await (await call(`${root}/assets/${photo.id}/metadata`, u)).json();
  assert.equal(
    (
      await call(`${root}/assets/${photo.id}/metadata/extract`, u, 'POST', {
        version: read.version,
      })
    ).status,
    200,
  );
  assert.equal((await mapRead(u)).total, 1);
  const album = await (
    await call('/api/albums', u, 'POST', { albumName: 'GPS保持', assetIds: [photo.id] })
  ).json();
  await call('/api/assets', u, 'PUT', { ids: [photo.id], isFavorite: true });
  let detail = await (await call(`${root}/assets/${photo.id}/metadata`, u)).json();
  assert.equal(
    (
      await call(`${root}/photo-metadata`, u, 'PATCH', {
        ids: [photo.id],
        version: detail.version,
        latitude: -33.8,
        longitude: 151.2,
      })
    ).status,
    200,
  );
  assert.equal((await mapRead(u, 'bounds=30,120,32,122')).visible, 0);
  assert.equal((await mapRead(u, 'bounds=-34,151,-33,152')).visible, 1);
  detail = await (await call(`${root}/assets/${photo.id}/metadata`, u)).json();
  await call(`${root}/photo-metadata`, u, 'PATCH', {
    ids: [photo.id],
    version: detail.version,
    latitude: null,
    longitude: null,
  });
  assert.equal((await mapRead(u)).total, 0);
  detail = await (await call(`${root}/assets/${photo.id}/metadata`, u)).json();
  await call(`${root}/photo-metadata`, u, 'PATCH', {
    ids: [photo.id],
    version: detail.version,
    latitude: 0,
    longitude: 0,
  });
  await call('/api/assets', u, 'PUT', { ids: [photo.id], visibility: 'archive' });
  assert.equal((await mapRead(u)).total, 1);
  assert.equal((await mapRead(u, 'mapView=photos')).total, 0);
  await call('/api/assets', u, 'DELETE', { ids: [photo.id] });
  assert.equal((await mapRead(u)).total, 0);
  await call('/api/trash/restore/assets', u, 'POST', { ids: [photo.id] });
  assert.equal((await mapRead(u)).total, 1);
  assert.equal((await (await call('/api/assets/' + photo.id, u)).json()).isFavorite, true);
  assert.equal((await (await call('/api/albums/' + album.id, u)).json()).assetCount, 1);
  assert.deepEqual(
    Buffer.from(await (await call(`${root}/assets/${photo.id}/download`, u)).arrayBuffer()),
    photo.content,
  );
});

test('地图只读、匿名保护与字段错误明确，地图底图 CSP 不扩大分享页面权限', async () => {
  const u = await user();
  assert.equal((await call(root + '/map', null)).status, 401);
  const method = await call(root + '/map', u, 'POST', {});
  assert.equal(method.status, 405);
  assert.equal(method.headers.get('allow'), 'GET');
  for (const [query, field] of [
    ['bounds=1,0,-1,0', 'bounds'],
    ['bounds=0,0,0,181', 'bounds'],
    ['bounds=0,0,0,0&bounds=1,1,1,1', 'bounds'],
    ['view=map&view=map', 'view'],
    ['view=photos', 'view'],
    ['zoom=20', 'zoom'],
    ['zoom=-1', 'zoom'],
    ['zoom=1.5', 'zoom'],
    ['mapView=trash', 'mapView'],
    ['userId=' + u.id, 'userId'],
    ['mapView=album', 'view/albumId'],
  ]) {
    const response = await call(`${root}/map?${query}`, u);
    assert.equal(response.status, 400, query);
    const error = await response.json();
    assert.equal(error.errors[0].path[0], field);
    assert.match(error.message, /：/);
  }
  const mapPage = await call('/map');
  assert.match(
    mapPage.headers.get('content-security-policy'),
    /img-src[^;]+https:\/\/tile.openstreetmap.org/,
  );
  assert.doesNotMatch(
    (await call('/share')).headers.get('content-security-policy'),
    /openstreetmap/,
  );
  assert.match(mapPage.headers.get('content-security-policy'), /connect-src 'self';/);
  await db.prepare('UPDATE users SET disabled=1 WHERE id=?').bind(u.id).run();
  assert.equal((await call(root + '/map', u)).status, 401);
});
const memoryOverview = async (u, date = '2026-01-01', timeZone = 'Asia/Shanghai') => {
  const response = await call(
    `${root}/memories?${new URLSearchParams({ memoryDate: date, timeZone })}`,
    u,
  );
  assert.equal(response.status, 200);
  return response.json();
};
const memoryScope = (year = 2024, date = '2026-01-01', timeZone = 'Asia/Shanghai') =>
  new URLSearchParams({
    view: 'memories',
    memoryDate: date,
    memoryYear: String(year),
    timeZone,
  }).toString();

test('往年今日按当地拍摄日汇总，排除当年、未来、归档、回收站、隐藏 MOV 和其他账号', async () => {
  const u = await user(),
    other = await user();
  const first = await seed(u, undefined, undefined, { date: '2023-12-31T16:00:00.000Z' });
  const last = await seed(u, undefined, undefined, { date: '2024-01-01T15:59:59.999Z' });
  const older = await seed(u, undefined, undefined, { date: '2022-12-31T16:00:00.000Z' });
  const archived = await seed(u, undefined, undefined, { date: '2024-01-01T12:00:00.000Z' });
  const trash = await seed(u, undefined, undefined, { date: '2024-01-01T13:00:00.000Z' });
  await db.prepare('UPDATE assets SET archived=1 WHERE id=?').bind(archived.id).run();
  await db
    .prepare('UPDATE assets SET deleted_at=? WHERE id=?')
    .bind(new Date().toISOString(), trash.id)
    .run();
  for (const date of [
    '2023-12-31T15:59:59.999Z',
    '2024-01-01T16:00:00.000Z',
    '2026-01-01T02:00:00.000Z',
    '2027-01-01T02:00:00.000Z',
  ])
    await seed(u, undefined, undefined, { date });
  await seed(other, undefined, undefined, { date: '2024-01-01T02:00:00.000Z' });
  const pair = pairId(),
    motion = await seed(u, liveMov(pair), 'video/quicktime', {
      date: '2023-01-01T00:00:00.000Z',
      type: 'VIDEO',
      visibility: 'hidden',
      pair,
    });
  const still = await seed(u, liveJpeg(pair), 'image/jpeg', {
    date: '2023-01-01T00:00:00.000Z',
    pair,
    video: motion.id,
  });
  const overview = await memoryOverview(u);
  assert.equal(overview.total, 4);
  assert.deepEqual(
    overview.years.map((year) => [year.year, year.count, year.yearsAgo]),
    [
      [2024, 2, 2],
      [2023, 2, 3],
    ],
  );
  assert.equal(overview.years[0].coverId, last.id);
  assert.doesNotMatch(JSON.stringify(overview), /object_key|checksum|filename|password|token/);
  const read = await call(`${root}/assets?${memoryScope()}`, u);
  assert.equal(read.status, 200);
  assert.equal(read.headers.get('cache-control'), 'no-store');
  assert.deepEqual(
    (await read.json()).items.map((p) => p.id),
    [last.id, first.id],
  );
  const olderPage = await (await call(`${root}/assets?${memoryScope(2023)}`, u)).json();
  assert.deepEqual(new Set(olderPage.items.map((p) => p.id)), new Set([older.id, still.id]));
  const utc = await memoryOverview(u, '2026-01-01', 'UTC');
  assert.notEqual(utc.years[0].coverId, overview.years[0].coverId);
  assert.equal((await memoryOverview(other)).total, 1);
});

test('回忆概览与年份列表在闰日、夏令时和午夜跳时边界保持一致', async () => {
  const u = await user();
  for (const date of [
    '2024-02-28T15:59:59.999Z',
    '2024-02-28T16:00:00.000Z',
    '2024-02-29T15:59:59.999Z',
    '2024-02-29T16:00:00.000Z',
    '2020-02-28T16:00:00.000Z',
    '2020-02-29T15:59:59.999Z',
    '2023-03-01T00:00:00.000Z',
    '2024-11-03T06:59:59.999Z',
    '2024-11-03T07:00:00.000Z',
    '2024-11-03T08:30:00.000Z',
    '2024-11-03T09:30:00.000Z',
    '2024-11-04T07:59:59.999Z',
    '2024-11-04T08:00:00.000Z',
    '2018-11-04T02:59:59.999Z',
    '2018-11-04T03:00:00.000Z',
    '2018-11-05T01:59:59.999Z',
    '2018-11-05T02:00:00.000Z',
  ])
    await seed(u, undefined, undefined, { date });
  for (const [reference, zone, year, count] of [
    ['2024-02-29', 'Asia/Shanghai', 2020, 2],
    ['2026-11-03', 'America/Los_Angeles', 2024, 4],
    ['2026-11-04', 'America/Sao_Paulo', 2018, 2],
  ]) {
    // Future reference dates are disallowed; all chosen reference days precede the test date.
    const overview = await memoryOverview(u, reference, zone);
    const page = await (
      await call(`${root}/assets?${memoryScope(year, reference, zone)}`, u)
    ).json();
    assert.equal(page.items.length, count);
    assert.equal(overview.years.find((item) => item.year === year)?.count ?? 0, count);
  }
  const leap = await memoryOverview(u, '2024-02-29');
  assert.equal(leap.total, 2);
  const targetLeap = await memoryOverview(u, '2026-02-28');
  assert.equal(targetLeap.years.find((item) => item.year === 2024).count, 1);
  const noLeap = await call(`${root}/assets?${memoryScope(2023, '2024-02-29')}`, u);
  assert.equal(noLeap.status, 400);
  assert.equal((await noLeap.json()).errors[0].path[0], 'memoryYear');
});

test('1001 张同日回忆支持双向分页、同一时刻定位、组合筛选和账号/日期/年份/时区/版本游标隔离', async () => {
  const u = await user(),
    other = await user(),
    ids = [];
  for (let at = 0; at < 1001; at += 50)
    await db.batch(
      Array.from({ length: Math.min(50, 1001 - at) }, (_, offset) => {
        const i = at + offset,
          id = randomUUID(),
          date = '2024-01-01T02:00:00.000Z';
        ids.push(id);
        return db
          .prepare(
            `INSERT INTO assets(id,owner_id,checksum,object_key,filename,mime,bytes,width,height,created_at,file_created_at,file_modified_at,favorite,tags,rating)
      VALUES(?,?,?,?,?,?,4,1,1,?,?,?,0,?,?)`,
          )
          .bind(
            id,
            u.id,
            id,
            id,
            `memory-${i}.jpg`,
            i % 2 ? 'image/png' : 'image/jpeg',
            date,
            date,
            date,
            JSON.stringify(i % 2 ? ['旅行'] : []),
            i % 2 ? 4 : null,
          );
      }),
    );
  assert.equal((await memoryOverview(u)).total, 1001);
  const scope = memoryScope(),
    first = await (await call(`${root}/assets?${scope}`, u)).json();
  assert.equal(first.items.length, 60);
  const middleId = [...ids].sort().reverse()[450];
  const position = '&anchorTime=2024-01-01T02%3A00%3A00.000Z&anchorId=' + middleId;
  const middle = await (await call(`${root}/assets?${scope}${position}`, u)).json();
  assert.equal(middle.items[0].id, middleId);
  const all = [...middle.items];
  for (const side of ['previous', 'next']) {
    let cursor = middle[side + 'Cursor'];
    while (cursor) {
      const response = await call(
        `${root}/assets?${scope}&limit=100&cursor=${encodeURIComponent(cursor)}`,
        u,
      );
      assert.equal(response.status, 200);
      const page = await response.json();
      if (side === 'previous') all.unshift(...page.items);
      else all.push(...page.items);
      cursor = page[side + 'Cursor'];
    }
  }
  assert.deepEqual(
    all.map((p) => p.id),
    [...ids].sort().reverse(),
  );
  const cursor = '&cursor=' + encodeURIComponent(first.nextCursor);
  for (const [query, actor] of [
    [memoryScope(2023), u],
    [memoryScope(2024, '2026-01-02'), u],
    [memoryScope(2024, '2026-01-01', 'UTC'), u],
    [scope + '&order=oldest', u],
    [scope, other],
    ['view=photos', u],
  ])
    assert.equal((await call(`${root}/assets?${query}${cursor}`, actor)).status, 400);
  const filter = scope + '&tag=旅行&rating=gte4&type=png&q=memory-';
  const months = await (await call(`${root}/timeline?${filter}`, u)).json();
  assert.equal(months.months[0].count, 500);
  const asc = await (await call(`${root}/assets?${filter}&order=oldest`, u)).json();
  assert.ok(asc.items.every((photo) => photo.tags.includes('旅行') && photo.rating === 4));
  assert.deepEqual(
    asc.items.map((photo) => photo.id),
    [...asc.items.map((photo) => photo.id)].sort(),
  );
  const changed = await call(`${root}/archive`, u, 'PATCH', {
    ids: [middleId],
    archived: true,
    version: first.version,
  });
  assert.equal(changed.status, 200);
  assert.equal((await call(`${root}/assets?${scope}${cursor}`, u)).status, 409);
  const recovered = await (await call(`${root}/assets?${scope}${position}`, u)).json();
  assert.ok(!recovered.items.some((photo) => photo.id === middleId));
  assert.equal((await memoryOverview(u)).total, 1000);
});

test('回忆随拍摄时间、归档及删除恢复更新，原件与收藏、相册关系保持', async () => {
  const u = await user(),
    photo = await seed(u, undefined, undefined, { date: '2024-01-01T02:00:00.000Z' });
  const album = await (
    await call('/api/albums', u, 'POST', { albumName: '回忆相册', assetIds: [photo.id] })
  ).json();
  await call('/api/assets', u, 'PUT', { ids: [photo.id], isFavorite: true });
  let overview = await memoryOverview(u);
  assert.equal(overview.total, 1);
  const unchanged = await (
    await call(
      `${root}/memories?memoryDate=2026-01-01&timeZone=Asia%2FShanghai&version=${encodeURIComponent(overview.version)}`,
      u,
    )
  ).json();
  assert.equal(unchanged.unchanged, true);
  await call(`${root}/archive`, u, 'PATCH', {
    ids: [photo.id],
    archived: true,
    version: overview.version,
  });
  assert.equal((await memoryOverview(u)).total, 0);
  overview = await memoryOverview(u);
  await call(`${root}/archive`, u, 'PATCH', {
    ids: [photo.id],
    archived: false,
    version: overview.version,
  });
  assert.equal((await memoryOverview(u)).total, 1);
  const metadata = await (await call(`${root}/assets/${photo.id}/metadata`, u)).json();
  const corrected = await call(`${root}/photo-metadata`, u, 'PATCH', {
    ids: [photo.id],
    version: metadata.version,
    dateTime: '2024-01-02T10:00',
    timeZone: 'Asia/Shanghai',
  });
  assert.equal(corrected.status, 200);
  assert.equal((await memoryOverview(u)).total, 0);
  assert.equal((await memoryOverview(u, '2026-01-02')).total, 1);
  assert.equal((await call('/api/assets', u, 'DELETE', { ids: [photo.id] })).status, 204);
  assert.equal((await memoryOverview(u, '2026-01-02')).total, 0);
  assert.equal(
    (await call('/api/trash/restore/assets', u, 'POST', { ids: [photo.id] })).status,
    200,
  );
  assert.equal((await memoryOverview(u, '2026-01-02')).total, 1);
  const detail = await (await call('/api/assets/' + photo.id, u)).json();
  assert.equal(detail.isFavorite, true);
  assert.equal((await (await call('/api/albums/' + album.id, u)).json()).assetCount, 1);
  assert.deepEqual(
    Buffer.from(await (await call(`${root}/assets/${photo.id}/download`, u)).arrayBuffer()),
    photo.content,
  );
});

test('回忆接口只读私有，字段校验具体且会话禁用后立即失效', async () => {
  const u = await user();
  assert.equal((await call(root + '/memories', null)).status, 401);
  const method = await call(root + '/memories', u, 'POST', {});
  assert.equal(method.status, 405);
  assert.equal(method.headers.get('allow'), 'GET');
  for (const [path, field] of [
    ['/memories?memoryDate=2026-02-30', 'memoryDate'],
    ['/memories?memoryDate=9999-01-01', 'memoryDate'],
    ['/memories?timeZone=invalid', 'timeZone'],
    ['/memories?memoryDate=2026-01-01&memoryDate=2025-01-01', 'memoryDate'],
    ['/memories?userId=' + u.id, 'userId'],
    ['/assets?view=memories&memoryDate=2026-01-01', 'memoryYear'],
    ['/assets?' + memoryScope(2026), 'memoryYear'],
    ['/assets?view=photos&memoryDate=2026-01-01', 'memoryDate'],
  ]) {
    const response = await call(root + path, u);
    assert.equal(response.status, 400, path);
    const body = await response.json();
    assert.equal(body.errors[0].path[0], field);
    assert.match(body.errors[0].message, /：/);
  }
  await db.prepare('UPDATE users SET disabled=1 WHERE id=?').bind(u.id).run();
  assert.equal((await call(root + '/memories', u)).status, 401);
  assert.equal((await call(root + '/assets?' + memoryScope(), u)).status, 401);
});
const originalOf = (id, component = 'photo') =>
  `${shared}/assets/${id}/download?component=${component}`;
const shareAuth = (link) => ({ Authorization: 'Share ' + link.path.split('#')[1] });

test('所选照片分享只开放指定预览，令牌只在创建时返回，撤销后访客无法继续读取', async () => {
  const owner = await user(),
    foreign = await user(true);
  const first = await seed(owner),
    unshared = await seed(owner),
    other = await seed(foreign);
  const input = { ids: [first.id], days: 7 };
  assert.equal((await call(shares, null, 'POST', input)).status, 401);
  assert.equal(
    (await call(shares, owner, 'POST', input, { Origin: 'https://foreign.invalid' })).status,
    403,
  );
  const foreignSelection = await call(shares, owner, 'POST', {
    ids: [first.id, other.id],
    days: 7,
  });
  assert.equal(foreignSelection.status, 404);
  assert.deepEqual((await foreignSelection.json()).errors[0].path, ['ids']);
  for (const [data, field] of [
    [{ ids: [], days: 7 }, 'ids'],
    [{ ids: [first.id, first.id], days: 7 }, 'ids'],
    [{ ids: [first.id], days: 0 }, 'days'],
    [{ ids: [first.id], albumId: randomUUID(), days: 7 }, 'ids/albumId'],
  ]) {
    const r = await call(shares, owner, 'POST', data);
    assert.equal(r.status, 400);
    assert.deepEqual((await r.json()).errors[0].path, [field]);
  }
  const created = await call(shares, owner, 'POST', input);
  assert.equal(created.status, 201);
  const link = await created.json();
  assert.match(link.path, /^\/share#[a-f0-9]{64}$/);
  const key = link.path.split('#')[1];
  const stored = await db
    .prepare('SELECT token_hash FROM web_shares WHERE id=?')
    .bind(link.id)
    .first();
  assert.equal(stored.token_hash, createHash('sha256').update(key).digest('hex'));
  const ownerList = await (await call(shares, owner)).json();
  assert.deepEqual(
    ownerList.items.map((item) => item.id),
    [link.id],
  );
  assert.ok(!JSON.stringify(ownerList).includes(key));
  assert.equal((await (await call(shares, foreign)).json()).items.length, 0);
  assert.equal((await call(`${shares}/${link.id}`, foreign, 'DELETE')).status, 404);
  assert.equal((await call(shared, owner)).status, 404);

  const headers = shareAuth(link);
  const page = await call(shared, null, 'GET', undefined, headers);
  assert.equal(page.status, 200);
  assert.equal(page.headers.get('cache-control'), 'no-store');
  assert.equal(page.headers.get('referrer-policy'), 'no-referrer');
  const data = await page.json();
  assert.deepEqual(data.items, [{ id: first.id }]);
  assert.deepEqual(Object.keys(data).sort(), [
    'allowDownload',
    'expiresAt',
    'items',
    'nextCursor',
    'title',
  ]);
  assert.equal(data.allowDownload, false);
  assert.equal((await call(originalOf(first.id), null, 'GET', undefined, headers)).status, 403);
  const jpeg = await call(previewOf(first.id), null, 'GET', undefined, {
    ...headers,
    'x-test-sync-preview': '1',
  });
  assert.equal(jpeg.status, 200);
  assert.equal(jpeg.headers.get('content-type'), 'image/jpeg');
  assert.deepEqual([...new Uint8Array(await jpeg.arrayBuffer())], [255, 216, 255, 217]);
  for (const photo of [unshared, other])
    assert.equal((await call(previewOf(photo.id), null, 'GET', undefined, headers)).status, 404);
  assert.equal(
    (await call(`${root}/assets/${first.id}/download`, null, 'GET', undefined, headers)).status,
    401,
  );
  assert.equal(
    (
      await call(`${shares}/${link.id}`, owner, 'DELETE', undefined, {
        Origin: 'https://foreign.invalid',
      })
    ).status,
    403,
  );
  assert.equal((await call(`${shares}/${link.id}`, owner, 'DELETE')).status, 204);
  assert.equal((await call(shared, null, 'GET', undefined, headers)).status, 404);
  assert.equal((await call(previewOf(first.id), null, 'GET', undefined, headers)).status, 404);
});

test('分享访问密码限制尝试，解锁只授权当前链接，更换密码后已有授权失效', async () => {
  const owner = await user(),
    other = await user(true);
  const photo = await seed(owner);
  const password = '分享测试-2026';
  const create = async (config) =>
    call(shares, owner, 'POST', { ids: [photo.id], days: 7, ...config });
  for (const [config, field] of [
    [{ password: 'short' }, 'password'],
    [{ password: '密'.repeat(25) }, 'password'],
    [{ allowDownload: 'true' }, 'allowDownload'],
  ]) {
    const result = await create(config);
    assert.equal(result.status, 400);
    const error = await result.json();
    assert.deepEqual(error.errors[0].path, [field]);
    assert.ok(!JSON.stringify(error).includes(String(config.password)));
  }
  const result = await create({ password, allowDownload: true });
  assert.equal(result.status, 201);
  const link = await result.json();
  assert.equal(link.passwordRequired, true);
  assert.equal(link.allowDownload, true);
  assert.ok(!JSON.stringify(link).includes(password));
  const stored = await db
    .prepare('SELECT password_hash FROM web_shares WHERE id=?')
    .bind(link.id)
    .first();
  assert.ok(await bcrypt.compare(password, stored.password_hash));
  const header = shareAuth(link);
  const path = shares + '/' + link.id;
  const update = (options, actor = owner, extra) => call(path, actor, 'PATCH', options, extra);
  const unlock = (value, extra) =>
    call(shared + '/unlock', null, 'POST', { password: value }, { ...header, ...extra });
  const view = (route, headers = header) => call(route, null, 'GET', undefined, headers);
  for (const route of [shared, previewOf(photo.id), originalOf(photo.id)]) {
    const response = await view(route);
    assert.equal(response.status, 401);
    assert.deepEqual((await response.json()).errors[0].path, ['password']);
  }
  assert.equal((await unlock(password, { Origin: 'https://foreign.invalid' })).status, 403);
  const wrong = await unlock('wrong-password');
  assert.equal(wrong.status, 403);
  assert.doesNotMatch(await wrong.text(), /wrong-password/);
  const unlocked = await unlock(password);
  assert.equal(unlocked.status, 200);
  const { accessToken } = await unlocked.json();
  assert.match(accessToken, /^[a-f0-9]{64}$/);
  const guest = { Authorization: header.Authorization + '.' + accessToken };
  const saved = await view(originalOf(photo.id), guest);
  assert.equal(saved.status, 200);
  assert.match(saved.headers.get('content-disposition'), /^attachment/);
  assert.deepEqual(Buffer.from(await saved.arrayBuffer()), Buffer.from(photo.content));
  const another = await (await create({ password })).json();
  assert.equal(
    (await view(shared, { Authorization: shareAuth(another).Authorization + '.' + accessToken }))
      .status,
    401,
  );

  for (let attempt = 0; attempt < 3; attempt++)
    assert.equal((await unlock('wrong-password')).status, 403);
  assert.equal((await unlock(password)).status, 429);
  assert.equal((await update({ allowDownload: false }, other)).status, 404);
  assert.equal(
    (await update({ allowDownload: false }, owner, { Origin: 'https://foreign.invalid' })).status,
    403,
  );
  assert.equal((await update({ allowDownload: false })).status, 200);
  assert.equal((await view(shared, guest)).status, 200);
  assert.equal((await view(originalOf(photo.id), guest)).status, 403);
  const nextPassword = 'another-passphrase';
  const replaced = await update({ password: nextPassword });
  assert.equal(replaced.status, 200);
  assert.doesNotMatch(await replaced.text(), /another-passphrase|password_hash/);
  assert.equal((await view(shared, guest)).status, 401);
  assert.equal((await unlock(password)).status, 403);
  assert.equal((await unlock(nextPassword)).status, 200);
  assert.equal((await update({ password: null })).status, 200);
  assert.equal((await view(shared)).status, 200);
  assert.equal((await view(originalOf(photo.id))).status, 403);
});

test('允许下载时相册访客可保存照片和配套 MOV，移出相册或撤销会阻断下载', async () => {
  const owner = await user(),
    foreign = await user();
  const pair = pairId();
  const motion = await seed(owner, liveMov(pair), 'video/quicktime', {
    pair,
    type: 'VIDEO',
    visibility: 'hidden',
    filename: '动态原件.MOV',
  });
  const photo = await seed(owner, liveJpeg(pair), 'image/jpeg', { pair, video: motion.id });
  const outside = await seed(foreign);
  const album = await (
    await call('/api/albums', owner, 'POST', {
      albumName: '下载验收',
      assetIds: [photo.id],
    })
  ).json();
  const response = await call(shares, owner, 'POST', {
    albumId: album.id,
    days: 1,
    allowDownload: true,
  });
  assert.equal(response.status, 201);
  const link = await response.json();
  const header = shareAuth(link);
  const page = await (await call(shared, null, 'GET', undefined, header)).json();
  assert.equal(page.allowDownload, true);
  assert.deepEqual(page.items, [{ id: photo.id, hasMotion: true }]);
  const original = (id, component) =>
    call(originalOf(id, component), null, 'GET', undefined, header);
  const file = await original(photo.id, 'motion');
  assert.equal(file.status, 200);
  assert.equal(file.headers.get('content-type'), 'video/quicktime');
  assert.match(file.headers.get('content-disposition'), /filename="photo.mov"/);
  assert.deepEqual(Buffer.from(await file.arrayBuffer()), Buffer.from(motion.content));
  assert.equal((await original(motion.id)).status, 404);
  assert.equal((await original(outside.id)).status, 404);
  await call(`/api/albums/${album.id}/assets`, owner, 'DELETE', { ids: [photo.id] });
  assert.equal((await original(photo.id, 'motion')).status, 404);
  await call(`/api/albums/${album.id}/assets`, owner, 'PUT', { ids: [photo.id] });
  assert.equal((await call(shares + '/' + link.id, owner, 'DELETE')).status, 204);
  assert.equal((await original(photo.id)).status, 404);
});

test('整本相册分享按完整相册分页，实时应用成员和回收变化，过期、删除与停用撤销访问', async () => {
  const owner = await user(),
    other = await user(true);
  const first = await seed(owner),
    second = await seed(owner),
    added = await seed(owner);
  const album = await (
    await call('/api/albums', owner, 'POST', {
      albumName: '分享相册',
      assetIds: [first.id, second.id],
    })
  ).json();
  const scope = { albumId: album.id, days: 1 };
  assert.equal((await call(shares, other, 'POST', scope)).status, 404);
  const create = async () => {
    const r = await call(shares, owner, 'POST', scope);
    assert.equal(r.status, 201);
    return r.json();
  };
  const link = await create(),
    headers = shareAuth(link);
  const get = async (suffix = '') => {
    const r = await call(shared + suffix, null, 'GET', undefined, headers);
    assert.equal(r.status, 200);
    return r.json();
  };
  const p = await get('?limit=1');
  assert.equal(p.title, '分享相册');
  assert.equal(p.items.length, 1);
  const next = await get('?limit=1&cursor=' + p.nextCursor);
  assert.deepEqual(
    [...p.items, ...next.items].map((item) => item.id).sort(),
    [first.id, second.id].sort(),
  );
  assert.equal(next.nextCursor, null);

  await call(`/api/albums/${album.id}/assets`, owner, 'DELETE', { ids: [first.id] });
  await call(`/api/albums/${album.id}/assets`, owner, 'PUT', { ids: [added.id] });
  await call('/api/assets', owner, 'DELETE', { ids: [second.id], force: false });
  assert.deepEqual((await get()).items, [{ id: added.id }]);
  for (const photo of [first, second])
    assert.equal((await call(previewOf(photo.id), null, 'GET', undefined, headers)).status, 404);

  await db.prepare('UPDATE web_shares SET expires_ms=0 WHERE id=?').bind(link.id).run();
  assert.equal((await call(shared, null, 'GET', undefined, headers)).status, 404);
  const deletedAlbum = await create();
  const selected = await (await call(shares, owner, 'POST', { ids: [added.id], days: 7 })).json();
  assert.equal((await call(`/api/albums/${album.id}`, owner, 'DELETE')).status, 204);
  assert.equal((await call(shared, null, 'GET', undefined, shareAuth(deletedAlbum))).status, 404);
  assert.equal(
    (await call(`${adminRoot}/${owner.id}`, other, 'PATCH', { disabled: true })).status,
    204,
  );
  assert.equal(
    (await call(`${adminRoot}/${owner.id}`, other, 'PATCH', { disabled: false })).status,
    204,
  );
  assert.equal((await call(shared, null, 'GET', undefined, shareAuth(selected))).status, 404);
});

const prepareZip = (u, input) => call(root + '/downloads', u, 'POST', input);
function inspectZip(bytes) {
  return JSON.parse(
    execFileSync(
      process.platform === 'win32' ? 'python' : 'python3',
      [
        '-X',
        'utf8',
        '-c',
        'import sys,io,zipfile,json,hashlib; z=zipfile.ZipFile(io.BytesIO(sys.stdin.buffer.read())); assert z.testzip() is None; print(json.dumps([{ "name":i.filename,"bytes":i.file_size,"sha1":hashlib.sha1(z.read(i)).hexdigest()} for i in z.infolist()]))',
      ],
      { input: Buffer.from(bytes), maxBuffer: 2 * 1024 ** 2, encoding: 'utf8' },
    ),
  );
}
test('所选照片 ZIP 包含原件及 Live Photo MOV，中文重名不覆盖且独立解压/CRC/SHA-1 验证通过', async () => {
  const u = await user(),
    pair = pairId(),
    motion = await seed(u, liveMov(pair), 'video/quicktime', {
      pair,
      type: 'VIDEO',
      visibility: 'hidden',
    }),
    live = await seed(u, liveHeic(pair), 'image/heic', {
      pair,
      video: motion.id,
      filename: '旅行.heic',
    }),
    one = await seed(u, undefined, undefined, { filename: '同名.jpg' }),
    two = await seed(u, undefined, undefined, { filename: '同名.jpg' });
  const prepared = await prepareZip(u, { ids: [one.id, two.id, live.id] });
  assert.equal(prepared.status, 200, await prepared.clone().text());
  const plan = await prepared.json();
  assert.equal(plan.photos, 3);
  assert.equal(plan.files, 4);
  assert.equal(plan.parts.length, 1);
  assert.doesNotMatch(JSON.stringify(plan), /object_key|checksum|session_id|entries/);
  const part = plan.parts[0],
    attempt = randomUUID(),
    response = await call(part.downloadPath + '?attempt=' + attempt, u);
  assert.equal(response.status, 200, await response.clone().text());
  assert.match(response.headers.get('content-type'), /application\/zip/);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const bytes = await response.arrayBuffer();
  assert.equal(bytes.byteLength, Number(response.headers.get('content-length')));
  const files = inspectZip(bytes);
  assert.equal(files.length, 4);
  assert.equal(new Set(files.map((x) => x.name.toLowerCase())).size, 4);
  assert.ok(files.some((x) => x.name === '旅行.heic'));
  assert.ok(files.some((x) => x.name === '旅行.mov'));
  assert.ok(files.some((x) => x.name === '同名.jpg'));
  assert.ok(files.some((x) => x.name === '同名 (2).jpg'));
  assert.deepEqual(
    files.map((x) => x.sha1).sort(),
    [one, two, live, motion].map((x) => createHash('sha1').update(x.content).digest('hex')).sort(),
  );
  const status = await (await call(`${root}/downloads/${part.id}`, u)).json();
  assert.equal(status.state, 'complete');
  assert.equal(status.completedFiles, 4);
  assert.equal(status.runId, attempt);
});
test('整本相册下载覆盖未加载照片，1001 项自动分包，权限/范围/会话与过期错误可定位', async () => {
  const u = await user(),
    other = await user(),
    ids = [];
  for (let at = 0; at < 1001; at += 50)
    await db.batch(
      Array.from({ length: Math.min(50, 1001 - at) }, (_, n) => {
        const id = randomUUID();
        ids.push(id);
        const date = '2026-11-11T00:00:00.000Z';
        return db
          .prepare(
            "INSERT INTO assets(id,owner_id,checksum,object_key,filename,mime,bytes,width,height,created_at,file_created_at,file_modified_at,favorite) VALUES(?,?,?,?,?,'image/jpeg',4,1,1,?,?,?,0)",
          )
          .bind(id, u.id, id, id, `未加载-${at + n}.jpg`, date, date, date);
      }),
    );
  const album = await (
    await call('/api/albums', u, 'POST', { albumName: '整本相册', assetIds: ids.slice(0, 1000) })
  ).json();
  await call(`/api/albums/${album.id}/assets`, u, 'PUT', { ids: ids.slice(1000) });
  const plan = await (await prepareZip(u, { albumId: album.id })).json();
  assert.equal(plan.photos, 1001);
  assert.equal(plan.files, 1001);
  assert.equal(plan.parts.length, 2);
  const snapshots = await db
    .prepare('SELECT entries FROM web_download_jobs WHERE owner_id=?')
    .bind(u.id)
    .all();
  assert.equal(
    new Set(snapshots.results.flatMap((row) => JSON.parse(row.entries).map((x) => x.id))).size,
    1001,
  );
  const part = plan.parts[0];
  assert.equal((await call(part.downloadPath + '?attempt=' + randomUUID(), other)).status, 404);
  assert.equal((await call(`${root}/downloads/${part.id}`, other)).status, 404);
  assert.equal((await prepareZip(other, { albumId: album.id })).status, 404);
  for (const input of [
    { ids: [] },
    { ids: [ids[0]], albumId: album.id },
    { ids: [ids[0], ids[0]] },
    { ids: [randomUUID()] },
  ]) {
    const r = await prepareZip(u, input);
    assert.ok([400, 404].includes(r.status));
    assert.ok((await r.json()).errors[0].path.length);
  }
  assert.equal((await prepareZip(null, { ids: [ids[0]] })).status, 401);
  assert.equal(
    (
      await call(
        root + '/downloads',
        u,
        'POST',
        { ids: [ids[0]] },
        { Origin: 'https://other.invalid' },
      )
    ).status,
    403,
  );
  const replacement = await user();
  await db.prepare('UPDATE web_download_jobs SET expires_ms=0 WHERE id=?').bind(part.id).run();
  assert.equal((await call(`${root}/downloads/${part.id}`, u)).status, 410);
  assert.equal((await call(`${root}/downloads/${part.id}`, replacement)).status, 404);
});
test('ZIP 原件缺失/等长损坏明确失败，图库变化拒绝旧快照，回收站所选仍可下载', async () => {
  const u = await user(),
    a = await seed(u),
    b = await seed(u);
  const plan = await (await prepareZip(u, { ids: [a.id] })).json(),
    part = plan.parts[0];
  await bucket.delete(a.key);
  const missing = await call(part.downloadPath + '?attempt=' + randomUUID(), u);
  assert.equal(missing.status, 503);
  assert.match((await missing.json()).message, /原件暂不可读取/);
  assert.equal((await (await call(`${root}/downloads/${part.id}`, u)).json()).state, 'failed');
  await bucket.put(a.key, Buffer.alloc(a.content.length, 1), {
    sha1: createHash('sha1').update(Buffer.alloc(a.content.length, 1)).digest(),
  });
  const corrupt = await call(part.downloadPath + '?attempt=' + randomUUID(), u);
  assert.equal(corrupt.status, 503);
  assert.match((await corrupt.json()).message, /校验不符/);
  const fresh = await (await prepareZip(u, { ids: [b.id] })).json();
  await call('/api/assets', u, 'PUT', { ids: [b.id], isFavorite: true });
  assert.equal(
    (await call(fresh.parts[0].downloadPath + '?attempt=' + randomUUID(), u)).status,
    409,
  );
  await call('/api/assets', u, 'DELETE', { ids: [b.id] });
  const trashed = await (await prepareZip(u, { ids: [b.id] })).json();
  assert.equal(
    inspectZip(
      await (
        await call(trashed.parts[0].downloadPath + '?attempt=' + randomUUID(), u)
      ).arrayBuffer(),
    ).length,
    1,
  );
});

test('ZIP 逐块校验识别无原生 SHA-1 的等长损坏，传输中取消不会留下成功任务', async () => {
  const u = await user(),
    file = await seed(u);
  await db.prepare('UPDATE assets SET r2_sha1_verified=0 WHERE id=?').bind(file.id).run();
  await bucket.put(file.key, Buffer.alloc(file.content.length, 7));
  const part = (await (await prepareZip(u, { ids: [file.id] })).json()).parts[0];
  const response = await call(part.downloadPath + '?attempt=' + randomUUID(), u, 'GET', undefined, {
    Connection: 'close',
  });
  assert.equal(response.status, 200);
  await assert.rejects(response.arrayBuffer());
  const status = await (await call(`${root}/downloads/${part.id}`, u)).json();
  assert.equal(status.state, 'failed');
  assert.match(status.error, /校验不符/);
  assert.equal(status.completedFiles, 0);
  const large = await seed(u, Buffer.alloc(19_000_000, 5));
  const task = (await (await prepareZip(u, { ids: [large.id] })).json()).parts[0];
  const streamed = await call(task.downloadPath + '?attempt=' + randomUUID(), u, 'GET', undefined, {
    Connection: 'close',
  });
  const reader = streamed.body.getReader();
  await reader.read();
  assert.equal((await call(`${root}/downloads/${task.id}`, u, 'DELETE')).status, 204);
  await reader.cancel().catch(() => undefined);
  const cancelled = await (await call(`${root}/downloads/${task.id}`, u)).json();
  assert.equal(cancelled.state, 'cancelled');
});

async function browserUpload(u, bytes, name, fields = {}, headers = {}) {
  const form = new FormData();
  form.append('assetData', new File([bytes], name));
  form.append('fileCreatedAt', '2026-11-11T00:00:00.000Z');
  form.append('fileModifiedAt', '2026-11-11T00:00:00.000Z');
  for (const [key, value] of Object.entries(fields)) form.set(key, value);
  const request = new Request('http://localhost', { method: 'POST', body: form });
  return worker.fetch(root + '/upload', {
    method: 'POST',
    headers: {
      Origin: origin,
      ...(u ? { Cookie: `immich_access_token=${u.token}` } : {}),
      'Content-Type': request.headers.get('Content-Type'),
      'x-immich-checksum': createHash('sha1').update(bytes).digest('hex'),
      ...headers,
    },
    body: await request.arrayBuffer(),
  });
}

test('浏览器 Cookie 同源上传 JPEG/PNG、内容去重、私有读取和相册添加，错误校验和不写资产', async () => {
  const u = await user(),
    foreign = await user(),
    jpeg = await readFile('tests/fixtures/small.jpg'),
    png = await readFile('tests/fixtures/small.png');
  const r = await browserUpload(u, jpeg, '浏览器原件.jpg');
  assert.equal(r.status, 201, await r.clone().text());
  assert.equal(r.headers.get('cache-control'), 'no-store');
  const photo = await r.json();
  assert.equal(photo.status, 'created');
  const again = await browserUpload(u, jpeg, '改名后的同一原件.jpg');
  assert.equal(again.status, 200);
  assert.deepEqual(await again.json(), { id: photo.id, status: 'duplicate' });
  const p = await browserUpload(u, png, '浏览器原件.png');
  assert.equal(p.status, 201);
  const page = await (await call(root + '/assets', u)).json();
  assert.equal(page.items.length, 2);
  assert.equal(
    page.items.find((item) => item.id === photo.id).fileCreatedAt,
    '2026-11-11T00:00:00.000Z',
  );
  assert.deepEqual(
    Buffer.from(await (await call(`${root}/assets/${photo.id}/download`, u)).arrayBuffer()),
    jpeg,
  );
  assert.equal((await call(`${root}/assets/${photo.id}/download`, foreign)).status, 404);
  const album = await (
    await call('/api/albums', u, 'POST', { albumName: '浏览器上传相册' })
  ).json();
  assert.equal(
    (await call(`/api/albums/${album.id}/assets`, u, 'PUT', { ids: [photo.id] })).status,
    200,
  );
  assert.equal(
    (await (await call(`${root}/assets?view=album&albumId=${album.id}`, u)).json()).items.length,
    1,
  );
  const bad = await browserUpload(
    u,
    jpeg,
    'checksum.jpg',
    {},
    { 'x-immich-checksum': '0'.repeat(40) },
  );
  assert.equal(bad.status, 400);
  assert.equal((await bad.json()).errors[0].path[0], 'x-immich-checksum');
  assert.equal(
    (await db.prepare('SELECT COUNT(*) n FROM assets WHERE owner_id=?').bind(u.id).first()).n,
    2,
  );
});

test('浏览器上传拒绝跨站/无来源/未登录；校验错误定位文件和时间，重复原件不消耗额外名额', async () => {
  const u = await user(),
    jpeg = await readFile('tests/fixtures/small.jpg'),
    png = await readFile('tests/fixtures/small.png');
  assert.equal((await browserUpload(null, jpeg, 'anonymous.jpg')).status, 401);
  assert.equal(
    (await browserUpload(u, jpeg, 'cross-site.jpg', {}, { Origin: 'https://other.invalid' }))
      .status,
    403,
  );
  assert.equal((await browserUpload(u, jpeg, 'no-origin.jpg', {}, { Origin: '' })).status, 403);
  assert.equal((await call(root + '/upload', u)).status, 405);
  const badDate = await browserUpload(u, jpeg, 'invalid-date.jpg', { fileCreatedAt: 'not-a-date' });
  assert.equal(badDate.status, 400);
  assert.equal((await badDate.json()).errors[0].path[0], 'fileCreatedAt');
  const badFile = await browserUpload(u, Buffer.from('invalid-image'), 'invalid.jpg');
  assert.equal(badFile.status, 400);
  assert.equal((await badFile.json()).errors[0].path[0], 'assetData');
  assert.equal((await browserUpload(u, jpeg, 'valid.jpg')).status, 201);
  try {
    await db.prepare('UPDATE asset_quota_config SET logical_limit=1 WHERE id=1').run();
    assert.equal((await browserUpload(u, jpeg, 'duplicate.jpg')).status, 200);
    const over = await browserUpload(u, png, 'new.png');
    assert.equal(over.status, 409);
    assert.match((await over.json()).message, /名额|上限/);
  } finally {
    await db.prepare('UPDATE asset_quota_config SET logical_limit=10000 WHERE id=1').run();
  }
  assert.equal(
    (await db.prepare('SELECT COUNT(*) n FROM assets WHERE owner_id=?').bind(u.id).first()).n,
    1,
  );
});

test('浏览器先上传 MOV 再配对 HEIC，同组重试仅一逻辑资产，孤立视频和错误配对明确拒绝', async () => {
  const u = await user(),
    pair = pairId(),
    motion = liveMov(pair),
    still = liveHeic(pair);
  const isolated = await browserUpload(u, motion, 'pair.mov');
  assert.equal(isolated.status, 400);
  assert.equal((await isolated.json()).errors[0].path[0], 'visibility');
  const missing = await browserUpload(u, still, 'pair.heic');
  assert.equal(missing.status, 400);
  assert.equal((await missing.json()).errors[0].path[0], 'livePhotoVideoId');
  const m = await browserUpload(u, motion, 'pair.mov', { visibility: 'hidden' });
  assert.equal(m.status, 201);
  const video = await m.json();
  const wrong = await browserUpload(u, liveHeic(pairId()), 'pair.heic', {
    livePhotoVideoId: video.id,
  });
  assert.equal(wrong.status, 400);
  assert.equal((await wrong.json()).errors[0].path[0], 'livePhotoVideoId');
  const p = await browserUpload(u, still, 'pair.heic', { livePhotoVideoId: video.id });
  assert.equal(p.status, 201);
  const photo = await p.json();
  const repeat = await browserUpload(u, still, 'pair.heic', { livePhotoVideoId: video.id });
  assert.equal(repeat.status, 200);
  assert.equal((await repeat.json()).id, photo.id);
  const bootstrap = await (await call(root + '/bootstrap', u)).json();
  assert.equal(bootstrap.usage.logicalAssets, 1);
  const page = await (await call(root + '/assets', u)).json();
  assert.equal(page.items.length, 1);
  assert.equal(page.items[0].livePhotoVideoId, video.id);
  assert.deepEqual(
    Buffer.from(await (await call(`${root}/assets/${photo.id}/download`, u)).arrayBuffer()),
    still,
  );
  assert.deepEqual(
    Buffer.from(
      await (await call(`${root}/assets/${photo.id}/download?component=motion`, u)).arrayBuffer(),
    ),
    motion,
  );
});
test('年月概览和定位覆盖 1001 张照片，双向分页无遗漏并绑定账号、筛选和版本', async () => {
  const owner = await user(),
    foreign = await user();
  const ids = [];
  for (let at = 0; at < 1001; at += 50)
    await db.batch(
      Array.from({ length: Math.min(50, 1001 - at) }, (_, index) => {
        const i = at + index,
          id = randomUUID();
        ids.push(id);
        const date = new Date(
          Date.UTC(
            2020 + Math.floor(i / 360),
            Math.floor(i / 30) % 12,
            Math.floor((i % 30) / 3) + 1,
            10,
          ),
        ).toISOString();
        return db
          .prepare(
            `INSERT INTO assets(id,owner_id,checksum,object_key,filename,mime,bytes,width,height,created_at,file_created_at,file_modified_at,favorite)
        VALUES(?,?,?,?,?,?,4,1,1,?,?,?,?)`,
          )
          .bind(
            id,
            owner.id,
            id,
            owner.id + '/' + id,
            'timeline-' + i + '.jpg',
            i % 3 ? 'image/jpeg' : 'image/png',
            date,
            date,
            date,
            i % 2,
          );
      }),
    );
  const overview = async (suffix = '', actor = owner) => {
    const result = await call(root + '/timeline?timeZone=Asia%2FShanghai' + suffix, actor);
    assert.equal(result.status, 200);
    return result.json();
  };
  const months = await overview();
  assert.equal(
    months.months.reduce((n, month) => n + month.count, 0),
    1001,
  );
  assert.equal(months.months.length, 34);
  assert.doesNotMatch(JSON.stringify(months), /object_key|checksum|filename/);
  const middle = months.months[12];
  const position =
    '&anchorTime=' + encodeURIComponent(middle.anchorTime) + '&anchorId=' + middle.anchorId;
  const page = await (await call(root + '/assets?limit=17' + position, owner)).json();
  assert.equal(page.items[0].id, middle.anchorId);
  assert.ok(page.previousCursor && page.nextCursor);
  const all = [...page.items];
  let previous = page.previousCursor;
  while (previous) {
    const r = await call(root + '/assets?limit=100&cursor=' + encodeURIComponent(previous), owner);
    assert.equal(r.status, 200);
    const data = await r.json();
    all.unshift(...data.items);
    previous = data.previousCursor;
  }
  let next = page.nextCursor;
  while (next) {
    const r = await call(root + '/assets?limit=100&cursor=' + encodeURIComponent(next), owner);
    assert.equal(r.status, 200);
    const data = await r.json();
    all.push(...data.items);
    next = data.nextCursor;
  }
  assert.equal(all.length, 1001);
  assert.equal(new Set(all.map(({ id }) => id)).size, 1001);
  for (let i = 1; i < all.length; i++) {
    const a = all[i - 1],
      b = all[i];
    assert.ok(
      Date.parse(a.fileCreatedAt) > Date.parse(b.fileCreatedAt) ||
        (a.fileCreatedAt === b.fileCreatedAt && a.id > b.id),
    );
  }
  const oldest = await overview('&order=oldest');
  assert.deepEqual(
    oldest.months.map((m) => m.key),
    months.months.map((m) => m.key).reverse(),
  );
  const ascending = await (
    await call(
      root +
        '/assets?order=oldest&limit=4&anchorTime=' +
        encodeURIComponent(oldest.months[12].anchorTime) +
        '&anchorId=' +
        oldest.months[12].anchorId,
      owner,
    )
  ).json();
  assert.equal(ascending.items[0].id, oldest.months[12].anchorId);
  const before = await (
    await call(
      root + '/assets?order=oldest&limit=4&cursor=' + encodeURIComponent(ascending.previousCursor),
      owner,
    )
  ).json();
  assert.ok(
    Date.parse(before.items.at(-1).fileCreatedAt) <= Date.parse(ascending.items[0].fileCreatedAt),
  );
  assert.equal((await call(root + '/assets?cursor=' + page.nextCursor, foreign)).status, 400);
  assert.equal(
    (await call(root + '/assets?view=favorites&cursor=' + page.nextCursor, owner)).status,
    400,
  );
  const favorites = await overview('&view=favorites&type=png&q=timeline-');
  assert.equal(
    favorites.months.reduce((n, m) => n + m.count, 0),
    ids.filter((_, i) => i % 2 && i % 3 === 0).length,
  );
  const album = await (
    await call('/api/albums', owner, 'POST', {
      albumName: '日期定位',
      assetIds: ids.slice(0, 120),
    })
  ).json();
  assert.equal(
    (await overview('&view=album&albumId=' + album.id)).months.reduce((n, m) => n + m.count, 0),
    120,
  );
  assert.equal(
    (await call(root + '/timeline?view=album&albumId=' + album.id, foreign)).status,
    404,
  );
  assert.equal((await call(root + '/assets?cursor=' + page.nextCursor, owner)).status, 409);
});

test('年月概览遵循 IANA 时区、夏令时和筛选，失效定位选择最近照片，参数错误定位字段', async () => {
  const owner = await user();
  const dates = [
    '2025-12-31T16:00:00.000Z',
    '2026-03-01T07:30:00.000Z',
    '2026-03-01T08:30:00.000Z',
    '2026-03-08T09:59:00.000Z',
    '2026-03-08T10:00:00.000Z',
    '2026-11-01T08:30:00.000Z',
    '2026-11-01T09:30:00.000Z',
  ];
  const photos = [];
  for (const date of dates)
    photos.push(await seed(owner, liveJpeg(pairId()), 'image/jpeg', { date }));
  const get = async (zone, extra = '') => {
    const r = await call(root + '/timeline?timeZone=' + encodeURIComponent(zone) + extra, owner);
    assert.equal(r.status, 200);
    return r.json();
  };
  const shanghai = await get('Asia/Shanghai');
  const la = await get('America/Los_Angeles');
  assert.deepEqual(
    shanghai.months.map(({ key, count }) => [key, count]),
    [
      ['2026-11', 2],
      ['2026-03', 4],
      ['2026-01', 1],
    ],
  );
  assert.deepEqual(
    la.months.map(({ key, count }) => [key, count]),
    [
      ['2026-11', 2],
      ['2026-03', 3],
      ['2026-02', 1],
      ['2025-12', 1],
    ],
  );
  assert.equal((await get('Asia/Shanghai', '&version=' + shanghai.version)).unchanged, true);
  assert.equal((await call(root + '/timeline', null)).status, 401);
  for (const [route, field] of [
    ['/timeline?timeZone=not-a-zone', 'timeZone'],
    ['/timeline?view=trash', 'view'],
    ['/assets?anchorId=' + photos[0].id, 'anchorTime'],
    ['/assets?anchorTime=bad', 'anchorTime'],
    ['/assets?limit=1&limit=2', 'limit'],
  ]) {
    const r = await call(root + route, owner);
    assert.equal(r.status, 400);
    assert.deepEqual((await r.json()).errors[0].path, [field]);
  }
  await call('/api/assets', owner, 'DELETE', { ids: [photos[1].id] });
  const near = await (
    await call(
      root + '/assets?anchorTime=' + encodeURIComponent(dates[1]) + '&anchorId=' + photos[1].id,
      owner,
    )
  ).json();
  assert.equal(near.items[0].id, photos[2].id);
  const refreshed = await get('Asia/Shanghai', '&version=' + shanghai.version);
  assert.ok(!refreshed.unchanged);
  assert.equal(
    refreshed.months.reduce((n, m) => n + m.count, 0),
    6,
  );
  const r = await call(
    root + '/assets?cursor=' + near.previousCursor + '&anchorTime=' + encodeURIComponent(dates[0]),
    owner,
  );
  assert.equal(r.status, 400);
  assert.deepEqual((await r.json()).errors[0].path, ['cursor/anchorTime']);
});

test('1001 张跨日期照片稳定分页、收藏/回收站/相册筛选、游标隔离与变化冲突', async () => {
  const u = await user(),
    foreign = await user();
  for (let at = 0; at < 1001; at += 50) {
    const statements = [];
    for (let i = at; i < Math.min(at + 50, 1001); i++) {
      const id = randomUUID(),
        d = new Date(Date.UTC(2026, 9, 1) + Math.floor(i / 13) * 3600000).toISOString();
      statements.push(
        db
          .prepare(
            "INSERT INTO assets(id,owner_id,checksum,object_key,filename,mime,bytes,width,height,created_at,file_created_at,file_modified_at,favorite) VALUES(?,?,?,?,?,'image/jpeg',4,1,1,?,?,?,?)",
          )
          .bind(
            id,
            u.id,
            'sum-' + id,
            u.id + '/' + id,
            'synthetic-' + i + '.jpg',
            d,
            d,
            d,
            i % 3 === 0 ? 1 : 0,
          ),
      );
    }
    await db.batch(statements);
  }
  let cursor = null,
    seen = [],
    firstCursor;
  do {
    const r = await call(root + '/assets?limit=100' + (cursor ? '&cursor=' + cursor : ''), u);
    assert.equal(r.status, 200, await r.clone().text());
    const page = await r.json();
    assert.ok(page.items.length <= 100);
    seen.push(...page.items);
    cursor = page.nextCursor;
    firstCursor ||= cursor;
  } while (cursor);
  assert.equal(seen.length, 1001);
  assert.equal(new Set(seen.map((x) => x.id)).size, 1001);
  for (let i = 1; i < seen.length; i++) {
    const a = seen[i - 1],
      b = seen[i];
    assert.ok(
      Date.parse(a.fileCreatedAt) > Date.parse(b.fileCreatedAt) ||
        (a.fileCreatedAt === b.fileCreatedAt && a.id > b.id),
    );
  }
  assert.doesNotMatch(JSON.stringify(seen), /object_key|integrity_source/);
  assert.equal((await call(root + '/assets?limit=101', u)).status, 400);
  for (const value of ['null', 'false', '0', '""'])
    assert.equal(
      (await call(root + '/assets?cursor=' + Buffer.from(value).toString('base64url'), u)).status,
      400,
    );
  assert.equal((await call(root + '/assets?cursor=' + firstCursor, foreign)).status, 400);
  assert.equal((await call(root + '/assets?view=favorites&cursor=' + firstCursor, u)).status, 400);
  const favorite = await (await call(root + '/assets?view=favorites', u)).json();
  assert.ok(favorite.items.every((p) => p.isFavorite));
  let r = await call('/api/albums', u, 'POST', { albumName: '网页相册', assetIds: [seen[0].id] });
  assert.equal(r.status, 201);
  const album = await r.json();
  const page = await (await call(root + '/assets?view=album&albumId=' + album.id, u)).json();
  assert.equal(page.items.length, 1);
  assert.equal((await call(root + '/assets?view=album&albumId=' + album.id, foreign)).status, 404);
  assert.equal((await call(root + '/assets?cursor=' + firstCursor, u)).status, 409);
  assert.equal((await call('/api/assets', u, 'DELETE', { ids: [seen[0].id] })).status, 204);
  const trash = await (await call(root + '/assets?view=trash', u)).json();
  assert.equal(trash.items.length, 1);
  assert.equal(trash.items[0].id, seen[0].id);
  assert.equal(
    (await call('/api/trash/restore/assets', u, 'POST', { ids: [seen[0].id] })).status,
    200,
  );
});
test('照片按文件名全文库查询、字面通配符、拍摄日期和类型组合筛选，四种视图保持隔离', async () => {
  const u = await user(),
    foreign = await user(),
    pair = pairId();
  const motion = await seed(u, liveMov(pair), 'video/quicktime', {
    type: 'VIDEO',
    visibility: 'hidden',
    pair,
  });
  const live = await seed(u, undefined, undefined, {
    filename: '旅行 Live.JPG',
    date: '2026-11-01T16:00:00.000Z',
    video: motion.id,
    pair,
  });
  const png = await seed(u, undefined, 'image/png', {
    filename: '旅行 100%_\\日落.png',
    date: '2026-11-02T15:59:59.999Z',
  });
  const outside = await seed(u, undefined, undefined, {
    filename: '旅行 100abxx日落.jpg',
    date: '2026-11-02T16:00:00.000Z',
  });
  const heic = await seed(u, undefined, 'image/heic', {
    filename: '旅行.heic',
    date: '2026-11-01T15:59:59.999Z',
  });
  await seed(foreign, undefined, 'image/png', { filename: '旅行 100%_\\日落.png' });
  const search = async (params) => {
    const r = await call(root + '/assets?' + new URLSearchParams(params), u);
    assert.equal(r.status, 200, await r.clone().text());
    return (await r.json()).items;
  };
  assert.deepEqual(
    (await search({ q: '100%_\\' })).map((p) => p.id),
    [png.id],
  );
  assert.deepEqual(await search({ q: "' OR 1=1 --" }), []);
  assert.deepEqual(
    (await search({ q: '  live  ', type: 'live' })).map((p) => p.id),
    [live.id],
  );
  assert.deepEqual(
    (await search({ type: 'heic' })).map((p) => p.id),
    [heic.id],
  );
  assert.equal((await search({ type: 'static' })).length, 3);
  const range = { q: '旅行', from: '2026-11-01T16:00:00.000Z', to: '2026-11-02T16:00:00.000Z' };
  assert.deepEqual(
    (await search(range)).map((p) => p.id),
    [png.id, live.id],
  );
  assert.deepEqual(
    (await search({ ...range, type: 'png' })).map((p) => p.id),
    [png.id],
  );
  await call('/api/assets', u, 'PUT', { ids: [live.id], isFavorite: true });
  assert.deepEqual(
    (await search({ ...range, view: 'favorites' })).map((p) => p.id),
    [live.id],
  );
  const album = await (
    await call('/api/albums', u, 'POST', { albumName: '筛选相册', assetIds: [png.id, outside.id] })
  ).json();
  assert.deepEqual(
    (await search({ ...range, view: 'album', albumId: album.id })).map((p) => p.id),
    [png.id],
  );
  await call('/api/assets', u, 'DELETE', { ids: [png.id] });
  assert.deepEqual(
    (await search({ ...range, type: 'png', view: 'trash' })).map((p) => p.id),
    [png.id],
  );
  assert.deepEqual(await search({ ...range, type: 'png' }), []);
});

test('搜索超过首屏的照片，升降序跨页无遗漏且游标绑定所有筛选与账号', async () => {
  const u = await user(),
    foreign = await user(),
    date = '2026-11-02T00:00:00.000Z';
  for (let start = 0; start < 125; start += 50) {
    await db.batch(
      Array.from({ length: Math.min(50, 125 - start) }, (_, offset) => {
        const id = randomUUID(),
          i = start + offset;
        return db
          .prepare(
            "INSERT INTO assets(id,owner_id,checksum,object_key,filename,mime,bytes,width,height,created_at,file_created_at,file_modified_at,favorite) VALUES(?,?,?,?,?,'image/jpeg',4,1,1,?,?,?,0)",
          )
          .bind(id, u.id, id, id, `batch-${i}.jpg`, date, date, date);
      }),
    );
  }
  for (const order of ['newest', 'oldest']) {
    const seen = [];
    let cursor;
    do {
      const r = await call(
        root +
          '/assets?' +
          new URLSearchParams({ q: 'batch-', order, limit: '7', ...(cursor ? { cursor } : {}) }),
        u,
      );
      assert.equal(r.status, 200, await r.clone().text());
      const page = await r.json();
      seen.push(...page.items.map((p) => p.id));
      cursor = page.nextCursor;
      if (seen.length === 7) {
        for (const change of [
          { q: 'batch-1' },
          { order: order === 'newest' ? 'oldest' : 'newest' },
          { type: 'jpeg' },
          { from: date },
          { to: '2027-01-01T00:00:00.000Z' },
        ]) {
          const mismatch = await call(
            root + '/assets?' + new URLSearchParams({ q: 'batch-', order, cursor, ...change }),
            u,
          );
          assert.equal(mismatch.status, 400);
          assert.equal((await mismatch.json()).errors[0].path[0], 'cursor');
        }
        assert.equal(
          (
            await call(
              root + '/assets?' + new URLSearchParams({ q: 'batch-', order, cursor }),
              foreign,
            )
          ).status,
          400,
        );
      }
    } while (cursor);
    assert.equal(seen.length, 125);
    assert.equal(new Set(seen).size, 125);
    const sorted = [...seen].sort();
    assert.deepEqual(seen, order === 'newest' ? sorted.reverse() : sorted);
    const last = (
      await (await call(root + '/assets?' + new URLSearchParams({ order, limit: '100' }), u)).json()
    ).nextCursor;
    const tail = (
      await (await call(root + '/assets?' + new URLSearchParams({ order, cursor: last }), u)).json()
    ).items.at(-1);
    const match = await (
      await call(root + '/assets?' + new URLSearchParams({ q: tail.originalFileName }), u)
    ).json();
    assert.deepEqual(
      match.items.map((p) => p.id),
      [tail.id],
    );
  }
});

test('筛选错误定位具体字段、说明修正要求且不回显提交值', async () => {
  const u = await user();
  for (const [params, field, message] of [
    [{ q: 'sensitive-'.repeat(12) }, 'q', /文件名.*100.*缩短/],
    [{ from: '2026-02-30T00:00:00.000Z' }, 'from', /拍摄开始时间.*有效/],
    [{ to: '2026-11-01' }, 'to', /拍摄结束时间.*有效/],
    [
      { from: '2026-11-03T00:00:00.000Z', to: '2026-11-02T00:00:00.000Z' },
      'from/to',
      /拍摄开始时间、拍摄结束时间.*必须早于/,
    ],
    [{ type: 'secret' }, 'type', /照片类型.*请选择/],
    [{ order: 'secret' }, 'order', /排序.*请选择/],
  ]) {
    const r = await call(root + '/assets?' + new URLSearchParams(params), u);
    assert.equal(r.status, 400);
    const body = await r.json();
    assert.equal(body.errors[0].path[0], field);
    assert.match(body.errors[0].message, message);
    assert.doesNotMatch(JSON.stringify(body), /sensitive-|secret/);
  }
  for (const field of ['q', 'from', 'to', 'type', 'order']) {
    const r = await call(`${root}/assets?${field}=a&${field}=b`, u);
    assert.equal(r.status, 400);
    assert.equal((await r.json()).errors[0].path[0], field);
  }
});

test('JPEG/PNG/HEIC 使用真正的衍生预览，额度与生成失败返回具体状态', async () => {
  const u = await user();
  for (const [content, mime] of [
    [liveJpeg(pairId()), 'image/jpeg'],
    [
      Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j6N0AAAAASUVORK5CYII=',
        'base64',
      ),
      'image/png',
    ],
    [liveHeic(pairId()), 'image/heic'],
  ]) {
    const p = await seed(u, content, mime);
    for (const size of ['thumbnail', 'preview']) {
      const r = await call(`${root}/assets/${p.id}/preview?size=${size}`, u, 'GET', undefined, {
        'x-test-sync-preview': '1',
      });
      assert.equal(r.status, 200, await r.clone().text());
      assert.deepEqual(new Uint8Array(await r.arrayBuffer()), new Uint8Array([255, 216, 255, 217]));
    }
    const r = await call(`${root}/assets/${p.id}/download`, u);
    assert.equal(r.status, 200);
    assert.deepEqual(Buffer.from(await r.arrayBuffer()), Buffer.from(content));
    assert.match(r.headers.get('content-disposition'), /attachment/);
  }
  const p = await seed(u);
  const fail = await call(`${root}/assets/${p.id}/preview`, u, 'GET', undefined, {
    'x-test-images': 'failure',
    'x-test-sync-preview': '1',
  });
  assert.equal(fail.status, 503);
  assert.match((await fail.json()).message, /原件已保存/);
  const quota = await seed(u);
  const r = await call(`${root}/assets/${quota.id}/preview`, u, 'GET', undefined, {
    'x-test-images': 'quota',
    'x-test-sync-preview': '1',
  });
  assert.equal(r.status, 503);
  assert.match((await r.json()).message, /免费转换额度/);
  assert.equal((await call(`${root}/assets/${quota.id}/download`, u)).status, 200);
});
test('Live Photo 只列一项、原件逐份下载、跨账号读取拒绝、整组删除恢复', async () => {
  const u = await user(),
    other = await user(),
    pair = pairId(),
    motion = await seed(u, liveMov(pair), 'video/quicktime', {
      pair,
      type: 'VIDEO',
      visibility: 'hidden',
      filename: 'private.MOV',
    }),
    still = await seed(u, liveJpeg(pair), 'image/jpeg', { pair, video: motion.id });
  const page = await (await call(root + '/assets', u)).json();
  assert.equal(page.items.length, 1);
  assert.equal(page.items[0].livePhotoVideoId, motion.id);
  const r = await call(`${root}/assets/${still.id}/download?component=motion`, u);
  assert.equal(r.status, 200);
  assert.deepEqual(Buffer.from(await r.arrayBuffer()), Buffer.from(motion.content));
  assert.equal((await call(`${root}/assets/${motion.id}/download`, u)).status, 404);
  for (const suffix of ['preview', 'download'])
    assert.equal((await call(`${root}/assets/${still.id}/${suffix}`, other)).status, 404);
  assert.equal((await call('/api/assets', u, 'DELETE', { ids: [still.id] })).status, 204);
  assert.equal((await (await call(root + '/assets?view=trash', u)).json()).items.length, 1);
  assert.equal(
    (await call('/api/trash/restore/assets', u, 'POST', { ids: [still.id] })).status,
    200,
  );
  const n = await db
    .prepare('SELECT COUNT(*) n FROM assets WHERE owner_id=? AND deleted_at IS NULL')
    .bind(u.id)
    .first();
  assert.equal(n.n, 2);
});
test('管理员创建/改名、重复邮箱/字段错误与越权防护，失败事务不留审计或守卫', async () => {
  const operator = await user(true),
    ordinary = await user();
  assert.equal((await call(adminRoot, ordinary)).status, 403);
  const email = randomUUID() + '@example.invalid',
    body = { email, name: '新账号', password };
  let r = await call(adminRoot, operator, 'POST', body);
  assert.equal(r.status, 201, await r.clone().text());
  const target = await r.json();
  const prior = (await db.prepare('SELECT COUNT(*) n FROM web_account_audit').first()).n;
  r = await call(adminRoot, operator, 'POST', body);
  assert.equal(r.status, 409);
  assert.match((await r.json()).message, /邮箱.*已被使用/);
  assert.equal((await db.prepare('SELECT COUNT(*) n FROM web_account_audit').first()).n, prior);
  assert.equal((await call(adminRoot, operator, 'POST', { ...body, isAdmin: true })).status, 400);
  r = await call(adminRoot, operator, 'POST', { ...body, email: 'bad', password: 'SECRET' });
  assert.equal(r.status, 400);
  const err = await r.json();
  assert.equal(err.errors[0].path[0], 'email');
  assert.doesNotMatch(JSON.stringify(err), /SECRET/);
  r = await call(adminRoot, operator, 'POST', {
    ...body,
    email: randomUUID() + '@example.invalid',
    password: 'SECRET',
  });
  assert.equal(r.status, 400);
  assert.doesNotMatch(await r.text(), /SECRET/);
  assert.equal(
    (await call(`${adminRoot}/${target.id}`, operator, 'PATCH', { name: '已修改' })).status,
    204,
  );
  assert.equal(
    (await db.prepare('SELECT name FROM users WHERE id=?').bind(target.id).first()).name,
    '已修改',
  );
  assert.equal(
    (await call(`${adminRoot}/${operator.id}`, operator, 'PATCH', { disabled: true })).status,
    403,
  );
  assert.equal(
    (await call(adminRoot, operator, 'POST', body, { Origin: 'https://other.invalid' })).status,
    403,
  );
  assert.equal((await db.prepare('SELECT COUNT(*) n FROM web_account_guards').first()).n, 0);
  const data = await (await call(adminRoot + '?q=' + encodeURIComponent(email), operator)).json();
  assert.equal(data.items.length, 1);
  assert.doesNotMatch(JSON.stringify(data), /password_hash|token_hash/);
});
test('停用/启用和密码重置撤销全部会话，保留照片及关系', async () => {
  const operator = await user(true),
    u = await user(),
    p = await seed(u);
  assert.equal(
    (await call(`${adminRoot}/${u.id}`, operator, 'PATCH', { disabled: true })).status,
    204,
  );
  assert.equal((await call(`${root}/assets/${p.id}/download`, u)).status, 401);
  assert.ok(await db.prepare('SELECT id FROM assets WHERE id=?').bind(p.id).first());
  assert.equal(
    (await call(`${adminRoot}/${u.id}`, operator, 'PATCH', { disabled: false })).status,
    204,
  );
  assert.equal((await call(root + '/bootstrap', u)).status, 401);
  let r = await call('/api/auth/login', null, 'POST', { email: u.email, password });
  assert.equal(r.status, 201);
  u.token = (await r.json()).accessToken;
  const next = 'replacement-password-for-web-v1';
  assert.equal(
    (await call(`${adminRoot}/${u.id}/reset-password`, operator, 'POST', { password: next }))
      .status,
    204,
  );
  assert.equal((await call(root + '/bootstrap', u)).status, 401);
  assert.equal(
    (await call('/api/auth/login', null, 'POST', { email: u.email, password })).status,
    401,
  );
  assert.equal(
    (await call('/api/auth/login', null, 'POST', { email: u.email, password: next })).status,
    201,
  );
});
test('本人改密验证旧密码、拒绝跨站，成功后清除 Cookie 和全部会话', async () => {
  const u = await user();
  assert.equal(
    (
      await call(root + '/password', u, 'POST', {
        currentPassword: 'wrong',
        newPassword: 'new-test-password-private',
      })
    ).status,
    400,
  );
  assert.equal(
    (
      await call(
        root + '/password',
        u,
        'POST',
        { currentPassword: password, newPassword: 'new-test-password-private' },
        { Origin: '' },
      )
    ).status,
    403,
  );
  const r = await call(root + '/password', u, 'POST', {
    currentPassword: password,
    newPassword: 'new-test-password-private',
  });
  assert.equal(r.status, 200, await r.clone().text());
  assert.match(r.headers.get('set-cookie'), /Max-Age=0/);
  assert.equal((await call(root + '/bootstrap', u)).status, 401);
  assert.equal(
    (await db.prepare('SELECT COUNT(*) n FROM sessions WHERE user_id=?').bind(u.id).first()).n,
    0,
  );
});
test('提交时重新授权：已撤销的管理员不能靠旧身份写入，事务全部回滚', async () => {
  const actor = await user(true),
    target = await user();
  // Simulate a concurrent revocation immediately before the guarded write batch.
  const r = await call(
    `${adminRoot}/${target.id}`,
    actor,
    'PATCH',
    { name: '不应写入' },
    { 'x-test-revoke-operator': '1' },
  );
  assert.equal(r.status, 403, await r.clone().text());
  assert.equal(
    (await db.prepare('SELECT name FROM users WHERE id=?').bind(target.id).first()).name,
    '网页测试',
  );
  assert.equal(
    (
      await db
        .prepare('SELECT COUNT(*) n FROM web_account_audit WHERE actor_id=?')
        .bind(actor.id)
        .first()
    ).n,
    0,
  );
});

const albumSnapshot = async (u) => (await call(root + '/albums', u)).json();
const organize = async (u, data, headers = {}) =>
  call(root + '/album-transfer', u, 'POST', data, headers);
async function makeAlbum(u, ids = [], name = '整理相册') {
  const result = await call('/api/albums', u, 'POST', { albumName: name, assetIds: ids });
  assert.equal(result.status, 201, await result.clone().text());
  return result.json();
}
async function relations(album) {
  return (
    await db
      .prepare('SELECT asset_id FROM album_assets WHERE album_id=? ORDER BY asset_id')
      .bind(album.id)
      .all()
  ).results.map((row) => row.asset_id);
}
test('相册整理快照只包含本人完整相册、排序资料和版本，拒绝多余查询及未登录', async () => {
  const a = await user(),
    b = await user();
  const own = await makeAlbum(a, [], '旅行'),
    foreign = await makeAlbum(b, [], '私有');
  const snapshot = await albumSnapshot(a);
  assert.deepEqual(
    snapshot.items.map((x) => x.id),
    [own.id],
  );
  assert.match(snapshot.version, /^\d+:\d+$/);
  assert.ok(snapshot.items[0].createdAt && snapshot.items[0].updatedAt);
  assert.doesNotMatch(
    JSON.stringify(snapshot),
    new RegExp(foreign.id + '|object_key|token_hash|session_id'),
  );
  assert.equal((await call(root + '/albums', null)).status, 401);
  const bad = await call(root + '/albums?q=bad', a);
  assert.equal(bad.status, 400);
  assert.equal((await bad.json()).errors[0].path[0], 'q');
});
test('Web 相册置顶按账号持久化，重复请求幂等且不影响官方相册和 Sync 版本', async () => {
  const owner = await user(),
    other = await user();
  const album = await makeAlbum(owner, [], '风景');
  await makeAlbum(owner, [], '日常');
  const before = await albumSnapshot(owner);
  const pin = (u, isPinned, headers) =>
    call(root + '/album-pin', u, 'PATCH', { albumId: album.id, isPinned }, headers);
  assert.ok(before.items.every((a) => a.isPinned === false));
  assert.equal((await pin(null, true)).status, 401);
  assert.equal((await pin(other, true)).status, 404);
  assert.equal((await pin(owner, true, { Origin: 'https://other.invalid' })).status, 403);
  for (const bad of [null, 1, 'false', undefined]) {
    const response = await pin(owner, bad);
    assert.equal(response.status, 400);
    assert.equal((await response.json()).errors[0].path[0], 'isPinned');
  }
  assert.deepEqual(await albumSnapshot(owner), before);
  for (let i = 0; i < 2; i++) {
    const result = await pin(owner, true);
    assert.equal(result.status, 200);
    assert.deepEqual(await result.json(), { isPinned: true });
  }
  const pinned = await albumSnapshot(owner);
  assert.equal(pinned.version, before.version);
  assert.equal(pinned.items[0].id, album.id);
  assert.equal(pinned.items[0].isPinned, true);
  assert.equal(pinned.items[1].isPinned, false);
  assert.deepEqual((await albumSnapshot(other)).items, []);
  assert.deepEqual(await (await call('/api/albums/' + album.id, owner)).json(), album);
  assert.equal((await pin(owner, false)).status, 200);
  assert.deepEqual(await albumSnapshot(owner), before);
  assert.equal((await call('/api/albums/' + album.id, owner, 'DELETE')).status, 204);
  assert.equal((await pin(owner, true)).status, 404);
});
test('复制与移动整批原子处理重复项、封面及同步，保留其他相册和 Live Photo 两份原件', async () => {
  const u = await user(),
    pair = pairId(),
    motion = await seed(u, liveMov(pair), 'video/quicktime', {
      type: 'VIDEO',
      visibility: 'hidden',
      pair,
    }),
    photo = await seed(u, liveHeic(pair), 'image/heic', { pair, video: motion.id }),
    other = await seed(u);
  const source = await makeAlbum(u, [photo.id, other.id], '来源'),
    target = await makeAlbum(u, [photo.id], '目标'),
    third = await makeAlbum(u, [photo.id], '其他');
  const before = (
    await db.prepare('SELECT * FROM assets WHERE owner_id=? ORDER BY id').bind(u.id).all()
  ).results;
  let version = (await albumSnapshot(u)).version;
  const copied = await organize(u, {
    ids: [photo.id, other.id, other.id],
    sourceAlbumId: source.id,
    targetAlbumId: target.id,
    mode: 'copy',
    version,
  });
  assert.equal(copied.status, 200, await copied.clone().text());
  assert.deepEqual(await copied.json(), { processed: 2, added: 1, alreadyPresent: 1, removed: 0 });
  assert.deepEqual(await relations(source), [photo.id, other.id].sort());
  version = (await albumSnapshot(u)).version;
  const moved = await organize(u, {
    ids: [photo.id],
    sourceAlbumId: source.id,
    targetAlbumId: target.id,
    mode: 'move',
    version,
  });
  assert.equal(moved.status, 200);
  assert.deepEqual(await moved.json(), { processed: 1, added: 0, alreadyPresent: 1, removed: 1 });
  assert.deepEqual(await relations(source), [other.id]);
  assert.deepEqual(await relations(third), [photo.id]);
  const updated = await (await call('/api/albums/' + source.id, u)).json();
  assert.equal(updated.albumThumbnailAssetId, other.id);
  assert.equal(
    (
      await db
        .prepare(
          'SELECT COUNT(*) n FROM album_asset_deletions WHERE owner_id=? AND album_id=? AND asset_id=?',
        )
        .bind(u.id, source.id, photo.id)
        .first()
    ).n,
    1,
  );
  assert.deepEqual(
    (await db.prepare('SELECT * FROM assets WHERE owner_id=? ORDER BY id').bind(u.id).all())
      .results,
    before,
  );
  for (const asset of [photo, motion])
    assert.deepEqual(Buffer.from(await (await bucket.get(asset.key)).arrayBuffer()), asset.content);
  const replay = await organize(u, {
    ids: [photo.id],
    sourceAlbumId: source.id,
    targetAlbumId: target.id,
    mode: 'move',
    version,
  });
  assert.equal(replay.status, 409);
  assert.equal((await db.prepare('SELECT COUNT(*) n FROM web_album_transfer_guards').first()).n, 0);
});
test('相册整理校验定位字段，拒绝跨站、同一相册、缺失来源、无效类型、超过1000项及跨账号', async () => {
  const u = await user(),
    foreign = await user(),
    p = await seed(u),
    other = await seed(foreign),
    source = await makeAlbum(u, [p.id]),
    target = await makeAlbum(u),
    outside = await makeAlbum(foreign, [other.id]);
  const data = {
    ids: [p.id],
    sourceAlbumId: source.id,
    targetAlbumId: target.id,
    mode: 'move',
    version: (await albumSnapshot(u)).version,
  };
  for (const [patch, status, key] of [
    [{ targetAlbumId: source.id }, 400, 'targetAlbumId'],
    [{ sourceAlbumId: undefined }, 400, 'sourceAlbumId'],
    [{ mode: ['copy'] }, 400, 'mode'],
    [{ ids: [] }, 400, 'ids'],
    [{ ids: Array(1001).fill(p.id) }, 400, 'ids'],
    [{ version: 'secret-bad-value' }, 400, 'version'],
    [{ targetAlbumId: outside.id }, 404, 'targetAlbumId'],
    [{ sourceAlbumId: outside.id }, 404, 'sourceAlbumId'],
    [{ ids: [other.id] }, 404, 'ids'],
  ]) {
    const result = await organize(u, { ...data, ...patch });
    assert.equal(result.status, status, JSON.stringify(patch));
    const error = await result.json();
    assert.equal(error.errors[0].path[0], key);
    assert.match(error.message, /：/);
    assert.doesNotMatch(error.message, /secret-bad-value/);
  }
  assert.equal((await organize(u, data, { Origin: 'https://foreign.invalid' })).status, 403);
  assert.equal((await organize(null, data)).status, 401);
  assert.deepEqual(await relations(source), [p.id]);
  assert.deepEqual(await relations(target), []);
});
test('相册移动提交前撤销、过期、停用、删除目标或版本变化，均保留来源关系', async () => {
  for (const action of ['revoke', 'expire', 'disable', 'target-delete', 'stale']) {
    const u = await user(),
      p = await seed(u),
      source = await makeAlbum(u, [p.id]),
      target = await makeAlbum(u),
      version = (await albumSnapshot(u)).version;
    const result = await organize(
      u,
      { ids: [p.id], sourceAlbumId: source.id, targetAlbumId: target.id, mode: 'move', version },
      {
        'x-test-album-transfer': action,
        'x-test-transfer-session': u.sessionId,
        'x-test-transfer-target': target.id,
      },
    );
    assert.equal(
      result.status,
      action === 'target-delete' ? 404 : action === 'stale' ? 409 : 401,
      action,
    );
    assert.deepEqual(await relations(source), [p.id], action);
    assert.deepEqual(await relations(target), [], action);
    assert.equal(
      (await db.prepare('SELECT COUNT(*) n FROM web_album_transfer_guards').first()).n,
      0,
    );
  }
});
test('移动在写入目标之后失败会回滚新增关系、封面、同步版本和删除日志', async () => {
  const u = await user(),
    p = await seed(u),
    source = await makeAlbum(u, [p.id]),
    target = await makeAlbum(u),
    version = (await albumSnapshot(u)).version;
  const before = (
    await db
      .prepare(
        'SELECT id,thumbnail_asset_id,sync_seq,touch_revision FROM albums WHERE owner_id=? ORDER BY id',
      )
      .bind(u.id)
      .all()
  ).results;
  await db
    .prepare(
      `CREATE TRIGGER test_transfer_rollback BEFORE DELETE ON album_assets WHEN OLD.album_id='${source.id}' BEGIN SELECT RAISE(ABORT,'TEST_TRANSFER_ROLLBACK'); END`,
    )
    .run();
  try {
    const result = await organize(u, {
      ids: [p.id],
      sourceAlbumId: source.id,
      targetAlbumId: target.id,
      mode: 'move',
      version,
    });
    assert.equal(result.status, 503);
  } finally {
    await db.prepare('DROP TRIGGER test_transfer_rollback').run();
  }
  assert.deepEqual(await relations(source), [p.id]);
  assert.deepEqual(await relations(target), []);
  assert.equal((await albumSnapshot(u)).version, version);
  assert.deepEqual(
    (
      await db
        .prepare(
          'SELECT id,thumbnail_asset_id,sync_seq,touch_revision FROM albums WHERE owner_id=? ORDER BY id',
        )
        .bind(u.id)
        .all()
    ).results,
    before,
  );
  assert.equal(
    (
      await db
        .prepare('SELECT COUNT(*) n FROM album_asset_deletions WHERE owner_id=?')
        .bind(u.id)
        .first()
    ).n,
    0,
  );
});
test('相册整理支持1000张批量移动，无遗漏或重复，隐藏动态及回收项不能直接整理', async () => {
  const u = await user(),
    ids = [];
  for (let at = 0; at < 1000; at += 50)
    await db.batch(
      Array.from({ length: 50 }, (_, n) => {
        const id = randomUUID();
        ids.push(id);
        const date = '2026-11-11T00:00:00.000Z';
        return db
          .prepare(
            "INSERT INTO assets(id,owner_id,checksum,object_key,filename,mime,bytes,width,height,created_at,file_created_at,file_modified_at,favorite) VALUES(?,?,?,?,?,'image/jpeg',4,1,1,?,?,?,0)",
          )
          .bind(id, u.id, id, id, 'batch-' + (at + n) + '.jpg', date, date, date);
      }),
    );
  const source = await makeAlbum(u, ids),
    target = await makeAlbum(u),
    version = (await albumSnapshot(u)).version;
  const moved = await organize(u, {
    ids,
    sourceAlbumId: source.id,
    targetAlbumId: target.id,
    mode: 'move',
    version,
  });
  assert.equal(moved.status, 200, await moved.clone().text());
  assert.equal((await moved.json()).processed, 1000);
  assert.deepEqual(await relations(source), []);
  assert.deepEqual(await relations(target), [...ids].sort());
  const trashed = await seed(u);
  await call('/api/assets', u, 'DELETE', { ids: [trashed.id] });
  const hidden = await seed(u, liveMov(pairId()), 'video/quicktime', {
    type: 'VIDEO',
    visibility: 'hidden',
  });
  for (const id of [trashed.id, hidden.id]) {
    const response = await organize(u, {
      ids: [id],
      targetAlbumId: target.id,
      mode: 'copy',
      version: (await albumSnapshot(u)).version,
    });
    assert.equal(response.status, 404);
  }
});

const archiveVersion = async (u) =>
  (await (await call(root + '/assets?view=library&limit=1', u)).json()).version;
const setArchive = async (u, ids, archived, version, headers = {}) =>
  call(
    root + '/archive',
    u,
    'PATCH',
    { ids, archived, version: version ?? (await archiveVersion(u)) },
    headers,
  );
const archiveList = async (u, view = 'archive', suffix = '') =>
  (await (await call(root + '/assets?view=' + view + '&limit=100' + suffix, u)).json()).items;

test('照片归档单张/取消保持原件、收藏和相册，时间线隐藏但搜索/选图及归档可见', async () => {
  const u = await user(true),
    a = await seed(u),
    b = await seed(u),
    album = await makeAlbum(u, [a.id]);
  await call('/api/assets/' + a.id, u, 'PUT', { isFavorite: true });
  const original = await db.prepare('SELECT * FROM assets WHERE id=?').bind(a.id).first(),
    quota = await (await call(root + '/bootstrap', u)).json();
  const response = await setArchive(u, [a.id], true);
  assert.equal(response.status, 200, await response.clone().text());
  assert.deepEqual(await response.json(), { processed: 1, changed: 1, unchanged: 0 });
  assert.deepEqual(
    (await archiveList(u)).map((p) => p.id),
    [a.id],
  );
  assert.deepEqual(
    (await archiveList(u, 'photos')).map((p) => p.id),
    [b.id],
  );
  assert.equal((await archiveList(u, 'favorites')).find((p) => p.id === a.id).isArchived, true);
  assert.equal((await archiveList(u, 'album', '&albumId=' + album.id))[0].id, a.id);
  assert.equal((await archiveList(u, 'photos', '&q=private-photo')).length, 2);
  assert.equal((await archiveList(u, 'library')).length, 2);
  const detail = await (await call('/api/assets/' + a.id, u)).json();
  assert.equal(detail.visibility, 'archive');
  assert.equal(detail.isArchived, true);
  const row = await db.prepare('SELECT * FROM assets WHERE id=?').bind(a.id).first();
  for (const key of [
    'object_key',
    'checksum',
    'bytes',
    'favorite',
    'file_created_at',
    'file_modified_at',
    'metadata',
    'live_photo_video_id',
  ])
    assert.deepEqual(row[key], original[key], key);
  assert.ok(row.sync_seq > original.sync_seq);
  assert.equal(
    (await (await call(root + '/bootstrap', u)).json()).usage.logicalBytes,
    quota.usage.logicalBytes,
  );
  assert.deepEqual(Buffer.from(await (await bucket.get(a.key)).arrayBuffer()), a.content);
  const exported = await (await call('/api/immich-cf/admin/export/page?userId=' + u.id, u)).json();
  assert.equal(exported.page.items.find((p) => p.id === a.id).archived, 1);
  const version = await archiveVersion(u),
    noop = await setArchive(u, [a.id], true, version);
  assert.deepEqual(await noop.json(), { processed: 1, changed: 0, unchanged: 1 });
  assert.equal(await archiveVersion(u), version);
  assert.equal((await setArchive(u, [a.id], false)).status, 200);
  assert.equal((await archiveList(u)).length, 0);
  assert.equal((await archiveList(u, 'photos')).length, 2);
});
test('照片归档整批字段/权限校验不部分提交，回收与隐藏动态不可归档', async () => {
  const u = await user(),
    foreign = await user(),
    a = await seed(u),
    b = await seed(foreign),
    hidden = await seed(u, liveMov(pairId()), 'video/quicktime', {
      type: 'VIDEO',
      visibility: 'hidden',
    }),
    trashed = await seed(u);
  await call('/api/assets', u, 'DELETE', { ids: [trashed.id] });
  const version = await archiveVersion(u);
  for (const [patch, status, key] of [
    [{ ids: [a.id, b.id] }, 404, 'ids'],
    [{ ids: [a.id, randomUUID()] }, 404, 'ids'],
    [{ ids: [a.id, hidden.id] }, 404, 'ids'],
    [{ ids: [a.id, trashed.id] }, 404, 'ids'],
    [{ ids: [] }, 400, 'ids'],
    [{ ids: Array(1001).fill(a.id) }, 400, 'ids'],
    [{ archived: 'true' }, 400, 'archived'],
    [{ archived: null }, 400, 'archived'],
    [{ version: 'private-submit-value' }, 400, 'version'],
    [{ unknown: true }, 400, 'unknown'],
  ]) {
    const r = await call(root + '/archive', u, 'PATCH', {
      ids: [a.id],
      archived: true,
      version,
      ...patch,
    });
    assert.equal(r.status, status);
    const error = await r.json();
    assert.equal(error.errors[0].path[0], key);
    assert.doesNotMatch(error.message, /private-submit-value/);
    assert.equal(
      (await db.prepare('SELECT archived FROM assets WHERE id=?').bind(a.id).first()).archived,
      0,
    );
  }
  assert.equal(
    (await setArchive(u, [a.id], true, version, { Origin: 'https://foreign.invalid' })).status,
    403,
  );
  assert.equal(
    (await call(root + '/archive', null, 'PATCH', { ids: [a.id], archived: true, version })).status,
    401,
  );
  const duplicate = await setArchive(u, [a.id, a.id.toUpperCase()], true);
  assert.equal((await duplicate.json()).processed, 1);
});
test('照片归档提交时会话撤销/过期/停用或版本变化，整批照片保持原状态', async () => {
  for (const action of ['revoke', 'expire', 'disable', 'stale']) {
    const u = await user(),
      a = await seed(u),
      b = await seed(u),
      album = await makeAlbum(u),
      version = await archiveVersion(u);
    const result = await setArchive(u, [a.id, b.id], true, version, {
      'x-test-album-transfer': action,
      'x-test-transfer-session': u.sessionId,
      'x-test-transfer-target': album.id,
    });
    assert.equal(result.status, action === 'stale' ? 409 : 401, action);
    assert.equal(
      (await db.prepare('SELECT SUM(archived) n FROM assets WHERE owner_id=?').bind(u.id).first())
        .n,
      0,
    );
    assert.equal((await db.prepare('SELECT COUNT(*) n FROM photo_archive_guards').first()).n, 0);
  }
});
test('照片归档中途故障回滚已更新照片、同步版本及临时守卫', async () => {
  const u = await user(),
    a = await seed(u),
    b = await seed(u),
    version = await archiveVersion(u);
  const before = (
    await db.prepare('SELECT * FROM assets WHERE owner_id=? ORDER BY id').bind(u.id).all()
  ).results;
  await db
    .prepare(
      `CREATE TRIGGER test_archive_rollback AFTER UPDATE OF archived ON assets WHEN NEW.owner_id='${u.id}' AND (SELECT SUM(archived) FROM assets WHERE owner_id=NEW.owner_id)=2 BEGIN SELECT RAISE(ABORT,'TEST_ARCHIVE_ROLLBACK'); END`,
    )
    .run();
  try {
    assert.equal((await setArchive(u, [a.id, b.id], true, version)).status, 503);
  } finally {
    await db.prepare('DROP TRIGGER test_archive_rollback').run();
  }
  assert.deepEqual(
    (await db.prepare('SELECT * FROM assets WHERE owner_id=? ORDER BY id').bind(u.id).all())
      .results,
    before,
  );
  assert.equal(await archiveVersion(u), version);
  assert.equal((await db.prepare('SELECT COUNT(*) n FROM photo_archive_guards').first()).n, 0);
});
test('照片归档1001张合成图库的1000张整批、日期定位、双向排序、分页去重及版本/账号隔离', async () => {
  const u = await user(),
    foreign = await user(),
    ids = [];
  for (let at = 0; at < 1001; at += 50)
    await db.batch(
      Array.from({ length: Math.min(50, 1001 - at) }, (_, n) => {
        const id = randomUUID();
        ids.push(id);
        const date = new Date(
          Date.UTC(2020 + Math.floor((at + n) / 365), Math.floor((at + n) / 30) % 12, 1),
        ).toISOString();
        return db
          .prepare(
            "INSERT INTO assets(id,owner_id,checksum,object_key,filename,mime,bytes,width,height,created_at,file_created_at,file_modified_at,favorite) VALUES(?,?,?,?,?,'image/jpeg',4,1,1,?,?,?,?)",
          )
          .bind(
            id,
            u.id,
            id,
            id,
            'archive-test-' + (at + n) + '.jpg',
            date,
            date,
            date,
            (at + n) % 2,
          );
      }),
    );
  assert.equal((await setArchive(u, ids.slice(0, 1000), true)).status, 200);
  assert.equal((await archiveList(u, 'photos')).length, 1);
  const total = [];
  let cursor;
  let first;
  do {
    const r = await call(
      root +
        '/assets?view=archive&limit=60' +
        (cursor ? '&cursor=' + encodeURIComponent(cursor) : ''),
      u,
    );
    assert.equal(r.status, 200);
    const page = await r.json();
    first ??= page;
    total.push(...page.items);
    cursor = page.nextCursor;
  } while (cursor);
  assert.equal(total.length, 1000);
  assert.equal(new Set(total.map((p) => p.id)).size, 1000);
  assert.ok(total.every((p) => p.isArchived && p.visibility === 'archive'));
  assert.equal(
    (await call(root + '/assets?view=photos&cursor=' + encodeURIComponent(first.nextCursor), u))
      .status,
    400,
  );
  assert.equal(
    (
      await call(
        root + '/assets?view=archive&cursor=' + encodeURIComponent(first.nextCursor),
        foreign,
      )
    ).status,
    400,
  );
  const overview = await (
    await call(root + '/timeline?view=archive&timeZone=Asia%2FShanghai', u)
  ).json();
  assert.equal(
    overview.months.reduce((n, m) => n + m.count, 0),
    1000,
  );
  const month = overview.months[Math.floor(overview.months.length / 2)];
  const sought = await (
    await call(
      root +
        '/assets?view=archive&anchorId=' +
        month.anchorId +
        '&anchorTime=' +
        encodeURIComponent(month.anchorTime),
      u,
    )
  ).json();
  assert.equal(sought.items[0].id, month.anchorId);
  assert.ok(sought.previousCursor && sought.nextCursor);
  const asc = await archiveList(u, 'archive', '&order=oldest');
  assert.equal(asc[0].id, total.at(-1).id);
  assert.equal((await archiveList(u, 'archive', '&q=archive-test-1000')).length, 0);
  assert.ok((await archiveList(u, 'archive', '&type=jpeg')).length > 0);
  assert.equal((await setArchive(u, [ids[0]], false)).status, 200);
  assert.equal(
    (await call(root + '/assets?view=archive&cursor=' + encodeURIComponent(first.nextCursor), u))
      .status,
    409,
  );
  assert.equal((await setArchive(u, ids.slice(0, 1000), false)).status, 200);
  assert.equal((await archiveList(u)).length, 0);
  assert.equal(
    (await (await call(root + '/timeline?view=photos&timeZone=UTC', u)).json()).months.reduce(
      (n, m) => n + m.count,
      0,
    ),
    1001,
  );
});
test('照片归档保持 Live Photo 配对、分享下载及相册整理，删除恢复后仍为归档', async () => {
  const u = await user(),
    pair = pairId(),
    motion = await seed(u, liveMov(pair), 'video/quicktime', {
      pair,
      type: 'VIDEO',
      visibility: 'hidden',
    }),
    photo = await seed(u, liveHeic(pair), 'image/heic', { pair, video: motion.id }),
    album = await makeAlbum(u, [photo.id]);
  const link = await (
    await call(shares, u, 'POST', { albumId: album.id, days: 1, allowDownload: true })
  ).json();
  assert.equal((await setArchive(u, [photo.id], true)).status, 200);
  assert.equal(
    (await db.prepare('SELECT archived FROM assets WHERE id=?').bind(motion.id).first()).archived,
    0,
  );
  assert.equal((await archiveList(u, 'archive', '&type=live')).length, 1);
  const header = { Authorization: 'Share ' + link.path.split('#')[1] };
  assert.equal(
    (await (await call(shared, null, 'GET', undefined, header)).json()).items[0].id,
    photo.id,
  );
  for (const [id, component, content] of [
    [photo.id, 'photo', photo.content],
    [photo.id, 'motion', motion.content],
  ]) {
    const r = await call(root + '/assets/' + id + '/download?component=' + component, u);
    assert.deepEqual(Buffer.from(await r.arrayBuffer()), content);
  }
  const zip = await prepareZip(u, { albumId: album.id });
  assert.equal(zip.status, 200);
  assert.equal((await zip.json()).files, 2);
  const target = await makeAlbum(u);
  const copied = await organize(u, {
    ids: [photo.id],
    targetAlbumId: target.id,
    sourceAlbumId: album.id,
    mode: 'copy',
    version: await archiveVersion(u),
  });
  assert.equal(copied.status, 200);
  await call('/api/assets', u, 'DELETE', { ids: [photo.id] });
  assert.equal((await archiveList(u)).length, 0);
  assert.equal((await archiveList(u, 'trash'))[0].isArchived, true);
  await call('/api/trash/restore/assets', u, 'POST', { ids: [photo.id] });
  assert.equal((await archiveList(u)).length, 1);
  assert.equal((await archiveList(u, 'photos')).length, 0);
  assert.equal((await archiveList(u, 'album', '&albumId=' + album.id)).length, 1);
  assert.deepEqual(Buffer.from(await (await bucket.get(motion.key)).arrayBuffer()), motion.content);
});
test('照片归档按冻结可见性字段兼容官方单张/批量写入、统计及初始/增量 Sync', async () => {
  const u = await user(),
    a = await seed(u),
    b = await seed(u),
    album = await makeAlbum(u, [a.id, b.id]);
  const stream = async (reset = false) => {
    const r = await call('/api/sync/stream', u, 'POST', {
      types: ['AssetsV2', 'AlbumAssetsV2'],
      reset,
    });
    assert.equal(r.status, 200);
    const events = (await r.text()).trim().split('\n').map(JSON.parse);
    assert.equal(events.at(-1).type, 'SyncCompleteV1');
    return events;
  };
  const first = await stream(true);
  await call('/api/sync/ack', u, 'POST', { acks: first.map((e) => e.ack) });
  const saved = await call('/api/assets/' + a.id, u, 'PUT', {
    visibility: 'archive',
    isFavorite: true,
  });
  assert.equal(saved.status, 200);
  const detail = await saved.json();
  assert.equal(detail.isArchived, true);
  assert.equal(detail.visibility, 'archive');
  assert.equal(detail.isFavorite, true);
  const delta = await stream();
  assert.ok(
    delta.some(
      (e) => e.type === 'AssetV2' && e.data.id === a.id && e.data.visibility === 'archive',
    ),
  );
  assert.ok(
    delta.some(
      (e) =>
        e.type === 'AlbumAssetUpdateV2' && e.data.id === a.id && e.data.visibility === 'archive',
    ),
  );
  assert.equal(
    (await (await call('/api/assets/statistics?visibility=archive', u)).json()).total,
    1,
  );
  assert.equal((await (await call('/api/assets/statistics', u)).json()).total, 1);
  assert.equal((await (await call('/api/assets/statistics?isFavorite=true', u)).json()).total, 1);
  assert.equal(
    (await call('/api/assets', u, 'PUT', { ids: [a.id, b.id], visibility: 'archive' })).status,
    204,
  );
  for (const visibility of ['hidden', 'locked', {}, [], null, 42]) {
    const invalid = await call('/api/assets/' + a.id, u, 'PUT', { visibility });
    assert.equal(invalid.status, 400);
    assert.equal((await invalid.json()).errors[0].path[0], 'visibility');
  }
  assert.equal(
    (await call('/api/assets', u, 'PUT', { ids: [a.id, b.id], visibility: 'timeline' })).status,
    204,
  );
  assert.equal((await archiveList(u)).length, 0);
  assert.equal((await archiveList(u, 'album', '&albumId=' + album.id)).length, 2);
});

const inspectLabels = async (u, ids) =>
  await (await call(root + '/labels/inspect', u, 'POST', { ids })).json();
const writeLabels = async (u, ids, changes, version, headers = {}) =>
  call(
    root + '/labels',
    u,
    'PATCH',
    { ids, ...changes, version: version ?? (await inspectLabels(u, ids)).version },
    headers,
  );
const taggedPhotos = async (u, params) =>
  await (await call(root + '/assets?view=library&' + params, u)).json();
test('照片标签评分单张保存、标签规范去重、组合筛选与导出，原件及其他资料保持', async () => {
  const u = await user(true),
    a = await seed(u),
    before = await db.prepare('SELECT * FROM assets WHERE id=?').bind(a.id).first();
  const response = await writeLabels(u, [a.id], {
    tagAction: 'replace',
    tags: [' 旅行 ', 'Ｔｒａｖｅｌ', 'travel', '家庭'],
    rating: 4,
  });
  assert.equal(response.status, 200, await response.clone().text());
  const item = (await taggedPhotos(u, 'tag=TRAVEL&rating=gte3')).items[0];
  assert.equal(item.id, a.id);
  assert.deepEqual(item.tags, ['Travel', '家庭', '旅行']);
  assert.equal(item.rating, 4);
  assert.equal(
    (await taggedPhotos(u, 'tag=' + encodeURIComponent('旅行') + '&rating=4')).items.length,
    1,
  );
  assert.equal((await taggedPhotos(u, 'rating=none')).items.length, 0);
  const current = await db.prepare('SELECT * FROM assets WHERE id=?').bind(a.id).first();
  for (const field of [
    'object_key',
    'checksum',
    'bytes',
    'file_created_at',
    'file_modified_at',
    'metadata',
    'photo_metadata',
    'archived',
    'favorite',
  ])
    assert.deepEqual(current[field], before[field], field);
  assert.deepEqual(Buffer.from(await (await bucket.get(a.key)).arrayBuffer()), a.content);
  const exported = await (await call('/api/immich-cf/admin/export/page?userId=' + u.id, u)).json();
  assert.equal(exported.page.items[0].rating, 4);
  assert.deepEqual(JSON.parse(exported.page.items[0].tags), item.tags);
  const snapshot = await inspectLabels(u, [a.id]);
  assert.deepEqual(snapshot.commonTags, item.tags);
  assert.deepEqual(snapshot.partialTags, []);
  assert.equal(snapshot.rating, 4);
  const noop = await writeLabels(
    u,
    [a.id],
    { tagAction: 'add', tags: ['travel'], rating: 4 },
    snapshot.version,
  );
  assert.equal((await noop.json()).changed, 0);
  assert.equal((await inspectLabels(u, [a.id])).version, snapshot.version);
});
test('批量标签按所选照片统计部分覆盖，补齐只改缺失项并保留其他标签和评分', async () => {
  const u = await user(),
    a = await seed(u),
    b = await seed(u),
    c = await seed(u),
    other = await seed(u),
    ids = [a.id, b.id, c.id];
  await writeLabels(u, [a.id], {
    tagAction: 'add',
    tags: ['共有', 'Ｔｒａｖｅｌ', '海边'],
    rating: 5,
  });
  await writeLabels(u, [b.id], { tagAction: 'add', tags: ['共有', 'travel'], rating: 3 });
  await writeLabels(u, [c.id], { tagAction: 'add', tags: ['共有'] });
  await writeLabels(u, [other.id], { tagAction: 'add', tags: ['travel', '未选标签'] });
  const before = await inspectLabels(u, [...ids, a.id]);
  assert.equal(before.count, 3);
  assert.deepEqual(before.commonTags, ['共有']);
  assert.deepEqual(
    before.partialTags.map(({ name, count }) => [name.toLowerCase(), count]),
    [
      ['travel', 2],
      ['海边', 1],
    ],
  );
  assert.equal(before.ratingMixed, true);
  const fill = { tagAction: 'add', tags: [before.partialTags[0].name] };
  const saved = await writeLabels(u, ids, fill, before.version);
  assert.deepEqual(await saved.json(), { processed: 3, changed: 1, unchanged: 2 });
  const after = await inspectLabels(u, ids);
  assert.deepEqual(
    after.commonTags.map((tag) => tag.toLowerCase()),
    ['travel', '共有'],
  );
  assert.deepEqual(after.partialTags, [{ name: '海边', count: 1 }]);
  assert.equal((await writeLabels(u, ids, fill, before.version)).status, 409);
  const photos = (await taggedPhotos(u, 'tag=travel')).items;
  assert.deepEqual(photos.find((p) => p.id === a.id).tags, ['Travel', '共有', '海边']);
  assert.deepEqual(photos.find((p) => p.id === b.id).tags, ['travel', '共有']);
  assert.deepEqual(
    ids.map((id) => photos.find((p) => p.id === id).rating),
    [5, 3, null],
  );
});
test('照片标签评分批量追加/移除/替换/清空与不修改评分，超限整批拒绝', async () => {
  const u = await user(),
    a = await seed(u),
    b = await seed(u);
  await writeLabels(u, [a.id], { tagAction: 'replace', tags: ['A', '共有'], rating: 2 });
  await writeLabels(u, [b.id], { tagAction: 'replace', tags: ['B', '共有'], rating: 5 });
  let summary = await inspectLabels(u, [a.id, b.id]);
  assert.deepEqual(summary.commonTags, ['共有']);
  assert.equal(summary.ratingMixed, true);
  assert.equal(
    (await writeLabels(u, [a.id, b.id], { tagAction: 'add', tags: ['新标签'] })).status,
    200,
  );
  let list = (await taggedPhotos(u, 'tag=' + encodeURIComponent('新标签'))).items;
  assert.equal(list.length, 2);
  assert.equal(list.find((p) => p.id === a.id).rating, 2);
  assert.equal(list.find((p) => p.id === b.id).rating, 5);
  await writeLabels(u, [a.id, b.id], { tagAction: 'remove', tags: ['共有'] });
  assert.equal((await taggedPhotos(u, 'tag=' + encodeURIComponent('共有'))).items.length, 0);
  await writeLabels(u, [a.id, b.id], { tagAction: 'replace', tags: ['统一'], rating: 3 });
  summary = await inspectLabels(u, [a.id, b.id]);
  assert.equal(summary.ratingMixed, false);
  assert.equal(summary.rating, 3);
  assert.deepEqual(summary.commonTags, ['统一']);
  await writeLabels(u, [a.id], {
    tagAction: 'replace',
    tags: Array.from({ length: 20 }, (_, n) => '标签' + n),
  });
  const before = await inspectLabels(u, [a.id, b.id]),
    failed = await writeLabels(u, [a.id, b.id], {
      tagAction: 'add',
      tags: ['超过上限'],
      rating: 5,
    });
  assert.equal(failed.status, 400);
  assert.match((await failed.json()).message, /20/);
  assert.equal((await inspectLabels(u, [a.id, b.id])).version, before.version);
  assert.equal(
    (await writeLabels(u, [a.id, b.id], { tagAction: 'clear', rating: null })).status,
    200,
  );
  assert.deepEqual((await inspectLabels(u, [a.id, b.id])).commonTags, []);
  assert.equal((await inspectLabels(u, [a.id, b.id])).rating, null);
});
test('照片标签评分字段错误、字面特殊标签和跨账号/跨站/回收/隐藏组件隔离', async () => {
  const u = await user(),
    other = await user(),
    a = await seed(u),
    foreign = await seed(other),
    trash = await seed(u),
    hidden = await seed(u, liveMov(pairId()), 'video/quicktime', {
      type: 'VIDEO',
      visibility: 'hidden',
    });
  await call('/api/assets', u, 'DELETE', { ids: [trash.id] });
  const version = (await inspectLabels(u, [a.id])).version;
  for (const [patch, key, status] of [
    [{ rating: 0 }, 'rating', 400],
    [{ rating: '5' }, 'rating', 400],
    [{ rating: 6 }, 'rating', 400],
    [{ tags: ['x'] }, 'tagAction', 400],
    [{ tagAction: 'unknown' }, 'tagAction', 400],
    [{ tagAction: 'add', tags: [] }, 'tags', 400],
    [{ tagAction: 'replace', tags: ['秘密输入'.repeat(10)] }, 'tags', 400],
    [{ tagAction: 'clear', tags: ['x'] }, 'tags', 400],
    [{ tagAction: 'replace', tags: null }, 'tags', 400],
    [{ ids: Array(1001).fill(a.id) }, 'ids', 400],
    [{ ids: [a.id, foreign.id] }, 'ids', 404],
    [{ ids: [a.id, trash.id] }, 'ids', 404],
    [{ ids: [a.id, hidden.id] }, 'ids', 404],
  ]) {
    const r = await call(root + '/labels', u, 'PATCH', {
      ids: [a.id],
      rating: 4,
      version,
      ...patch,
    });
    assert.equal(r.status, status);
    const error = await r.json();
    assert.equal(error.errors[0].path[0], key);
    assert.doesNotMatch(error.message, /秘密输入/);
  }
  assert.equal(
    (
      await call(
        root + '/labels',
        u,
        'PATCH',
        { ids: [a.id], rating: 4, version },
        { Origin: 'https://foreign.invalid' },
      )
    ).status,
    403,
  );
  assert.equal((await call(root + '/labels/inspect', null, 'POST', { ids: [a.id] })).status, 401);
  for (const id of [foreign.id, trash.id, hidden.id]) {
    const response = await call(root + '/labels/inspect', u, 'POST', { ids: [a.id, id] });
    assert.equal(response.status, 404);
    assert.equal('partialTags' in (await response.json()), false);
  }
  await writeLabels(u, [a.id], {
    tagAction: 'add',
    tags: ['100%_literal', "O'Brien/标签", '😀'.repeat(32)],
  });
  assert.equal(
    (await taggedPhotos(u, 'tag=' + encodeURIComponent('100%_literal'))).items.length,
    1,
  );
  assert.equal((await taggedPhotos(u, 'tag=' + encodeURIComponent('100%'))).items.length, 0);
  assert.equal(
    (await (await call(root + '/tags?q=' + encodeURIComponent('%_'), u)).json()).items.length,
    1,
  );
  for (const [query, key] of [
    ['tag=x&tag=y', 'tag'],
    ['rating=0', 'rating'],
    ['rating=gte6', 'rating'],
    ['tag=' + encodeURIComponent('😀'.repeat(33)), 'tag'],
  ]) {
    const r = await call(root + '/assets?' + query, u);
    assert.equal(r.status, 400);
    assert.equal((await r.json()).errors[0].path[0], key);
  }
  assert.equal((await (await call(root + '/tags', other)).json()).items.length, 0);
});
test('照片标签评分在提交前撤销/过期/停用/版本变化时保持全部原状态', async () => {
  for (const action of ['revoke', 'expire', 'disable', 'stale']) {
    const u = await user(),
      a = await seed(u),
      b = await seed(u),
      album = await makeAlbum(u),
      version = (await inspectLabels(u, [a.id, b.id])).version;
    const r = await writeLabels(
      u,
      [a.id, b.id],
      { tagAction: 'add', tags: ['待保存'], rating: 5 },
      version,
      {
        'x-test-label-commit': action,
        'x-test-transfer-session': u.sessionId,
        'x-test-transfer-target': album.id,
      },
    );
    assert.equal(r.status, action === 'stale' ? 409 : 401, action);
    const rows = (
      await db.prepare('SELECT tags,rating FROM assets WHERE owner_id=?').bind(u.id).all()
    ).results;
    assert.ok(rows.every((p) => p.tags === '[]' && p.rating === null));
    assert.equal((await db.prepare('SELECT COUNT(*) n FROM photo_label_guards').first()).n, 0);
  }
});
test('照片标签评分中途失败回滚资产、标签索引与同步版本', async () => {
  const u = await user(),
    a = await seed(u),
    b = await seed(u),
    before = await inspectLabels(u, [a.id, b.id]);
  await db
    .prepare(
      `CREATE TRIGGER test_labels_failure AFTER UPDATE OF rating ON assets WHEN NEW.owner_id='${u.id}' AND (SELECT COUNT(*) FROM assets WHERE owner_id=NEW.owner_id AND rating=5)=2 BEGIN SELECT RAISE(ABORT,'TEST_LABELS_FAILURE'); END`,
    )
    .run();
  try {
    assert.equal(
      (
        await writeLabels(
          u,
          [a.id, b.id],
          { tagAction: 'add', tags: ['应回滚'], rating: 5 },
          before.version,
        )
      ).status,
      503,
    );
  } finally {
    await db.prepare('DROP TRIGGER test_labels_failure').run();
  }
  assert.equal((await inspectLabels(u, [a.id, b.id])).version, before.version);
  assert.equal(
    (await db.prepare('SELECT COUNT(*) n FROM photo_tag_index WHERE owner_id=?').bind(u.id).first())
      .n,
    0,
  );
  assert.ok(
    (
      await db
        .prepare('SELECT tags,rating,rating_touched FROM assets WHERE owner_id=?')
        .bind(u.id)
        .all()
    ).results.every((p) => p.tags === '[]' && p.rating === null && p.rating_touched === 0),
  );
});
test('照片标签评分1001张图库的1000项批量、组合筛选、月份与分页游标绑定', async () => {
  const u = await user(),
    other = await user(),
    ids = [];
  for (let at = 0; at < 1001; at += 50)
    await db.batch(
      Array.from({ length: Math.min(50, 1001 - at) }, (_, n) => {
        const id = randomUUID();
        ids.push(id);
        const date = new Date(
          Date.UTC(2020 + Math.floor((at + n) / 360), Math.floor((at + n) / 30) % 12, 1),
        ).toISOString();
        return db
          .prepare(
            "INSERT INTO assets(id,owner_id,checksum,object_key,filename,mime,bytes,width,height,created_at,file_created_at,file_modified_at,favorite) VALUES(?,?,?,?,?,'image/jpeg',4,1,1,?,?,?,?)",
          )
          .bind(
            id,
            u.id,
            id,
            id,
            'labels-demo-' + (at + n) + '.jpg',
            date,
            date,
            date,
            (at + n) % 2,
          );
      }),
    );
  assert.equal(
    (
      await writeLabels(u, ids.slice(0, 1000), {
        tagAction: 'replace',
        tags: ['全部批量', '旅行'],
        rating: 4,
      })
    ).status,
    200,
  );
  await setArchive(u, ids.slice(0, 2), true);
  await makeAlbum(u, ids.slice(0, 50), '标签范围');
  const query = 'tag=' + encodeURIComponent('旅行') + '&rating=gte4',
    all = [];
  let cursor, first;
  do {
    const r = await call(
      root + '/assets?limit=60&' + query + (cursor ? '&cursor=' + encodeURIComponent(cursor) : ''),
      u,
    );
    assert.equal(r.status, 200);
    const page = await r.json();
    first ??= page;
    all.push(...page.items);
    cursor = page.nextCursor;
  } while (cursor);
  assert.equal(all.length, 1000);
  assert.equal(new Set(all.map((p) => p.id)).size, 1000);
  assert.equal((await taggedPhotos(u, 'rating=none')).items.length, 1);
  const months = await (
    await call(root + '/timeline?' + query + '&timeZone=Asia%2FShanghai', u)
  ).json();
  assert.equal(
    months.months.reduce((n, m) => n + m.count, 0),
    1000,
  );
  assert.equal((await archiveList(u, 'archive', '&' + query)).length, 2);
  const favorites = await archiveList(u, 'favorites', '&' + query);
  assert.ok(favorites.every((p) => p.isFavorite && p.rating === 4));
  assert.equal(
    (
      await call(
        root + '/assets?' + query + '&cursor=' + encodeURIComponent(first.nextCursor),
        other,
      )
    ).status,
    400,
  );
  assert.equal(
    (
      await call(
        root +
          '/assets?tag=' +
          encodeURIComponent('旅行') +
          '&rating=5&cursor=' +
          encodeURIComponent(first.nextCursor),
        u,
      )
    ).status,
    400,
  );
  const pivot = months.months[Math.floor(months.months.length / 2)];
  assert.equal(
    (
      await (
        await call(
          root +
            '/assets?' +
            query +
            '&anchorId=' +
            pivot.anchorId +
            '&anchorTime=' +
            encodeURIComponent(pivot.anchorTime),
          u,
        )
      ).json()
    ).items[0].id,
    pivot.anchorId,
  );
  await writeLabels(u, [ids[0]], { rating: 5 });
  assert.equal(
    (await call(root + '/assets?' + query + '&cursor=' + encodeURIComponent(first.nextCursor), u))
      .status,
    409,
  );
  assert.equal(
    (await writeLabels(u, ids.slice(0, 1000), { tagAction: 'clear', rating: null })).status,
    200,
  );
  assert.equal((await taggedPhotos(u, 'tag=' + encodeURIComponent('旅行'))).items.length, 0);
});
test('照片标签评分目录有界且归属隔离，评分及清除传递到初始/增量和相册 EXIF Sync', async () => {
  const u = await user(),
    a = await seed(u);
  await makeAlbum(u, [a.id]);
  const stream = async (reset = false) => {
    const r = await call('/api/sync/stream', u, 'POST', {
      types: ['AssetsV2', 'AssetExifsV1', 'AlbumAssetsV2', 'AlbumAssetExifsV1'],
      reset,
    });
    assert.equal(r.status, 200);
    const events = (await r.text()).trim().split('\n').map(JSON.parse);
    assert.equal(events.at(-1).type, 'SyncCompleteV1');
    return events;
  };
  const initial = await stream(true);
  await call('/api/sync/ack', u, 'POST', { acks: initial.map((e) => e.ack) });
  await writeLabels(u, [a.id], { rating: 4 });
  let delta = await stream();
  assert.ok(
    delta.some((e) => e.type === 'AssetExifV1' && e.data.assetId === a.id && e.data.rating === 4),
  );
  assert.ok(
    delta.some(
      (e) => e.type === 'AlbumAssetExifUpdateV1' && e.data.assetId === a.id && e.data.rating === 4,
    ),
  );
  await call('/api/sync/ack', u, 'POST', { acks: delta.map((e) => e.ack) });
  await writeLabels(u, [a.id], { rating: null });
  delta = await stream();
  assert.ok(
    delta.some(
      (e) => e.type === 'AssetExifV1' && e.data.assetId === a.id && e.data.rating === null,
    ),
  );
  assert.equal((await (await call('/api/assets/' + a.id, u)).json()).exifInfo.rating, null);
  for (let n = 0; n < 61; n++) {
    const p = await seed(u);
    await db
      .prepare('UPDATE assets SET tags=? WHERE id=?')
      .bind(JSON.stringify(['目录' + String(n).padStart(2, '0')]), p.id)
      .run();
  }
  const tags = await (await call(root + '/tags', u)).json();
  assert.equal(tags.items.length, 50);
  assert.equal(tags.hasMore, true);
  assert.equal(
    (await (await call(root + '/tags?q=' + encodeURIComponent('目录00'), u)).json()).items.length,
    1,
  );
});
test('照片标签评分保留归档/Live Photo/相册/分享，删除恢复保持标签，永久删除清理索引', async () => {
  const u = await user(),
    pair = pairId(),
    motion = await seed(u, liveMov(pair), 'video/quicktime', {
      pair,
      type: 'VIDEO',
      visibility: 'hidden',
    }),
    photo = await seed(u, liveHeic(pair), 'image/heic', { pair, video: motion.id }),
    album = await makeAlbum(u, [photo.id]);
  await setArchive(u, [photo.id], true);
  const share = await (
    await call(shares, u, 'POST', { albumId: album.id, days: 1, allowDownload: true })
  ).json();
  await writeLabels(u, [photo.id], { tagAction: 'add', tags: ['动态回忆'], rating: 5 });
  assert.equal(
    (await archiveList(u, 'archive', '&tag=' + encodeURIComponent('动态回忆') + '&rating=5'))
      .length,
    1,
  );
  assert.equal(
    (await db.prepare('SELECT tags,rating FROM assets WHERE id=?').bind(motion.id).first()).tags,
    '[]',
  );
  assert.equal(
    (
      await archiveList(
        u,
        'album',
        '&albumId=' + album.id + '&tag=' + encodeURIComponent('动态回忆'),
      )
    ).length,
    1,
  );
  const header = { Authorization: 'Share ' + share.path.split('#')[1] },
    guest = await (await call(shared, null, 'GET', undefined, header)).json();
  assert.equal(guest.items[0].id, photo.id);
  assert.doesNotMatch(JSON.stringify(guest), /动态回忆|rating/);
  await call('/api/assets', u, 'DELETE', { ids: [photo.id] });
  assert.equal(
    (await archiveList(u, 'trash', '&tag=' + encodeURIComponent('动态回忆') + '&rating=5')).length,
    1,
  );
  await call('/api/trash/restore/assets', u, 'POST', { ids: [photo.id] });
  assert.equal(
    (await archiveList(u, 'archive', '&tag=' + encodeURIComponent('动态回忆'))).length,
    1,
  );
  for (const p of [photo, motion])
    assert.deepEqual(Buffer.from(await (await bucket.get(p.key)).arrayBuffer()), p.content);
  assert.equal(
    // Wait for purge work before the separate local D1 client reads its index.
    (
      await call(
        '/api/assets',
        u,
        'DELETE',
        { ids: [photo.id], force: true },
        { 'x-test-sync-preview': '1' },
      )
    ).status,
    204,
  );
  assert.equal(
    (
      await db
        .prepare('SELECT COUNT(*) n FROM photo_tag_index WHERE asset_id=?')
        .bind(photo.id)
        .first()
    ).n,
    0,
  );
});
