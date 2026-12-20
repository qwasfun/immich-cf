import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { renderToStaticMarkup } from 'react-dom/server';

const require = createRequire(import.meta.url);
const { build } = createRequire(require.resolve('wrangler'))('esbuild');
const bundle = await build({
  stdin: {
    resolveDir: process.cwd(),
    contents: `
      export { AppLink, CoverLink } from './web/src/AppLink';
      export { PreviewError } from './web/src/ui';
      export { mapAreaPath } from './web/src/map-state';
    `,
  },
  bundle: true,
  write: false,
  format: 'esm',
  platform: 'node',
  jsx: 'automatic',
});
const { AppLink, CoverLink, PreviewError, mapAreaPath } = await import(
  'data:text/javascript;base64,' + Buffer.from(bundle.outputFiles[0].text).toString('base64')
);

test('站内链接保留真实地址，普通点击和键盘激活只触发一次单页导航', () => {
  const href = '/memories/2024-02-29/2020';
  const paths = [];
  const link = AppLink({ href, navigate: (path) => paths.push(path), children: '2020 年' });
  assert.equal(link.type, 'a');
  assert.equal(link.props.href, href);
  for (const detail of [1, 0]) {
    const click = new Event('click', { cancelable: true });
    link.props.onClick(Object.assign(click, { button: 0, detail }));
    assert.equal(click.defaultPrevented, true);
  }
  assert.deepEqual(paths, [href, href]);
});

test('修饰键、非主键和已取消的点击交给浏览器或原处理程序', () => {
  const link = AppLink({ href: '/albums', navigate: assert.fail, children: '相册' });
  for (const overrides of [
    { metaKey: true },
    { ctrlKey: true },
    { shiftKey: true },
    { altKey: true },
    { button: 1 },
    { button: 2 },
    { defaultPrevented: true },
  ]) {
    link.props.onClick({ button: 0, preventDefault: assert.fail, ...overrides });
  }
});

test('日期越界时不生成可粘贴的无效链接，也不会提交所在表单', () => {
  const inactive = AppLink({ href: null, navigate: assert.fail, children: '后一天' });
  assert.equal(inactive.type, 'button');
  assert.equal(inactive.props.type, 'button');
  assert.equal(inactive.props.disabled, true);
  assert.equal(inactive.props.href, undefined);
  assert.equal(inactive.props.onClick, undefined);
});

test('相册与回忆封面加载失败后，重试按钮在链接外，可单独重试', () => {
  for (const [className, href] of [
    ['album-cover', '/albums/one'],
    ['memory-card', '/memories/2024-02-29/2020'],
  ]) {
    let retries = 0;
    const error = PreviewError({ error: '加载失败', large: false, retry: () => retries++ });
    const cover = CoverLink({
      className,
      href,
      label: '打开封面',
      navigate: assert.fail,
      children: error,
    });
    const html = renderToStaticMarkup(cover);
    assert.match(html, /<button type="button">重试预览<\/button>/);
    assert.match(html, /<a [^>]*>.*打开封面.*<\/a>/);
    assert.doesNotMatch(html, /<a [^>]*>.*<button/);
    const button = error.props.children.find((child) => child.type === 'button');
    button.props.onClick(new Event('click'));
    assert.equal(retries, 1);
  }
});

test('地图视口和选中位置的链接保留范围、相册及跨日界线边界，修饰键不跳转当前页', () => {
  const albumId = 'e25f211c-dc0c-40ed-ad40-2ddbaee480a1';
  for (const [mapView, bounds, expected] of [
    [
      'favorites',
      { south: -15, west: 175, north: 20, east: -170 },
      '/map/favorites/-15%2C175%2C20%2C-170',
    ],
    ['album', { south: 0, west: 0, north: 0, east: 0 }, `/map/album/${albumId}/0%2C0%2C0%2C0`],
  ]) {
    const paths = [];
    const link = AppLink({
      href: mapAreaPath({ mapView, albumId }, bounds),
      navigate: (path) => paths.push(path),
      children: '浏览照片',
    });
    assert.equal(link.type, 'a');
    assert.equal(link.props.href, expected);
    link.props.onClick({ button: 0, ctrlKey: true, preventDefault: assert.fail });
    link.props.onClick({ button: 1, preventDefault: assert.fail });
    assert.deepEqual(paths, []);
    link.props.onClick({ button: 0, preventDefault() {} });
    assert.deepEqual(paths, [expected]);
  }
});
