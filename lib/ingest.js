/**
 * 需求理解层（纯函数，不碰文件系统）。
 *
 * 这一层的职责只有一个：把一条用户原话，变成「可以直接派发的任务卡原料」——
 * 类型、涉及的文件、验收标准（规则引擎可机判的那种）、是否该拆成多张卡。
 *
 * 刻意保持纯函数：同一个输入永远得到同一个输出，测试不需要临时目录，
 * Router 也可以把这里的结果原样展示给用户复核。
 */

export const KINDS = ['code', 'admin', 'doc', 'research', 'design', 'ops'];

export const KIND_LABELS = {
  code: '代码',
  admin: '行政',
  doc: '文档',
  research: '调研',
  design: '设计',
  ops: '运维',
};

/** 出现这些扩展名说明交付物是代码，比措辞更硬。 */
const CODE_EXT = new Set([
  'mjs', 'cjs', 'js', 'jsx', 'ts', 'tsx', 'py', 'go', 'rs', 'java', 'kt', 'rb', 'php',
  'c', 'h', 'cc', 'cpp', 'hpp', 'cs', 'swift', 'sh', 'sql', 'vue', 'svelte', 'html', 'css', 'scss',
]);

const KIND_KEYWORDS = {
  code: [
    '代码', '实现', '函数', '接口', '组件', '脚本', 'bug', '修复', '重构', '测试',
    'python', 'node', 'javascript', 'typescript', 'react', '插件', '编译', '模块',
    'api', 'sdk', 'cli', '前端', '后端', '页面', '数据库', 'sql', '查询',
    '首页', '横幅', '埋点', 'banner', 'landing', 'activity',
  ],
  doc: ['文档', '说明', 'readme', '注释', '手册', '教程', '写作', '整理成文', '写一篇', '总结稿'],
  research: ['调研', '对比', '评估', '选型', '分析', '搜索', '了解一下', '可行性', '方案比较', 'benchmark'],
  design: [
    '设计', '界面', 'ui', 'ux', '交互', '原型', '样式', '配色', '布局', '图标', '视觉', '看板',
    // 真实需求里用户很少说「设计」，而是说具体视觉手段（动效/渐变/主题/字体）
    '动效', '动画', '渐变', '背景', '主题', '暗黑模式', '深色模式', '字体', '排版', '色调', '风格', '间距', '圆角', '阴影',
  ],
  ops: ['部署', '运维', '监控', '日志', '容器', 'docker', '流水线', '配置', '环境变量', '备份', '迁移', '清理', '定时'],
  admin: [
    '行政', '办公', '后勤', '资产', '接待', '访客', '前台', '电话', '快递', '会议室', '会议', '会务',
    '差旅', '报销', '考勤', '工位', '门禁', '办公用品', '采购', '物业', '名片', '搬迁', '发票', '印章',
    '公告', '通知', '预约', '清洁', '食堂', '车辆', '体检', '团建', '入职', '离职', '文件归档',
  ],
};

const MIN_BYTES = { code: 400, admin: 200, doc: 800, research: 600, design: 300, ops: 200 };

const PATH_RE =
  /(?:^|[\s"'`(（[\[,，、:：])((?:[A-Za-z0-9_.-]+\/)*(?:[A-Za-z0-9_.-]+)\.(?:mjs|cjs|jsx|tsx|js|ts|py|md|json|html|css|scss|yml|yaml|toml|sh|sql|vue|svelte|txt))/g;

const ANCHOR_STOPWORDS = new Set([
  '为什么', '怎么样', '这个', '那个', '我们', '你们', '他们', '可以', '需要', '应该', '麻烦',
  '然后', '而且', '但是', '如果', '现在', '已经', '还是', '最好', '一下', '帮我', '请帮',
  'this', 'that', 'with', 'from', 'have', 'will', 'should', 'please', 'https',
]);

/** 从一条 UserMessage 里取出纯文本。 */
export function textOf(message) {
  if (typeof message === 'string') return message;
  const content = message?.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
      .map((block) => block.text)
      .join('\n');
  }
  if (typeof message?.text === 'string') return message.text;
  return '';
}

/**
 * 这条消息该不该被当成「用户提交的执行需求」。
 *
 * 最关键的一条是会话语义的自噬防护：插件自己发出的唤醒通知也带 role=user
 * （它是以用户身份注入的消息），如果不过滤，一条打回意见会被再次当作新需求摄取，
 * 形成无限循环。前缀常量与 lib/wake.js 的通知文本必须保持一致。
 */
export const SELF_NOTICE_PREFIX = '【dsh-Agent-Butler';

/**
 * 更名前的旧前缀。旧会话归档里已经落盘的唤醒通知用的还是它；
 * 若只识别新前缀，butler_scan_sessions 会把历史通知重新当成用户需求摄进来。
 * 兼容期结束后可删除。
 */
export const LEGACY_SELF_NOTICE_PREFIX = '【Agent Butler';

/**
 * 取出 DSH 注入的 Agent 转告信封：`Agent <name> sent a message: <正文>`。
 *
 * 这是宿主 createAgentMessage 生成的 user 角色消息（子代理汇报、派活、打回都会走它），
 * 不是人敲进对话框的需求。正文可能紧跟在冒号后，也可能因为内容块拼接而从下一行开始。
 * 发件人名既可能是 `agent-4/agent-4/agent-6` 这样的嵌套路径，也可能带空格，
 * 所以这里不能沿用 `^Agent .+ sent a message:` 里贪心的笼统写法，也不能把名字限制为 \S+。
 * @returns {{from:string, body:string}|null} 不是转告信封时返回 null
 */
export function agentRelayBody(text) {
  const raw = String(text ?? '').trim();
  // 发件人名可以包含空格（如 "code review bot"），但必须与后面的固定动词短语
  // 分隔开；非贪婪匹配到第一个 ` sent a message:`，避免把正文里的同名字样并进发件人。
  const match = /^Agent[ \t]+(.+?)[ \t]+sent a message:[ \t]*(?:\r?\n[ \t]*)*/.exec(raw);
  if (!match) return null;
  return { from: match[1].trim(), body: raw.slice(match[0].length).trim() };
}

/** 这是不是宿主注入的 Agent 转告（而不是用户本人提的需求）。纯函数。 */
export function isAgentRelay(text) {
  return agentRelayBody(text) !== null;
}

function hasSelfNoticePrefix(body) {
  return body.startsWith(SELF_NOTICE_PREFIX) || body.startsWith(LEGACY_SELF_NOTICE_PREFIX);
}

/**
 * 新旧两种自噬前缀都算「插件自己发出的通知」。
 * 除了直接以【…】开头的通知，也要认出被 Agent 转告信封包住的派活/驳回模板：
 * 工作目录里 lib/executor.js 的 assignmentText 就是先被宿主包一层再进入父会话的。
 */
export function isSelfNotice(text) {
  const body = String(text ?? '').trim();
  if (hasSelfNoticePrefix(body)) return true;
  const relay = agentRelayBody(body);
  return relay ? hasSelfNoticePrefix(relay.body) : false;
}

/**
 * 宿主会以 user 角色塞进来一堆「不是需求」的机器文本：压缩摘要、时间戳采样、
 * 计划模式切换通知、后台任务完成通知、system-reminder、技能目录……
 * 它们都在 inbox 里、role 也是 user，但捕捉进收件箱只会制造噪声（实测 r-002/r-003
 * 就是两条「background job … finished」）。这里按签名排除，列表可增量维护。
 */
export const NOTICE_PATTERNS = [
  /^【dsh-Agent-Butler/,
  /^【Agent Butler/,
  /^\[Compressed conversation section\]/m,
  /^Time sampled while preparing/m,
  /^The user (?:switched this session|changed the approval policy)/m,
  /^background job \S+ \(.*\) finished \[status:/m,
  /^<system-reminder>/m,
  /^A skill is a reusable set of task-specific instructions/m,
  /^\[Request interrupted/m,
  // 每轮注入的运行上下文快照：转录里它同样以 user/message 形式落盘，
  // 不排掉就会把「Current working directory: ...」当成一条需求搬上任务板。
  /^Current runtime context/m,
  /^Browser time zone for this request/m,
  /^The working directory changed from /m,
  /^Background subagent \S+ finished and will do no further work/m,
  // v2.8.0：以下几类同样是宿主注入、role 却是 user 的机器文本。线上实测每条都会
  // 变成 1–8 张假卡（r-692/695/706/715/744/756/759/761/770 全是重启续跑提示），
  // 卡片被打回后还要人逐张取消，纯属噪声。
  /^The Harness was restarted while you were working/m,
  /^The user wants you to continue the previous work/m,
  /^You are repeating the exact same tool call/m,
  /^Repeated tool call detected/m,
  /^The goal is marked complete/m,
  // 目标循环（goal loop）注入：<goal_round> … Round: 1/256 / <goal_complete> …
  /^<goal_(?:round|complete|start|stop|pause)>/m,
  // 时间线工作控制通知（继续/暂停/记录并 timeline_reply），不是交付需求。
  /^\s*时间线\s*[·•・]\s*工作控制/m,
];

/**
 * v2.8.0：AI 自己的「扩写/推演草稿」被当成用户需求抓进来。
 *
 * 线上 r-694/696/709/720 都是 enhance 模式的中间稿（"用户草稿很简短：…需要扩写成规格，
 * 但不能新增需求"），它们 role=user、看起来像需求，其实没有任何可交付对象。
 * 单个词容易误杀正常需求，所以要求同时命中 ≥2 个标记才判定为草稿。
 */
export const META_DRAFT_MARKERS = [
  '需要扩写成规格',
  '不能新增需求',
  '不能臆造业务事实',
  '保留专有名词',
  '用户草稿很简短',
  '用户给了一段草稿',
  '原文只是寒暄',
  'enhance mode',
  'expand into executable spec',
  'must not invent',
];

/** 这段文本是不是模型自己的扩写/推演草稿（而不是用户提的需求）。纯函数。 */
export function isMetaDraft(text) {
  const body = String(text ?? '');
  if (!body) return false;
  const hits = META_DRAFT_MARKERS.reduce((count, marker) => (body.toLowerCase().includes(marker) ? count + 1 : count), 0);
  return hits >= 2;
}

/**
 * v2.8.0：只有一个 token、没有任何动作或交付物的「裸片段」。
 *
 * 线上 r-693（`C:\DSH\GR KA CJ`）、r-760（裸 URL）、r-765（裸 session id）都被拆成了卡，
 * 验收标准只能靠猜。真正的需求一定会带动词或一句完整的话，所以这里只挡纯路径 /
 * 纯链接 / 纯会话 id，不动任何带中文或多个词的消息。
 */
export function isLowSignal(text) {
  const body = String(text ?? '').trim();
  if (!body) return true;
  if (/^session-[0-9a-fA-F-]{8,}$/.test(body)) return true;
  if (/^https?:\/\/\S+$/.test(body)) return true;
  // 裸路径允许中间有空格（`C:\DSH\GR KA CJ`），但只要出现中文或句子标点就说明它是一句话，
  // 不再是「只有一个路径」的低信号片段。
  const hasSentence = /[\u4e00-\u9fa5]|[。！？；，、]/.test(body);
  if (!hasSentence && /^[A-Za-z]:[\\/][^\r\n]{0,200}$/.test(body)) return true;
  if (!hasSentence && /^\/[^\r\n]{0,200}$/.test(body)) return true;
  return false;
}

/** 一段上下文块里同时出现多个才判定为注入文本，避免误杀用户正常提到这些词的句子。 */
export const NOTICE_MARKERS = [
  'Current DeepSeek Harness implementation checkout',
  'Current working directory:',
  'Approval prompts are disabled in this session',
  'You are the root agent.',
];

export function isHarnessNotice(text) {
  // 会话挖掘（lib/sessions.js）也复用这个判断；自噬通知与 Agent 转告必须和收件箱同口径，
  // 否则实时过滤挡住了，butler_scan_sessions 又会从旧归档里把它们挖回来。
  if (isSelfNotice(text) || isAgentRelay(text)) return true;
  if (NOTICE_PATTERNS.some((pattern) => pattern.test(text))) return true;
  if (isMetaDraft(text)) return true;
  const hits = NOTICE_MARKERS.reduce((count, marker) => (text.includes(marker) ? count + 1 : count), 0);
  return hits >= 2;
}

/**
 * QQ / IM 桥的消息来源前缀。
 *
 * `dsh-im` 把远程聊天（QQ 群、私聊）投进会话时，会在 `source` 上写 `rpcId`
 * （实测是 `qq-<uuid>`）与 `clientTimeZone`；桌面 Web UI 发出的消息只有
 * `{kind:'user'}`，没有 `rpcId`（内部唤醒用的是 `wake-fresh-…`，不在本表里）。
 * 所以「有 rpcId 且命中这些前缀」＝ 这条话来自聊天机器人，不是本机用户敲的。
 */
export const IM_RPC_PREFIXES = ['qq-', 'im-', 'wechat-', 'wx-', 'dingtalk-', 'telegram-', 'discord-'];

/** 命中即返回来源标记（便于日志与回执说清原因），否则 null。纯函数。 */
export function imSourceOf(message) {
  const source = message && typeof message === 'object' ? message.source : null;
  if (!source || typeof source !== 'object') return null;
  if (source.kind === 'im') return 'kind:im';
  const rpcId = typeof source.rpcId === 'string' ? source.rpcId.toLowerCase() : '';
  if (!rpcId) return null;
  const prefix = IM_RPC_PREFIXES.find((item) => rpcId.startsWith(item));
  return prefix ? `rpcId:${prefix.slice(0, -1)}` : null;
}

export function shouldCapture(message) {
  if (!message || message.role !== 'user') return false;
  // 聊天机器人自带会话，它的需求由它自己回答；搬进收件箱只会变成没人认领的卡。
  if (imSourceOf(message)) return false;
  const text = textOf(message).trim();
  if (text.length < 8) return false;
  if (isSelfNotice(text)) return false;
  if (isAgentRelay(text)) return false;
  if (isHarnessNotice(text)) return false;
  if (isLowSignal(text)) return false;
  if (text.startsWith('/')) return false;
  if (isChitchat(text)) return false;
  return true;
}

/**
 * 闲聊快筛（Router 的 Fast_Path，v2.0.0）。
 *
 * 为什么需要单独一条：`shouldCapture` 只管「该不该进收件箱」，但 Router 还要能
 * 一眼看出「这话不需要建卡，回一句就完事」。把闲聊与真需求分开，人才能知道
 * 系统是**故意没接活**，而不是漏了。
 */
export const CHITCHAT_PATTERNS = [
  /^(?:你好|您好|hi|hello|hey|在吗|在不在|早上好|中午好|下午好|晚上好|早安|晚安)[\s!！。~～?？]*$/i,
  /^(?:谢谢|多谢|感谢|辛苦|辛苦了|好的|好|嗯|恩|哦|噢|ok|okay|收到|明白了?|了解|知道了|行|可以|没问题|继续|好嘞)[\s!！。~～]*$/i,
  /^(?:哈+|呵+|嘿+|笑死|确实|太棒了|厉害|牛|不错|赞)[\s!！。~～]*$/i,
  /^[\p{Extended_Pictographic}\s]+$/u,
];

/** 这句话是不是闲聊（不需要建卡，回一句即可）。 */
export function isChitchat(text) {
  const body = String(text ?? '').trim();
  if (!body) return true;
  return CHITCHAT_PATTERNS.some((pattern) => pattern.test(body));
}

/**
 * 「继续把剩下的做完」这类没有新信息的指令。它在活里是有意义的（Worker 知道接着干），
 * 但作为**需求**没有任何可交付内容，建卡只会出来一张验收标准全是猜的卡。
 * 会话挖掘侧（`lib/sessions.js`）有自己的更严格词表，这里只留最小集合。
 */
const IDLE_INSTRUCTION_PATTERNS = [
  /^(?:继续|接着)(?:处理|完成|实施|执行)?[\u4e00-\u9fa5]{0,8}(?:任务|需求|工作|内容)[。.!！]?$/,
  /^(?:开始|开工|动手)(?:吧|了)?[。.!！]?$/,
];

/**
 * 把一条用户消息归类，供 Router / 巡查层判断「要不要接活」。
 * @returns {{kind:'requirement'|'chitchat'|'notice'|'command'|'message', reason:string}}
 */
export function classify(message) {
  const text = typeof message === 'string' ? message : textOf(message).trim();
  const body = String(text ?? '').trim();
  if (!body) return { kind: 'chitchat', reason: 'empty' };
  if (isSelfNotice(body)) return { kind: 'notice', reason: 'self-notice' };
  if (isAgentRelay(body)) return { kind: 'notice', reason: 'agent-relay' };
  if (isHarnessNotice(body)) return { kind: 'notice', reason: 'harness' };
  // 斜杠命令必须先判：/help 这类东西也是「单 token 无交付物」，但它是命令不是闲聊。
  if (body.startsWith('/')) return { kind: 'command', reason: 'slash' };
  if (isLowSignal(body)) return { kind: 'chitchat', reason: 'low-signal' };
  if (isChitchat(body)) return { kind: 'chitchat', reason: 'social' };
  if (body.length < 8) return { kind: 'chitchat', reason: 'too-short' };
  if (IDLE_INSTRUCTION_PATTERNS.some((pattern) => pattern.test(body))) return { kind: 'chitchat', reason: 'noise' };
  return { kind: 'requirement', reason: 'ok' };
}

export function clip(text, max = 4000) {
  const value = String(text ?? '');
  return value.length <= max ? value : `${value.slice(0, max - 1)}…`;
}

/** 粗粒度任务类型判定（关键词计分，平票按 KINDS 顺序）。 */
export function detectKind(text) {
  const source = String(text ?? '');
  const lower = source.toLowerCase();
  const scores = new Map(KINDS.map((kind) => [kind, 0]));
  // 同分时按「关键词第一次出现的位置」决胜：中文需求里动词通常在最前面
  // （「调研同业做法」前两个字就说明这是调研活，而句尾提到的「插件」只是对象）。
  const firstHit = new Map(KINDS.map((kind) => [kind, Number.POSITIVE_INFINITY]));
  for (const kind of KINDS) {
    let score = 0;
    for (const keyword of KIND_KEYWORDS[kind]) {
      const at = lower.indexOf(keyword);
      if (at === -1) continue;
      score += keyword.length >= 4 ? 2 : 1;
      if (at < (firstHit.get(kind) ?? Number.POSITIVE_INFINITY)) firstHit.set(kind, at);
    }
    scores.set(kind, score);
  }
  // 文件扩展名是比措辞更硬的信号：「给 src/hero.jsx 加暗黑模式开关」提的是代码文件，
  // 哪怕「暗黑模式」听起来像设计活，交付物也一定是改代码。
  for (const filePath of extractPaths(source)) {
    const ext = (/[.]([a-z0-9]+)$/i.exec(filePath)?.[1] ?? '').toLowerCase();
    if (CODE_EXT.has(ext)) scores.set('code', scores.get('code') + 3);
    else if (ext === 'md' || ext === 'mdx' || ext === 'txt') scores.set('doc', scores.get('doc') + 3);
  }
  // 零命中时按一般行政事务兜底，而不是默认塞给研发；带代码路径/技术关键词的仍按分数胜出。
  let best = { kind: 'admin', score: 0, at: Number.POSITIVE_INFINITY };
  for (const kind of KINDS) {
    const score = scores.get(kind) ?? 0;
    const at = firstHit.get(kind) ?? Number.POSITIVE_INFINITY;
    if (score > best.score || (score === best.score && score > 0 && at < best.at)) {
      best = { kind, score, at };
    }
  }
  return best.kind;
}

/** 抽取请求里提到的文件路径（去重、归一化、最多 12 条）。 */
export function extractPaths(text) {
  const source = String(text ?? '').replace(/\\\\/g, '/').replace(/\\/g, '/');
  const found = [];
  const seen = new Set();
  for (const match of source.matchAll(PATH_RE)) {
    let candidate = match[1].replace(/^\.\//, '').replace(/^\/+/, '');
    if (!candidate || seen.has(candidate)) continue;
    if (/^\d+(\.\d+)+$/.test(candidate)) continue;
    seen.add(candidate);
    found.push(candidate);
    if (found.length >= 12) break;
  }
  return found;
}

/** 从请求里挑一个「交付物里应该出现的锚点词」，作为 require 规则。 */
/** 去掉句首客套词，「请帮我加上暗黑模式开关」的锚点应该是「暗黑模式开关」。 */
const LEADING_FILLER = [
  '请帮我', '麻烦你', '麻烦', '帮我', '请你', '请', '帮忙', '我想', '我要', '需要', '现在', '然后',
  // 动词开头也要剥掉：require: 想匹配的是交付物里会出现的名词性锚点
  '加上', '加一个', '加个', '增加', '新增', '实现', '补充', '去掉', '删除', '修改', '改成', '写成', '做一个',
];

function trimLeadingFiller(word) {
  let out = word;
  let changed = true;
  while (changed) {
    changed = false;
    for (const filler of LEADING_FILLER) {
      if (out.length > filler.length + 2 && out.startsWith(filler)) {
        out = out.slice(filler.length);
        changed = true;
      }
    }
  }
  return out;
}

export function anchorOf(text) {
  const source = String(text ?? '');
  const chinese = [...source.matchAll(/[\u4e00-\u9fa5]{3,12}/g)]
    .map((match) => trimLeadingFiller(match[0]))
    .filter((word) => word.length >= 3 && !ANCHOR_STOPWORDS.has(word))
    .sort((a, b) => b.length - a.length);
  if (chinese.length > 0) return chinese[0];
  const ascii = [...source.matchAll(/[A-Za-z][A-Za-z0-9_-]{3,24}/g)]
    .map((match) => match[0])
    .filter((word) => !ANCHOR_STOPWORDS.has(word.toLowerCase()))
    .sort((a, b) => b.length - a.length);
  return ascii[0] ?? '';
}

/**
 * 生成验收标准（规则引擎 DSL，一行一条）。
 *
 * @param {string} text
 * @param {string} kind
 * @param {{paths?:string[], exists?:(relativePath:string)=>boolean}} [options]
 *        exists 传进来才可能生成 file: 规则（保持本函数纯粹）
 */
export function suggestAcceptance(text, kind = 'code', options = {}) {
  const paths = options.paths ?? [];
  const exists = typeof options.exists === 'function' ? options.exists : null;
  const lines = [];
  const min = MIN_BYTES[kind] ?? 300;
  lines.push(`min_bytes: ${min}`);
  const anchor = anchorOf(text);
  // v2.9.0：不再把「整句要求里的中文短语」变成 require 硬闸门。
  // 线上证据：自动拆出来的卡带 `require: 情绪或提问时不要硬套五段`，
  // 工件里不可能逐字出现这句话，于是闸门永远不过、卡永远卡在待自查。
  // 只有像标识符/英文关键词这种「工件里真的会原样出现」的锚点才做硬规则，
  // 中文短语降级为提示行（没有已知前缀 = 不机检，只给人看）。
  if (anchor && anchor.length >= 3) {
    if (/^[A-Za-z]/.test(anchor) || /[_\-./]/.test(anchor)) lines.push(`require: ${anchor}`);
    else lines.push(`参考锚点（不机检）：${anchor}`);
  }
  if (exists) {
    for (const path of paths.slice(0, 2)) {
      if (exists(path)) continue; // 已存在的文件做 file: 规则几乎必然通过，没有鉴别力
      lines.push(`file: ${path}`);
    }
  }
  // 返回字符串而非数组：验收标准一路流到 add_task → gates.js 的行解析器，
  // 数组会在那里被 String() 拼成逗号分隔的一行，规则就废了。
  return lines.join('\n');
}

const ENUM_RE = /^\s*(?:\d{1,2}[.、)]|[-*•])\s+(.{4,})$/;

/** 枚举型需求拆成多张卡；不是枚举就返回空数组（单卡）。 */
export function splitRequest(text) {
  const lines = String(text ?? '').split(/\r?\n/);
  const enumerated = [];
  for (const line of lines) {
    const match = ENUM_RE.exec(line);
    if (match) enumerated.push(match[1].trim());
  }
  // 枚举项全部保留，不在拆解阶段静默截断；是否超过单封上限由调用方按设置预检。
  if (enumerated.length >= 2) return enumerated;

  const flat = String(text ?? '').replace(/\r?\n/g, ' ');
  const chunks = flat
    .split(/[;；]/)
    .map((chunk) => chunk.trim())
    .filter((chunk) => chunk.length >= 6);
  if (chunks.length >= 2 && chunks.length <= 8) return chunks;
  return [];
}

/** 按类型挑一个启用中的角色；没有能力匹配就返回 null，交由调用方留队列（不任意回退）。 */
export function suggestRole(kind, roles = []) {
  const enabled = roles.filter((role) => role && role.enabled !== false);
  if (enabled.length === 0) return null;
  return enabled.find((role) => (Array.isArray(role.kinds) ? role.kinds.includes(kind) : role.kind === kind)) ?? null;
}

/** 把一条需求完整分析一遍（Router 与 UI 共用的入口）。 */
export function analyze(text, roles = [], options = {}) {
  const clipped = clip(text);
  const kind = detectKind(clipped);
  const paths = extractPaths(clipped);
  const acceptance = suggestAcceptance(clipped, kind, { paths, exists: options.exists });
  const subtasks = splitRequest(clipped);
  const role = suggestRole(kind, roles);
  return {
    kind,
    kindLabel: KIND_LABELS[kind] ?? kind,
    paths,
    acceptance,
    subtasks,
    role: role ? role.id : null,
    roleName: role ? role.name : null,
  };
}
