import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { build } = createRequire(require.resolve('wrangler'))('esbuild');
const bundle = await build({
  entryPoints: ['web/src/AppLink.tsx'],
  bundle: true,
  write: false,
  format: 'esm',
  platform: 'node',
  jsx: 'automatic',
});
const { AppLink } = await import(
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
