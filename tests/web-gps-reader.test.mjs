import { test } from 'node:test';
import assert from 'node:assert/strict';
import { gpsReaderRequests } from '../web/src/gps-reader-requests.ts';

function reader() {
  const view = { loading: false, error: '', job: null, plan: null };
  const requests = gpsReaderRequests({
    setJob: (job) => (view.job = job),
    setPlan: (plan) => (view.plan = plan),
    setError: (message) => (view.error = message),
    setLoading: (loading) => (view.loading = loading),
  });
  return { view, requests };
}

const failed = { state: 'complete', succeeded: 0, failed: 1 };
const missing = { scope: 'mapView=library&hasCoordinates=false', count: 1 };

test('切换 GPS 范围后，迟到的预览和旧任务快照不会覆盖重试结果', async () => {
  const { view, requests } = reader();
  const preview = Promise.withResolvers();
  const load = requests.load(Promise.resolve(failed), preview.promise);
  await Promise.resolve();
  assert.equal(view.loading, true);

  requests.beginCommand();
  assert.equal(view.loading, false);
  view.job = { state: 'complete', succeeded: 1, failed: 0 };
  await requests.refreshPlan(Promise.resolve({ ...missing, count: 0 }));
  preview.resolve(missing);
  await load;

  assert.deepEqual(view.job, { state: 'complete', succeeded: 1, failed: 0 });
  assert.equal(view.plan.count, 0);
});

test('上次完成时发起的后台预览在重试期间返回，不能恢复新任务入口', async () => {
  const { view, requests } = reader();
  const preview = Promise.withResolvers();
  const pending = requests.refreshPlan(preview.promise);
  requests.beginCommand();
  preview.resolve(missing);
  await pending;
  assert.equal(view.plan, null);
});

test('连续刷新时旧请求不能提前结束加载，最新预览失败仍保留任务供重试', async () => {
  const { view, requests } = reader();
  const preview = Promise.withResolvers();
  const old = requests.load(Promise.resolve(null), Promise.resolve(missing));
  const latest = requests.load(Promise.resolve(failed), preview.promise);
  await old;
  assert.equal(view.loading, true);
  assert.equal(view.plan, null);
  preview.reject(Error('请缩小范围'));
  await latest;
  assert.equal(view.loading, false);
  assert.equal(view.error, '请缩小范围');
  assert.equal(view.job, failed);
  assert.equal(view.plan, null);
});
