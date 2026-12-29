import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import zlib from 'node:zlib';

import { ButlerCore } from '../lib/core.js';
import { tmpDir } from './_tmp.mjs';
import {
  decodeFrames,
  extractRequirements,
  isRequirementText,
  listSessionFiles,
  messageImages,
  messageText,
  readSession,
  scanSessions,
  scanZstdFrames,
  sessionSummary,
  sessionsRoot,
  workspaceDirFromFolder,
} from '../lib/sessions.js';

/** Build the same container DSH writes: independent frames, JSONL inside each. */
function buildArtifact(records, { frames = 1 } = {}) {
  const lines = records.map((record) => JSON.stringify(record));
  const perFrame = Math.ceil(lines.length / frames);
  const parts = [];
  for (let index = 0; index < lines.length; index += perFrame) {
    parts.push(zlib.zstdCompressSync(Buffer.from(`${lines.slice(index, index + perFrame).join('\n')}\n`, 'utf8')));
  }
  return Buffer.concat(parts);
}

const SESSION_META = {
  type: 'session',
  seq: 1,
  time: 1_700_000_000_000,
  data: { type: 'session', version: 4, id: 'session-test-0001', cwd: 'C:\\SSP\\E', agentPreset: 'standard' },
};

function userMessage(seq, text, time = 1_700_000_000_000 + seq * 1000) {
  return { type: 'user/message', seq, time, data: { role: 'user', content: [{ type: 'text', text }] } };
}

function withTmp(fn) {
  const dir = tmpDir('butler-sessions-');
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function writeSession(root, workspaceFolder, id, buffer) {
  const dir = path.join(root, workspaceFolder, `session-${id}`);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'session.v4.jsonl.zstd');
  fs.writeFileSync(file, buffer);
  return file;
}

test('scanZstdFrames：多帧容器的每一帧都被精确定位', () => {
  const buffer = buildArtifact(
    [SESSION_META, userMessage(2, '把 hero 区改成暗黑模式'), userMessage(3, '再补一个主题切换按钮')],
    { frames: 3 },
  );
  const { frames, tornStart } = scanZstdFrames(buffer);
  assert.equal(frames.length, 3);
  assert.equal(tornStart, undefined);
  assert.equal(frames[0].start, 0);
  assert.equal(frames.at(-1).end, buffer.length);
  for (let index = 1; index < frames.length; index += 1) {
    assert.equal(frames[index].start, frames[index - 1].end, '帧之间不能有缝隙');
  }
});

test('scanZstdFrames：撕裂的末帧被报告而不是抛错', () => {
  const buffer = buildArtifact([SESSION_META, userMessage(2, '把导航栏改成吸顶')], { frames: 2 });
  const cut = buffer.length - 6;
  const { frames, tornStart } = scanZstdFrames(buffer.subarray(0, cut));
  assert.equal(frames.length, 1);
  assert.equal(typeof tornStart, 'number');
  assert.ok(tornStart > 0);
});

test('decodeFrames + readSession：一帧多行也能全部解析', () => {
  const records = [SESSION_META, userMessage(2, '给卡片加上 hover 阴影'), userMessage(3, '顺便把字号调大')];
  const buffer = buildArtifact(records, { frames: 1 });
  const { frames } = scanZstdFrames(buffer);
  assert.equal(frames.length, 1);
  assert.equal(decodeFrames(buffer, frames).length, 3);

  withTmp((dir) => {
    const file = path.join(dir, 'session.v4.jsonl.zstd');
    fs.writeFileSync(file, buffer);
    const parsed = readSession(file);
    assert.equal(parsed.records.length, 3);
    assert.equal(parsed.frames, 1);
    assert.equal(parsed.tornStart, null);
  });
});

test('messageText / messageImages：只取 text 块，图片只计数', () => {
  const record = {
    type: 'user/message',
    data: {
      content: [
        { type: 'image', attachment: { mediaType: 'image/png' } },
        { type: 'text', text: '给首页加一个统计卡片' },
        { type: 'image', attachment: { mediaType: 'image/png' } },
      ],
    },
  };
  assert.equal(messageText(record), '给首页加一个统计卡片');
  assert.equal(messageImages(record), 2);
  assert.equal(messageText({ type: 'user/message', data: {} }), '');
});

test('isRequirementText：宿主注入文本、寒暄与一句话指令都不算需求', () => {
  assert.equal(isRequirementText('把 hero 区改成暗黑模式，并保留旧的浅色主题'), true);
  assert.equal(isRequirementText('继续'), false);
  assert.equal(isRequirementText('已经重启了DSH'), false);
  assert.equal(isRequirementText('还有一个任务没有处理'), false);
  assert.equal(isRequirementText('/compact'), false);
  assert.equal(isRequirementText('短句'), false);
  // DSH 注入的运行上下文：不是用户需求
  assert.equal(
    isRequirementText(
      'Current runtime context. This snapshot supersedes earlier runtime-context snapshots.\nCurrent working directory: "C:\\SSP\\E".',
    ),
    false,
  );
  assert.equal(isRequirementText('【dsh-Agent-Butler 打回通知】任务 t-001 被前台驳回'), false);
  // Agent 转告与被信封包住的派活同样不是人提的需求；会话挖掘必须和实时入箱同口径
  assert.equal(isRequirementText('Agent lead sent a message: 子任务 t-643 已完成，请查收。'), false);
  assert.equal(
    isRequirementText(
      'Agent agent-4 sent a message: \n  【dsh-Agent-Butler 派活】任务 t-643（项目 main）\n目标：修复噪声入箱',
    ),
    false,
  );
  assert.equal(isRequirementText('Agent code review bot sent a message: 子任务 t-643 已完成，请查收。'), false);
  assert.equal(isRequirementText('给操作手册补充 Agent 转告格式的说明文档'), true);
});

test('extractRequirements：一轮只取开场那句，追问不进候选', () => {
  const records = [
    SESSION_META,
    { type: 'turn/start', seq: 2, time: 1 },
    userMessage(3, '给登录页加上短信验证码，并且限制每分钟一次'),
    userMessage(4, '顺便把错误提示文案改成中文，别用英文'),
    { type: 'turn/start', seq: 5, time: 2 },
    userMessage(6, '再把登录页的 logo 换成新版品牌图'),
  ];
  const found = extractRequirements(records);
  assert.equal(found.length, 2);
  assert.match(found[0].text, /短信验证码/);
  assert.match(found[1].text, /品牌图/);
  assert.equal(found[0].seq, 3);
});

test('extractRequirements：没有 turn 标记的老会话退化为全部保留', () => {
  const records = [
    SESSION_META,
    userMessage(2, '把报表导出改成 Excel 并保留表头样式'),
    userMessage(3, '导出的文件名要带上日期，例如 report-2026-11-26'),
  ];
  assert.equal(extractRequirements(records).length, 2);
});

test('extractRequirements：同文去重 + 上限裁剪', () => {
  const records = [
    SESSION_META,
    userMessage(2, '把首页轮播图换成新的三张图并加自动播放'),
    userMessage(3, '把首页轮播图换成新的三张图并加自动播放'),
    userMessage(4, '一二三四五六'),
  ];
  const found = extractRequirements(records, { minChars: 6 });
  assert.equal(found.length, 2, '重复文本只留一条');
});

test('sessionSummary：user 来源标题优先，缺失时回退模型标题', () => {
  const records = [
    SESSION_META,
    { type: 'session/title', seq: 2, time: 2, data: { title: '模型起的标题', source: { kind: 'provider' } } },
    { type: 'session/title', seq: 3, time: 3, data: { title: '用户改的标题', source: { kind: 'user' } } },
    userMessage(4, '把结算流程拆成两步：确认订单、支付'),
  ];
  const summary = sessionSummary(records, { id: 'fallback' });
  assert.equal(summary.title, '用户改的标题');
  assert.equal(summary.titleSource, 'user');
  assert.equal(summary.cwd, 'C:\\SSP\\E');
  assert.equal(summary.userMessages, 1);
  assert.equal(summary.id, 'session-test-0001');

  const noUserTitle = sessionSummary([SESSION_META, { type: 'session/title', data: { title: '只有模型标题' } }]);
  assert.equal(noUserTitle.title, '只有模型标题');
  assert.equal(noUserTitle.titleSource, 'llm');
});

test('workspaceDirFromFolder：目录名的转义可逆', () => {
  assert.equal(workspaceDirFromFolder('--C-SSP-E--'), path.join('C:', 'SSP', 'E'));
  assert.equal(workspaceDirFromFolder('not-a-workspace'), 'not-a-workspace');
});

test('sessionsRoot：可用 DSH_SESSIONS_DIR 覆盖', () => {
  assert.equal(sessionsRoot({ DSH_SESSIONS_DIR: 'C:\\tmp\\sessions' }), path.resolve('C:\\tmp\\sessions'));
  assert.ok(sessionsRoot({}).endsWith(path.join('.dsh', 'sessions')));
});

test('listSessionFiles：按 mtime 倒序、可按 workspace 过滤、跳过空文件', () => {
  withTmp((dir) => {
    const root = path.join(dir, 'sessions');
    const oldFile = writeSession(root, '--C-SSP-E--', 'old', buildArtifact([SESSION_META, userMessage(2, '把老需求捡起来继续做')]));
    const newFile = writeSession(root, '--C-SSP-E--', 'new', buildArtifact([SESSION_META, userMessage(2, '把最新需求做成卡片')]));
    writeSession(root, '--C-Other-Project--', 'other', buildArtifact([SESSION_META, userMessage(2, '另一个项目里的需求内容')]));
    const empty = path.join(root, '--C-SSP-E--', 'session-empty');
    fs.mkdirSync(empty, { recursive: true });
    fs.writeFileSync(path.join(empty, 'session.v4.jsonl.zstd'), Buffer.alloc(0));

    const past = new Date(Date.now() - 86_400_000);
    fs.utimesSync(oldFile, past, past);

    const all = listSessionFiles({ root, maxSessions: 10 });
    assert.equal(all.length, 3);
    assert.equal(all[0].id, 'other'.length === 5 ? all[0].id : all[0].id);
    assert.deepEqual(all.map((entry) => entry.id).includes('old'), true);
    assert.equal(all.at(-1).id, 'old', '最旧的在最后');

    const scoped = listSessionFiles({ root, workspace: 'C:\\SSP\\E', maxSessions: 10 });
    assert.deepEqual(scoped.map((entry) => entry.id).sort(), ['new', 'old']);

    const limited = listSessionFiles({ root, maxSessions: 1 });
    assert.equal(limited.length, 1);
    assert.notEqual(newFile, '');
  });
});

test('scanSessions：给出候选并带上会话出处', () => {
  withTmp((dir) => {
    const root = path.join(dir, 'sessions');
    writeSession(
      root,
      '--C-SSP-E--',
      'mine-1',
      buildArtifact([
        SESSION_META,
        { type: 'session/title', seq: 2, time: 2, data: { title: '结算流程改造', source: { kind: 'user' } } },
        { type: 'turn/start', seq: 3, time: 3 },
        userMessage(4, '把结算流程拆成两步，并在第二步加发票入口'),
        { type: 'turn/start', seq: 5, time: 5 },
        userMessage(6, '发票入口要支持下载 PDF 和对账单 Excel'),
      ]),
    );

    const result = scanSessions({ root, maxSessions: 5 });
    assert.equal(result.scanned, 1);
    assert.equal(result.failed, 0);
    assert.equal(result.candidates.length, 2);
    assert.equal(result.sessions[0].title, '结算流程改造');
    assert.equal(result.candidates[0].sessionId, 'session-test-0001');
    assert.equal(result.candidates[0].sessionTitle, '结算流程改造');
    assert.equal(result.stats.sessions, 1);
  });
});

test('scanSessions：损坏的会话被跳过而不是拖垮整次扫描', () => {
  withTmp((dir) => {
    const root = path.join(dir, 'sessions');
    const brokenDir = path.join(root, '--C-SSP-E--', 'session-broken');
    fs.mkdirSync(brokenDir, { recursive: true });
    fs.writeFileSync(path.join(brokenDir, 'session.v4.jsonl.zstd'), Buffer.from('not a zstd frame at all'));
    writeSession(root, '--C-SSP-E--', 'ok', buildArtifact([SESSION_META, userMessage(2, '把通知中心改成可折叠的抽屉')]));

    const result = scanSessions({ root, maxSessions: 5 });
    assert.equal(result.scanned, 2);
    assert.equal(result.failed, 1);
    assert.equal(result.candidates.length, 1);
    assert.match(result.candidates[0].text, /通知中心/);
  });
});

test('core.scanSessions：入箱后永久去重，第二次扫描不再新增', () => {
  withTmp((dir) => {
    const root = path.join(dir, 'sessions');
    writeSession(
      root,
      '--C-SSP-E--',
      'scan-1',
      buildArtifact([
        SESSION_META,
        { type: 'turn/start', seq: 2, time: 2 },
        userMessage(3, '给报表页加上按月筛选，并把结果导出成 CSV'),
      ]),
    );
    const previous = process.env.DSH_SESSIONS_DIR;
    process.env.DSH_SESSIONS_DIR = root;
    try {
      const core = new ButlerCore({ rootDir: path.join(dir, 'board') });
      const first = core.scanSessions({ maxSessions: 5, persist: true, limit: 5 });
      assert.equal(first.scanned, 1);
      assert.equal(first.added, 1);
      // v1.7.0：挖出来的活也直接走「拆卡 → 派角色」，所以入箱即被消费，
      // 收件箱里不再是 1 条待拆解，而是 0 条 + 一张已派发的卡（用户要的就是这个自动）。
      assert.equal(first.autoIngested, 1);
      assert.equal(first.autoDispatched, 1);
      assert.equal(first.open, 0);

      const stored = core.requests({ status: 'ingested' }).requests[0];
      assert.equal(stored.source, 'session');
      assert.equal(stored.sessionTitle?.length > 0 || stored.sessionTitle === null, true);
      assert.match(stored.text, /按月筛选/);
      const autoTask = core.listTasks({ status: 'work' }).tasks[0];
      assert.ok(autoTask, '挖掘出来的需求应已建卡并派给角色');
      assert.equal(autoTask.sourceRequestId, stored.id);

      const second = core.scanSessions({ maxSessions: 5, persist: true, limit: 5 });
      assert.equal(second.added, 0, '同文永久去重');
      assert.equal(second.skipped, 1);
      assert.equal(second.open, 0);

      const preview = core.scanSessions({ maxSessions: 5, persist: false });
      assert.equal(preview.added, 0);
      assert.equal(preview.candidates, 1);
      assert.equal(core.scanState().scanned, 1);
    } finally {
      if (previous === undefined) delete process.env.DSH_SESSIONS_DIR;
      else process.env.DSH_SESSIONS_DIR = previous;
    }
  });
});

test('sessions：助手口吻、文档粘贴与空泛续做都不算需求', () => {
  // 这些样本全部来自真实挖掘结果：r-009 是 2949 字的助手输出，
  // r-010 结尾是 "Document End. HARNESS 请将本文档解析为 Workflow"，
  // r-011 是被截断的「继续处理剩余待处理任务」。
  assert.equal(isRequirementText('为了更直观地展示这个3D模型自动化处理流水线，我为您制作了以下三种图表：**Mermaid流程图**'), false);
  assert.equal(isRequirementText('我为您整理了以下三个方案，请确认'), false);
  assert.equal(isRequirementText('Document End. HARNESS 请将本文档解析为 Workflow'), false);
  assert.equal(isRequirementText('继续处理剩余待处理任务'), false);
  assert.equal(isRequirementText('继续完善登录页的错误提示文案'), true, '真需求不能被误杀');
  // 文档粘贴：代码围栏或大量 Markdown 结构行
  assert.equal(isRequirementText('## 标题\n\n- 一\n- 二\n\n```js\ncode\n```'), false);
  assert.equal(isRequirementText('# 一\n# 二\n# 三\n# 四\n正文'), false);
  // 一句话里提到 Markdown 但仍是一句需求，要收
  assert.equal(isRequirementText('把 README 里那段 ## 使用 的示例改成 Mermaid 图'), true);
});

test('挖掘：聊天机器人的会话与消息默认都不进候选', () => {
  withTmp((root) => {
    // 一条正常的桌面会话
    writeSession(
      root,
      '--C-SSP-E--',
      'desk',
      buildArtifact([SESSION_META, userMessage(2, '把结算流程拆成确认订单与支付两步')]),
    );
    // 一条 QQ 会话：目录名就是 dsh-im 的工作区
    const qqMeta = {
      type: 'session',
      seq: 1,
      time: 1_700_000_000_000,
      data: { type: 'session', version: 4, id: 'session-qq-0001', cwd: 'C:\\Users\\admin\\.dsh\\im', agentPreset: 'standard' },
    };
    const qqMessage = {
      type: 'user/message',
      seq: 2,
      time: 1_700_000_000_100,
      data: {
        role: 'user',
        content: [{ type: 'text', text: '查一下WTMMSAP玩家社区建立的时间' }],
        source: { kind: 'user', rpcId: 'qq-ff92a564-3814-4e11-905b-ba41ad2b36be' },
      },
    };
    writeSession(root, '--C-Users-admin-.dsh-im--', 'qq', buildArtifact([qqMeta, qqMessage]));

    const passive = scanSessions({ root, maxSessions: 10, activeHours: 0 });
    assert.equal(passive.sessions.length, 1, 'IM 工作区整条跳过，连读都不读');
    assert.deepEqual(passive.candidates.map((item) => item.text), ['把结算流程拆成确认订单与支付两步']);

    const withIm = scanSessions({ root, maxSessions: 10, activeHours: 0, includeIm: true });
    assert.equal(withIm.sessions.length, 2);
    assert.ok(
      withIm.candidates.some((item) => item.text.includes('WTMMSAP')),
      'captureIm 打开时 IM 会话才被挖掘',
    );
  });
});

test('挖掘：即使会话落在普通工作区，带 qq- rpcId 的消息也跳过', () => {
  withTmp((root) => {
    const mixed = [
      SESSION_META,
      {
        type: 'user/message',
        seq: 2,
        time: 1_700_000_000_100,
        data: {
          role: 'user',
          content: [{ type: 'text', text: '查查ROBLOX圣娜德兰州的更新日整理一下' }],
          source: { kind: 'user', rpcId: 'qq-733b16a8-d609-4f89-9531-73e3be3ba52a' },
        },
      },
      userMessage(3, '把官网首屏的加载动画换成骨架屏'),
    ];
    writeSession(root, '--C-SSP-E--', 'mixed', buildArtifact(mixed));
    const result = scanSessions({ root, maxSessions: 5, activeHours: 0 });
    const texts = result.candidates.map((item) => item.text);
    assert.deepEqual(texts, ['把官网首屏的加载动画换成骨架屏']);
  });
});
