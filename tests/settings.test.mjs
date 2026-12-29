import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { ButlerCore } from '../lib/core.js';
import { BoardStore } from '../lib/store.js';
import { tmpDir } from './_tmp.mjs';
import {
  DEFAULT_SETTINGS,
  defaultSettings,
  readSettings,
  settingsFile,
  summary,
  updateSettings,
  writeSettings,
} from '../lib/settings.js';

function makeStore() {
  const root = tmpDir('ab-settings-');
  const store = new BoardStore(root);
  store.ensureLayout();
  return { root, store };
}

function makeCore() {
  const root = tmpDir('ab-settings-core-');
  return { root, core: new ButlerCore({ rootDir: root }) };
}

test('设置：默认「完成即收起」是开着的', () => {
  const { store } = makeStore();
  assert.equal(DEFAULT_SETTINGS.autoCancelOnDone, true);
  assert.equal(defaultSettings().autoCancelOnDone, true);
  // 未写盘时读出来也是默认值，不需要先 create
  assert.equal(readSettings(store).autoCancelOnDone, true);
});

test('设置：聊天机器人的需求默认不进收件箱', () => {
  const { store } = makeStore();
  assert.equal(DEFAULT_SETTINGS.captureIm, false, 'QQ/IM 的话默认由机器人自己回答');
  assert.equal(readSettings(store).captureIm, false);
  assert.equal(summary(store).captureIm, false);
  assert.ok(summary(store).note.includes('captureIm'), 'note 里要写清这个开关的含义');

  // 打开后要能覆盖，并且不影响其它开关
  const next = updateSettings(store, { captureIm: true });
  assert.equal(next.captureIm, true);
  assert.equal(next.autoDispatch, true);
  assert.equal(updateSettings(store, { autoDispatch: false }).captureIm, true, '改别的开关不能把 captureIm 冲掉');
});

test('设置：settings.json 独立于 board.json，不抢看板锁', () => {
  const { store } = makeStore();
  assert.equal(settingsFile(store), path.join(store.base, 'settings.json'));
  writeSettings(store, { autoCancelOnDone: false });
  assert.equal(fs.existsSync(settingsFile(store)), true);
  assert.equal(fs.existsSync(path.join(store.base, 'board.json')), false);
});

test('设置：writeSettings 原子写，不留临时文件', () => {
  const { store } = makeStore();
  writeSettings(store, { autoCancelOnDone: false });
  writeSettings(store, { autoCancelOnDone: true });
  const leftovers = fs.readdirSync(store.base).filter((name) => name.includes('.tmp') || name.endsWith('~'));
  assert.deepEqual(leftovers, []);
  assert.equal(readSettings(store).autoCancelOnDone, true);
});

test('设置：坏 JSON / 非对象一律回落默认，不抛错', () => {
  const { store } = makeStore();
  fs.writeFileSync(settingsFile(store), '{ this is not json', 'utf8');
  assert.equal(readSettings(store).autoCancelOnDone, true);
  fs.writeFileSync(settingsFile(store), '"just a string"', 'utf8');
  assert.equal(readSettings(store).autoCancelOnDone, true);
  fs.writeFileSync(settingsFile(store), 'null', 'utf8');
  assert.equal(readSettings(store).autoCancelOnDone, true);
});

test('设置：updateSettings 只覆盖传进来的字段', () => {
  const { store } = makeStore();
  writeSettings(store, { autoCancelOnDone: false });
  const changed = updateSettings(store, {});
  assert.equal(changed.autoCancelOnDone, false, '没传字段就不该被默认值覆盖');
  const again = updateSettings(store, { autoCancelOnDone: true });
  assert.equal(again.autoCancelOnDone, true);
});

test('设置：summary 带上给人看的口径说明', () => {
  const { store } = makeStore();
  const info = summary(store);
  assert.equal(info.autoCancelOnDone, true);
  assert.match(info.note, /仅展示|收起/);
});

test('设置：core.settings / setSettings 会写 journal，boardSnapshot 也带设置', () => {
  const { core } = makeCore();
  assert.equal(core.settings().autoCancelOnDone, true);
  const next = core.setSettings({ autoCancelOnDone: false });
  assert.equal(next.autoCancelOnDone, false);

  const types = core.readJournal().map((entry) => entry.type);
  assert.ok(types.includes('settings_updated'), `journal 应记录改设置，实际 ${types.join(',')}`);

  const snapshot = core.boardSnapshot({ projectId: 'main' });
  assert.equal(snapshot.settings.autoCancelOnDone, false);
  assert.equal(core.health().settings.autoCancelOnDone, false);
});

test('设置：health 与 boardSnapshot 默认带 settings，前端才能画开关', () => {
  const { core } = makeCore();
  assert.equal(core.health().settings.autoCancelOnDone, true);
  assert.equal(core.boardSnapshot().settings.autoCancelOnDone, true);
});

test('设置：自动删除待处理信件默认开启，可单独关闭且不回退其它开关', () => {
  const { store } = makeStore();
  assert.equal(DEFAULT_SETTINGS.autoDeletePendingRequests, true);
  assert.equal(defaultSettings().autoDeletePendingRequests, true);
  assert.equal(readSettings(store).autoDeletePendingRequests, true);
  assert.match(summary(store).note, /autoDeletePendingRequests/);

  const off = updateSettings(store, { autoDeletePendingRequests: false });
  assert.equal(off.autoDeletePendingRequests, false);
  assert.equal(off.autoIngest, true);
  assert.equal(off.autoDispatch, true);
  assert.equal(updateSettings(store, { captureIm: true }).autoDeletePendingRequests, false,
    '改别的开关不能把自动删除重新打开');

  const on = updateSettings(store, { autoDeletePendingRequests: true });
  assert.equal(on.autoDeletePendingRequests, true);
  assert.equal(on.captureIm, true);
});

test('设置：自动删除开关写入 journal，并可经核心设置接口读回', () => {
  const { core } = makeCore();
  assert.equal(core.settings().autoDeletePendingRequests, true);
  assert.equal(core.setSettings({ autoDeletePendingRequests: false }).autoDeletePendingRequests, false);
  const updated = core.readJournal({ limit: 100 }).find((entry) => entry.type === 'settings_updated');
  assert.ok(updated);
  assert.equal(updated.autoDeletePendingRequests, false);
  assert.equal(core.boardSnapshot().settings.autoDeletePendingRequests, false);
  assert.equal(core.health().settings.autoDeletePendingRequests, false);
});
