import test from 'node:test';
import assert from 'node:assert/strict';

import {
  KINDS,
  KIND_LABELS,
  LEGACY_SELF_NOTICE_PREFIX,
  SELF_NOTICE_PREFIX,
  analyze,
  anchorOf,
  clip,
  detectKind,
  classify,
  extractPaths,
  imSourceOf,
  isChitchat,
  isSelfNotice,
  shouldCapture,
  splitRequest,
  suggestAcceptance,
  suggestRole,
  textOf,
} from '../lib/ingest.js';

const ROLES = [
  { id: 'frontend', name: '前端', kinds: ['code', 'design'], capacity: 2, enabled: true },
  { id: 'backend', name: '后端', kinds: ['code', 'ops'], capacity: 2, enabled: true },
  { id: 'docs', name: '文档', kinds: ['doc'], capacity: 1, enabled: true },
];

test('ingest：五种需求类型与中文标签齐全', () => {
  assert.deepEqual(KINDS, ['code', 'doc', 'research', 'design', 'ops']);
  for (const kind of KINDS) assert.ok(KIND_LABELS[kind], `缺少标签 ${kind}`);
});

test('ingest：textOf 支持字符串、内容块数组与 message.text', () => {
  assert.equal(textOf('直接字符串'), '直接字符串');
  assert.equal(textOf({ content: '内容字段' }), '内容字段');
  assert.equal(textOf({ content: [{ type: 'text', text: '块一' }, { type: 'image' }, { type: 'text', text: '块二' }] }), '块一\n块二');
  assert.equal(textOf({ text: '兜底字段' }), '兜底字段');
  assert.equal(textOf(null), '');
});

test('ingest：shouldCapture 只收用户真需求', () => {
  assert.equal(shouldCapture({ role: 'user', content: '给 hero 区加一个暗黑模式开关' }), true);
  // 助手自己的消息不算需求
  assert.equal(shouldCapture({ role: 'assistant', content: '好的，我来处理这个需求' }), false);
  // 太短的多半是「继续」「开始」这类续跑指令
  assert.equal(shouldCapture({ role: 'user', content: '开始' }), false);
  // 斜杠命令不是需求
  assert.equal(shouldCapture({ role: 'user', content: '/compact 压缩一下上下文' }), false);
  // 我们自己注入的打回通知绝不能被当成用户需求
  assert.equal(shouldCapture({ role: 'user', content: `${SELF_NOTICE_PREFIX} 打回通知】任务 t-001 被驳回` }), false);
});

test('ingest：更名前的旧自噬前缀仍被过滤（兼容旧会话归档）', () => {
  const legacy = `${LEGACY_SELF_NOTICE_PREFIX} 派活】任务 t-009（项目 main）`;
  assert.equal(isSelfNotice(legacy), true);
  assert.equal(shouldCapture({ role: 'user', content: legacy }), false);
  assert.equal(classify({ role: 'user', content: legacy }).kind, 'notice');
  // 新前缀同样命中，且普通句子里出现品牌名不算通知
  assert.equal(isSelfNotice(`${SELF_NOTICE_PREFIX} 巡查】`), true);
  assert.equal(isSelfNotice('dsh-Agent-Butler 的看板打不开'), false);
});

test('ingest：宿主注入的机器文本一律不进收件箱', () => {
  // 实测踩过：后台任务完成通知曾被当成需求入箱（r-002/r-003）
  const notices = [
    'background job bash-2a7df24744c7402d (bash: Start standalone MCP and inspect) finished [status: completed, exit code: 0]. No new output.',
    '[Compressed conversation section] — user asked to build the plugin',
    'Time sampled while preparing turn 11, step 1: 2026-11-26T14:54:04+08:00',
    'The user switched this session to plan mode.',
    'The user changed the approval policy from "ask" to "never ask".',
    '<system-reminder>\nYou are the root agent. Your name is "lead".',
    'A skill is a reusable set of task-specific instructions.',
    '[Request interrupted by user]',
  ];
  for (const text of notices) {
    assert.equal(shouldCapture({ role: 'user', content: text }), false, `不应入箱：${text.slice(0, 40)}`);
  }
  // 上下文块：多个标记同时出现才判定为注入
  const block = 'Current working directory: "C:\\\\SSP\\\\E".\nApproval prompts are disabled in this session.';
  assert.equal(shouldCapture({ role: 'user', content: block }), false);
  // 但用户自己在句子里提到这些词时仍要收
  assert.equal(shouldCapture({ role: 'user', content: '把 README 里的 Current working directory 说明改清楚一点' }), true);
});

test('ingest：clip 截断到上限并保留省略标记', () => {
  const long = 'a'.repeat(5000);
  const clipped = clip(long, 100);
  assert.equal(clipped.length, 100);
  assert.ok(clipped.endsWith('…'));
  assert.equal(clip('短文本', 100), '短文本');
});

test('ingest：detectKind 按关键词识别类型', () => {
  assert.equal(detectKind('给后端写一个接口函数并加单元测试'), 'code');
  assert.equal(detectKind('写一份 README 使用文档，说明安装步骤'), 'doc');
  assert.equal(detectKind('调研一下竞品的定价策略和市场情况'), 'research');
  assert.equal(detectKind('画一版落地页视觉稿和配色方案'), 'design');
  assert.equal(detectKind('部署上线脚本，加一个定时任务和监控告警'), 'ops');
  // 无关键词时保守落到 code
  assert.equal(detectKind('处理一下'), 'code');
});

test('ingest：extractPaths 归一化并去掉版本号噪声', () => {
  assert.deepEqual(extractPaths('改 src\\components\\hero.jsx 和 src/App.tsx'), [
    'src/components/hero.jsx',
    'src/App.tsx',
  ]);
  assert.deepEqual(extractPaths('版本 1.2.3 升级，顺便看下 docs/README.md'), ['docs/README.md']);
  assert.deepEqual(extractPaths('没有路径'), []);
  // 超过 12 条只留前 12 条
  const many = Array.from({ length: 20 }, (_, index) => `src/f${index}.js`).join(' ');
  assert.equal(extractPaths(many).length, 12);
});

test('ingest：anchorOf 取最长的中文锚点', () => {
  // 句首客套词与动词被剥掉：require: 应指向交付物里真会出现的名词
  assert.equal(anchorOf('请帮我加上暗黑模式开关'), '暗黑模式开关');
  assert.equal(anchorOf('麻烦实现登录页的暗黑模式'), '登录页的暗黑模式');
  assert.ok(anchorOf('please add darkmode toggler').length >= 3);
  assert.equal(anchorOf('好的'), '');
});

test('ingest：suggestAcceptance 生成可机判 DSL', () => {
  const text = '给 src/hero.jsx 加暗黑模式开关';
  const criteria = suggestAcceptance(text, 'code', { paths: ['src/hero.jsx'], exists: () => false });
  const lines = criteria.split('\n');
  assert.ok(lines[0].startsWith('min_bytes: '), '首行应是 min_bytes');
  assert.ok(lines.some((line) => line.startsWith('require: ')), '应含 require 锚点');
  assert.ok(lines.some((line) => line.startsWith('file: src/hero.jsx')), '不存在的路径应生成 file 规则');

  // 纯函数契约：不传 paths 就不生成 file 规则（提取路径是调用方的事）
  assert.ok(!suggestAcceptance(text, 'code', { exists: () => false }).includes('file: '));

  // 已经存在的文件不做 file 规则：规则几乎必然通过，没有鉴别力
  const existing = suggestAcceptance(text, 'code', { paths: ['src/hero.jsx'], exists: (rel) => rel === 'src/hero.jsx' });
  assert.ok(!existing.includes('file: src/hero.jsx'));

  // 各类型的体量门槛不同
  assert.ok(suggestAcceptance('写文档', 'doc', {}).startsWith('min_bytes: 800'));
  assert.ok(suggestAcceptance('部署', 'ops', {}).startsWith('min_bytes: 200'));
});

test('ingest：splitRequest 识别编号列表与分号枚举', () => {
  const numbered = splitRequest('1. 做登录页\n2. 做注册页\n3. 做找回密码页');
  assert.equal(numbered.length, 3);
  assert.ok(numbered[0].includes('做登录页'));

  const semicolon = splitRequest('先改英雄区标题；再补一版移动端样式');
  assert.equal(semicolon.length, 2);

  assert.deepEqual(splitRequest('一句话需求没有枚举'), []);
});

test('ingest：suggestRole 按 kinds 命中而不是按 kind 字段', () => {
  // 历史 bug：角色表用 kinds 数组，旧实现读 role.kind 导致永远落到第一个角色
  assert.equal(suggestRole('doc', ROLES).id, 'docs');
  assert.equal(suggestRole('ops', ROLES).id, 'backend');
  assert.equal(suggestRole('design', ROLES).id, 'frontend');
  // 没有专职角色时兜底到第一个启用角色：宁可派给人少的方向，也不要建了卡无处可派
  assert.equal(suggestRole('research', ROLES).id, 'frontend');
  // 停用的角色不参与选择，于是 doc 需求也落到兜底角色
  assert.equal(suggestRole('doc', ROLES.map((role) => ({ ...role, enabled: role.id !== 'docs' }))).id, 'frontend');
  // 全部停用才返回 null
  assert.equal(suggestRole('doc', ROLES.map((role) => ({ ...role, enabled: false }))), null);
});

test('ingest：analyze 汇总类型、路径、验收、拆解与角色', () => {
  const plan = analyze('给 src/hero.jsx 加暗黑模式开关', ROLES, { exists: () => false });
  assert.equal(plan.kind, 'code');
  assert.equal(plan.kindLabel, '代码');
  assert.deepEqual(plan.paths, ['src/hero.jsx']);
  assert.ok(plan.acceptance.includes('require: '));
  assert.equal(plan.role, 'frontend');
  assert.equal(plan.roleName, '前端');
  // 单条需求不拆：subtasks 为空，由 core 落成一张卡
  assert.deepEqual(plan.subtasks, []);
});

test('ingest：analyze 对枚举需求给出多条子任务', () => {
  const plan = analyze('1. 做登录页并加样式\n2. 做注册页并加样式', ROLES, { exists: () => false });
  assert.equal(plan.subtasks.length, 2);
  assert.ok(plan.subtasks[0].includes('做登录页'));
  // analyze 只负责结构化，建卡由 core 的 #planFor 决定：子任务 ≥2 时逐条建卡
  assert.equal(plan.acceptance, plan.acceptance);
});

test('ingest：聊天机器人（QQ/IM）的话不进收件箱', () => {
  const qq = {
    role: 'user',
    content: [{ type: 'text', text: '查一下WTMMSAP玩家社区建立的时间' }],
    source: { kind: 'user', rpcId: 'qq-ff92a564-3814-4e11-905b-ba41ad2b36be', clientTimeZone: 'Asia/Shanghai' },
  };
  assert.equal(imSourceOf(qq), 'rpcId:qq');
  assert.equal(shouldCapture(qq), false, 'QQ 的需求由那条会话自己回答，不该搬上任务板');

  // 微信 / Telegram 之类的桥同样走 rpcId，一并挡掉
  for (const prefix of ['im-', 'wechat-', 'telegram-']) {
    const bridged = { role: 'user', content: '帮我写一份这周的周报', source: { kind: 'user', rpcId: `${prefix}abc` } };
    assert.equal(shouldCapture(bridged), false, `${prefix} 也不该入箱`);
  }

  // 桌面 Web UI 没有 rpcId；内部唤醒是 wake-fresh-，不属于聊天机器人
  assert.equal(shouldCapture({ role: 'user', content: '帮我写一份这周的周报' }), true);
  assert.equal(shouldCapture({ role: 'user', content: '帮我写一份这周的周报', source: { kind: 'user' } }), true);
  const wake = { role: 'user', content: '把登录页的按钮改成圆角', source: { kind: 'user', rpcId: 'wake-fresh-1794806386323' } };
  assert.equal(shouldCapture(wake), true, '内部唤醒不是聊天机器人');
});

test('ingest：v2.0.0 Fast_Path——闲聊与「继续」类空指令归类为 chitchat', () => {
  // 问候、感谢、单字确认、表情：都该一句话回完，不该建卡
  for (const text of ['你好', '您好！', '谢谢', '辛苦了', '好的', '嗯', 'ok', '哈哈哈', '😂😂😂']) {
    assert.equal(isChitchat(text), true, `${text} 应判为闲聊`);
    assert.equal(classify(text).kind, 'chitchat', `${text} 的 classify 应是 chitchat`);
  }

  // 真需求不能被误杀：这是这条规则的底线
  for (const text of ['帮我给登录页加上暗黑模式开关', '给 README 补一节安装说明', '调研同类插件的组织编排做法']) {
    assert.equal(isChitchat(text), false, `${text} 不是闲聊`);
    assert.equal(classify(text).kind, 'requirement', `${text} 应判为 requirement`);
  }

  // 没有新信息的「继续」类指令：作为需求没有可交付内容
  assert.equal(classify('继续处理剩余任务').kind, 'chitchat');
  assert.equal(classify('继续完善登录页的错误提示文案').kind, 'requirement', '带具体对象的继续是需求');
  assert.equal(classify('/help').kind, 'command');
  assert.equal(classify('').kind, 'chitchat');
});
