import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFile } from 'node:fs/promises';

const metadata = await readFile('migrations/0001_project_metadata.sql', 'utf8');
const identity = await readFile('migrations/0002_p1_identity.sql', 'utf8');
const setup = await readFile('migrations/0040_instance_setup.sql', 'utf8');
const account =
  "INSERT INTO users VALUES ('owner','owner@example.invalid','owner','hash','date','version',0)";
const complete = (db) =>
  db.prepare("SELECT value FROM project_metadata WHERE key='setup_complete'").get()?.value;

test('空库在首次成功创建账号时完成初始化，回滚、停用和移除账号不会误报', (t) => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(metadata + identity + setup);
  assert.equal(complete(db), undefined);
  db.exec('BEGIN;' + account + '; ROLLBACK;');
  assert.equal(complete(db), undefined);
  db.exec(account);
  assert.equal(complete(db), '1');
  db.exec('UPDATE users SET disabled=1');
  assert.equal(complete(db), '1');
  db.exec('DELETE FROM users');
  assert.equal(complete(db), '1');
  db.exec(account);
  assert.equal(complete(db), '1');
});

test('升级时有历史账号的实例保持完成状态，即使当前全部停用', (t) => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(metadata + identity + account + '; UPDATE users SET disabled=1;');
  db.exec(setup);
  assert.equal(complete(db), '1');
  assert.equal(db.prepare('SELECT disabled FROM users').get().disabled, 1);
});
