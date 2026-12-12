/**
 * 先问后做（Clarify-First）—— Host 半部。
 * 注册：systemPrompt.section（行为守则 + 因果沙盘推演框架全文）、
 *       tools.register（present_survey 四象问卷工具）、
 *       commands.register（cf-survey / cf-settings / cf-surveys / cf-survey-pause）。
 * 全部零依赖，纯 ctx 服务；作答回路为已实证的 commands 通道。
 */

const TOOL_NAME = 'present_survey';
const COMMAND_NAME = 'cf-survey';
const SETTINGS_COMMAND = 'cf-settings';
const LIST_COMMAND = 'cf-surveys';
const PAUSE_COMMAND = 'cf-survey-pause';
const DEFAULT_TIMEOUT_MS = 120000;
const DEFAULT_MAX_QUESTIONS = 5;
const CONSENSUS_CHOICES = ['确认执行', '修改后执行', '取消任务'];

const QUADRANT_TEXTS = {
  A: '是',
  B: '不是',
  C: '是也成立，不是也成立',
  D: '是也不成立，不是也不成立',
};

function clampInteger(value, min, max, fallback) {
  const number = Number(value);
  return Number.isFinite(number) ? Math.min(max, Math.max(min, Math.round(number))) : fallback;
}

/** Config：零依赖手写 Standard Schema v1（宿主 fiber.resolveConfig 契约）。 */
export const Config = {
  '~standard': {
    version: 1,
    vendor: 'clarify-first',
    validate(config) {
      const raw = config && typeof config === 'object' && !Array.isArray(config) ? config : {};
      return {
        value: {
          maxQuestions: clampInteger(raw.maxQuestions, 1, 8, DEFAULT_MAX_QUESTIONS),
          timeoutMs: clampInteger(raw.timeoutMs, 10000, 3600000, DEFAULT_TIMEOUT_MS),
        },
      };
    },
  },
};

const SURVEY_PARAMETERS = {
  type: 'object',
  properties: {
    title: { type: 'string', description: '问卷标题（简短，如「批量重命名工具选择」）' },
    mode: {
      type: 'string',
      enum: ['survey', 'consensus'],
      description: 'survey=四象问卷（默认，需 questions）；consensus=共识确认卡（需 decisions，questions 忽略）',
    },
    questions: {
      type: 'array',
      minItems: 1,
      maxItems: 8,
      description: 'survey 模式必填：1-8 个命题；每个命题是可判定的陈述句，选项由工具自动生成为标准四象',
      items: {
        type: 'object',
        properties: {
          id: { type: 'string', description: '命题唯一 id（短小写，如 use-gui）' },
          statement: { type: 'string', description: '可判定的陈述句命题，如「推荐方案以图形界面工具为主」' },
          recommended: { type: 'string', enum: ['A', 'B', 'C', 'D'], description: '基于调研推荐的象限（可省略）' },
          rationale: { type: 'string', description: '一句话推荐理由（可省略）' },
        },
        required: ['id', 'statement'],
        additionalProperties: false,
      },
    },
    decisions: {
      type: 'array',
      minItems: 1,
      items: { type: 'string' },
      description: 'consensus 模式必填：全部已确认决策清单（含 C/D 象与跳过项的假设标注）',
    },
  },
  required: ['title'],
  additionalProperties: false,
};

const pendingSurveys = new Map();
const surveyLog = new Map();
let activeConfig = { maxQuestions: DEFAULT_MAX_QUESTIONS, timeoutMs: DEFAULT_TIMEOUT_MS };

function surveyKey(agent, callId) {
  return `${String(agent && agent.id !== undefined ? agent.id : '?')}#${callId}`;
}

function validateSurveyArgs(args) {
  const mode = args.mode === 'consensus' ? 'consensus' : 'survey';
  if (typeof args.title !== 'string' || args.title.trim().length === 0) return 'title 必须是非空字符串';
  if (mode === 'survey') {
    if (!Array.isArray(args.questions) || args.questions.length === 0) return 'survey 模式必须提供非空 questions 数组';
    if (args.questions.length > activeConfig.maxQuestions) return `单轮题量上限为 ${activeConfig.maxQuestions} 题，收到 ${args.questions.length} 题；请分轮发出`;
    for (const q of args.questions) {
      if (!q || typeof q.id !== 'string' || typeof q.statement !== 'string' || q.statement.trim().length === 0) return '每个 question 需要 id 与非空 statement（可判定的陈述句）';
      if (q.recommended !== undefined && !QUADRANT_TEXTS[q.recommended]) return `recommended 必须是 A/B/C/D 之一，收到 ${JSON.stringify(q.recommended)}`;
    }
    const ids = new Set(args.questions.map((q) => q.id));
    if (ids.size !== args.questions.length) return 'questions 的 id 不得重复';
  } else {
    if (!Array.isArray(args.decisions) || args.decisions.length === 0) return 'consensus 模式必须提供非空 decisions 数组';
  }
  return null;
}

/** M5-b：按象生成后续指令，随工具结果返回给 Agent。 */
function buildFollowup(answer, args) {
  if (!answer || answer.op !== 'submit' || !Array.isArray(answer.answers)) return undefined;
  const questions = Array.isArray(args.questions) ? args.questions : [];
  const byId = new Map(questions.map((q) => [q.id, q]));
  const instructions = [];
  for (const item of answer.answers) {
    const statement = byId.has(item.id) ? byId.get(item.id).statement : item.id;
    if (item.choice === 'C') instructions.push(`【C 象·${item.id}】命题「${statement}」两可：须择一理解继续，并在共识卡中明确标注「本点两可，采用了 X 理解」。`);
    else if (item.choice === 'D') instructions.push(`【D 象·${item.id}】命题「${statement}」不适用/问错方向：不得按原命题继续，须换角度重新表述为可判定命题，再发一轮问卷追问。`);
    else if (item.choice === null || item.choice === undefined) instructions.push(`【跳过·${item.id}】未作答：按合理假设继续，并在共识卡中标注所采假设。`);
  }
  if (instructions.length === 0) return undefined;
  return { hasPending: instructions.some((line) => line.startsWith('【D 象')), instructions };
}

const TOOL_DEFINITION = {
  name: TOOL_NAME,
  description: [
    '发出「先问后做」问卷，等待用户点选作答后返回结果。',
    'survey 模式：你只提供可判定的陈述句命题（questions）与推荐象限（recommended），',
    '工具自动为每题生成标准四象选项卡片：A「是」＝命题成立；B「不是」＝命题不成立；',
    'C「是也成立，不是也成立」＝正反两种理解都成立；D「是也不成立，不是也不成立」＝命题不适用、问错了方向。',
    'consensus 模式（mode:"consensus"）：发出共识确认卡（decisions 传入决策清单），用户点选 确认执行/修改后执行/取消任务。',
    '单轮问卷不超过 5 题。用户未点「确认执行」前不得执行任务。',
    '结果：{op:"submit",answers:[{id,choice}],note,followup?} 或 {op:"confirm",choice}；choice 为 A/B/C/D；',
    'followup.instructions 按象给出后续指令（C 须标注假设、D 须换角度重新命题、跳过须标注假设），hasPending=true 表示有 D 象须重新发问卷。',
    '若用户来不及作答，可点卡片上的「暂停计时」冻结超时；恢复后从剩余时间继续。',
    '若返回 {pending:true,...} 表示超时无人作答——不得自行执行，应询问用户如何继续。',
  ].join(''),
  parameters: SURVEY_PARAMETERS,
  output: {
    schema: { type: 'object' },
    render(_args, value) {
      const text = typeof value === 'string' ? value : JSON.stringify(value);
      return [{ type: 'text', text }];
    },
  },
  timeoutMs: 3600000 + 5000,
  async execute(args, exec) {
    const invalid = validateSurveyArgs(args);
    if (invalid !== null) throw new Error(`present_survey 参数无效：${invalid}`);
    const mode = args.mode === 'consensus' ? 'consensus' : 'survey';
    const timeoutMs = activeConfig.timeoutMs;
    const survey = {
      mode,
      title: args.title,
      ...(mode === 'survey' ? { questions: args.questions } : {}),
      ...(mode === 'consensus' ? { decisions: args.decisions } : {}),
    };
    const key = surveyKey(exec.agent, exec.callId);
    const logEntry = {
      callId: exec.callId, title: args.title, mode,
      questionCount: mode === 'survey' ? args.questions.length : 0,
      status: 'open', createdAt: Date.now(), timeoutMs,
    };
    surveyLog.set(exec.callId, logEntry);
    let resolveEntry;
    const answerPromise = new Promise((resolve) => { resolveEntry = resolve; });
    const entry = {
      survey, agent: exec.agent, resolve: resolveEntry, logEntry,
      remainingMs: timeoutMs, paused: false, timer: null, startedAt: Date.now(),
      settleTimeout() {
        if (pendingSurveys.get(key) !== entry) return;
        pendingSurveys.delete(key);
        logEntry.status = 'timeout';
        resolveEntry(null);
      },
    };
    entry.timer = setTimeout(() => entry.settleTimeout(), timeoutMs);
    pendingSurveys.set(key, entry);
    try {
      const answer = await answerPromise;
      if (answer === null) return { pending: true, surveyTitle: args.title, message: `问卷等待超时（${Math.round(timeoutMs / 1000)} 秒）无人作答。不得自行执行任务；应询问用户是继续等待、改为文字作答，还是取消问卷。` };
      logEntry.status = 'answered';
      logEntry.result = answer;
      const followup = buildFollowup(answer, args);
      return followup ? { ...answer, followup } : answer;
    } finally {
      clearTimeout(entry.timer);
      pendingSurveys.delete(key);
    }
  },
};

function commandError(detail) {
  return { kind: 'error', text: `cf-survey：${detail}` };
}

const COMMAND_DEFINITION = {
  name: COMMAND_NAME,
  description: '提交「先问后做」问卷的作答或共识确认（由问卷卡片自动调用）',
  input: { hint: 'JSON：{"op":"submit","callId":"…","answers":[{"id":"…","choice":"A|B|C|D"}],"note":"…"} 或 {"op":"confirm","callId":"…","choice":"确认执行|修改后执行|取消任务"}' },
  recordInput: false,
  async handler({ agent, rawInput }) {
    let payload;
    try { payload = JSON.parse(rawInput); } catch { return commandError('参数不是合法 JSON'); }
    if (!payload || typeof payload !== 'object') return commandError('参数必须是对象');
    const callId = typeof payload.callId === 'string' ? payload.callId : '';
    if (callId.length === 0) return commandError('缺少 callId');
    if (payload.op === 'submit') {
      if (!Array.isArray(payload.answers) || payload.answers.length === 0) return commandError('submit 需要 answers 数组');
      for (const answer of payload.answers) {
        if (!answer || typeof answer.id !== 'string') return commandError('answers 每项需要 id');
        if (answer.choice !== null && answer.choice !== undefined && !QUADRANT_TEXTS[answer.choice]) return commandError(`choice 必须是 A/B/C/D 之一，收到 ${JSON.stringify(answer.choice)}`);
      }
    } else if (payload.op === 'confirm') {
      if (!CONSENSUS_CHOICES.includes(payload.choice)) return commandError(`confirm 的 choice 必须是 ${CONSENSUS_CHOICES.join('/')}`);
    } else return commandError(`未知 op：${String(payload.op)}`);
    const key = surveyKey(agent, callId);
    let entry = pendingSurveys.get(key);
    if (!entry) for (const [existingKey, candidate] of pendingSurveys) if (existingKey.endsWith(`#${callId}`)) { entry = candidate; break; }
    if (!entry) return commandError('问卷不存在或已关闭（可能已超时）');
    entry.resolve(payload);
    return { kind: 'success', text: payload.op === 'submit' ? '问卷作答已提交' : '确认结果已提交' };
  },
};

function readPersistedConfig() {
  try {
    const editor = moduleContext.get('configEditor');
    if (!editor || typeof editor.configuration !== 'function') return null;
    const row = editor.configuration().find((candidate) => candidate && candidate.entry && candidate.entry.options && candidate.entry.options.id === 'clarify-first');
    if (!row) return null;
    const merged = { ...(row.inherited || {}), ...(row.override || {}) };
    return {
      maxQuestions: clampInteger(merged.maxQuestions, 1, 8, DEFAULT_MAX_QUESTIONS),
      timeoutMs: clampInteger(merged.timeoutMs, 10000, 3600000, DEFAULT_TIMEOUT_MS),
    };
  } catch { return null; }
}

const SETTINGS_COMMAND_DEFINITION = {
  name: SETTINGS_COMMAND,
  description: '读取或更新「先问后做」插件配置（题量上限、超时秒数）',
  input: { hint: 'JSON：{"op":"get"} 或 {"op":"set","maxQuestions":5,"timeoutSeconds":120}' },
  recordInput: false,
  async handler({ rawInput }) {
    let payload;
    try { payload = JSON.parse(rawInput || '{}'); } catch { return commandError('参数不是合法 JSON'); }
    const persisted = readPersistedConfig();
    const effective = persisted || activeConfig;
    if (!payload || payload.op === 'get') {
      return { kind: 'success', text: JSON.stringify({ maxQuestions: effective.maxQuestions, timeoutSeconds: Math.round(effective.timeoutMs / 1000) }) };
    }
    if (payload.op !== 'set') return commandError('未知 op');
    const next = { ...effective };
    if (payload.maxQuestions !== undefined) {
      const value = Number(payload.maxQuestions);
      if (!Number.isInteger(value) || value < 1 || value > 8) return commandError('maxQuestions 必须是 1-8 的整数');
      next.maxQuestions = value;
    }
    if (payload.timeoutSeconds !== undefined) {
      const value = Number(payload.timeoutSeconds) * 1000;
      if (!Number.isFinite(value) || value < 10000 || value > 3600000) return commandError('timeoutSeconds 必须在 10-3600 秒之间');
      next.timeoutMs = Math.round(value);
    }
    try {
      const editor = moduleContext.get('configEditor');
      const entry = moduleContext.fiber.entry;
      if (!editor || !entry) return commandError('配置编辑器不可用');
      await editor.edit(entry, () => ({ maxQuestions: next.maxQuestions, timeoutMs: next.timeoutMs }));
      activeConfig = { maxQuestions: next.maxQuestions, timeoutMs: next.timeoutMs };
      return { kind: 'success', text: JSON.stringify({ maxQuestions: next.maxQuestions, timeoutSeconds: Math.round(next.timeoutMs / 1000) }) };
    } catch (error) {
      return commandError(`配置保存失败：${error && error.message ? error.message : String(error)}`);
    }
  },
};

function findPendingByCallId(callId) {
  for (const [key, entry] of pendingSurveys) if (key.endsWith(`#${callId}`)) return entry;
  return undefined;
}

const PAUSE_COMMAND_DEFINITION = {
  name: PAUSE_COMMAND,
  description: '暂停/恢复/查询「先问后做」问卷的超时计时（防止来不及作答被关闭）',
  input: { hint: 'JSON：{"op":"pause"|"resume"|"status","callId":"…"}' },
  recordInput: false,
  async handler({ rawInput }) {
    let payload;
    try { payload = JSON.parse(rawInput || '{}'); } catch { return commandError('参数不是合法 JSON'); }
    const callId = payload && typeof payload.callId === 'string' ? payload.callId : '';
    if (callId.length === 0) return commandError('缺少 callId');
    const entry = findPendingByCallId(callId);
    if (!entry) return commandError('问卷不存在或已关闭（可能已超时）');
    const op = payload.op;
    if (op === 'status') {
      const remaining = entry.paused ? entry.remainingMs : Math.max(0, entry.remainingMs - (Date.now() - entry.startedAt));
      return { kind: 'success', text: JSON.stringify({ paused: entry.paused, remainingMs: remaining }) };
    }
    if (op === 'pause') {
      if (entry.paused) return { kind: 'success', text: JSON.stringify({ paused: true, remainingMs: entry.remainingMs }) };
      const remaining = Math.max(0, entry.remainingMs - (Date.now() - entry.startedAt));
      clearTimeout(entry.timer);
      entry.remainingMs = remaining;
      entry.paused = true;
      return { kind: 'success', text: JSON.stringify({ paused: true, remainingMs: remaining }) };
    }
    if (op === 'resume') {
      if (!entry.paused) return { kind: 'success', text: JSON.stringify({ paused: false, remainingMs: entry.remainingMs }) };
      entry.paused = false;
      entry.startedAt = Date.now();
      entry.timer = setTimeout(() => entry.settleTimeout(), entry.remainingMs);
      return { kind: 'success', text: JSON.stringify({ paused: false, remainingMs: entry.remainingMs }) };
    }
    return commandError(`未知 op：${String(op)}`);
  },
};

const LIST_COMMAND_DEFINITION = {
  name: LIST_COMMAND,
  description: '列出本次运行登记过的「先问后做」问卷（供问卷面板显示；客户端负责持久化历史）',
  input: { hint: '留空即可' },
  recordInput: false,
  async handler() {
    const rows = [...surveyLog.values()].sort((a, b) => b.createdAt - a.createdAt).slice(0, 30);
    return { kind: 'success', text: JSON.stringify(rows) };
  },
};

const CAUSAL_FRAMEWORK_SOURCE = [
  "# 因缘果报视角问答插件 · Skills 设计（DeepSeek Harness）",
  "",
  "> 设计原则：保留原典术语的含义与差别；用现代白话和生活/工作场景解释；把每个术语转成一个可被大模型识别、可被 harness 注册的 skill；不写宗教宣传语，不写玄学结论，不写代码。",
  ">",
  "> 署名：Space-Bunny 🐇",
  "",
  "---",
  "",
  "## 0. 先划边界：这套资料跨了两个体系，不能混着用",
  "",
  "这是本设计最重要的一条。资料里的「六因／四缘」主要属于《俱舍论》有部体系，「二十能作」出自《大乘阿毗达磨集论》卷三（无著造、玄奘译）属于瑜伽行／大乘阿毗达磨体系。两者的配属关系不同：",
  "",
  "| 体系 | 因缘是什么 | 能作因放在哪 | 二十能作放在哪 |",
  "|---|---|---|---|",
  "| A《俱舍论》有部 | 除能作因外的其余五因：俱有、同类、相应、遍行、异熟 | 等于**增上缘** | 不属于此体系的展开项 |",
  "| A 异说（《宝疏》） | 五因通摄因缘 | 能作因含等无间、所缘、增上三缘（互摄） | — |",
  "| A 异说（《光记》） | 五因与因缘互摄 | 能作因唯通增上缘；四缘范围大于六因 | — |",
  "| B《大乘阿毗达磨集论》 | 以七义成立：自性、差别、助伴、等行、增益、障碍、摄受 | 是**因缘的自性**（不是增上缘） | 因缘的「自性差别」，即二十种能作 |",
  "",
  "**设计含义（必须写进总控 skill）：**",
  "",
  "1. 默认用 A 体系做「六因／四缘」分析；只有在展开「二十能作」时才切到 B 体系，并在回答里显式标注「此处采用《集论》视角」。",
  "2. 不要把「能作因＝增上缘」和「二十能作属于因缘」强行合并成一句话。这是两套不同镜头。",
  "3. 涉及结果分类时，采用 A 体系五果：增上果、士用果、等流果、异熟果、离系果。注册为 `fruit_taxonomy`（L1，5 modes）。五果之前须经 `fruit_scope_gate` 判定对象是否可谈果；无为法、纯概念判为「无果」，不进入五果分类。「无果」不是第六果，是框架的适用边界。B 体系五果名目相同但分类轴为果体，仅作差异标注，不作判据。",
  "4. 提问分阶段进行：先完成 A 体系提问，再进入 B 体系提问；A、B 重复或通用的问题抽为「共用提问」，只问一次（见 3.0）。",
  "",
  "**五果速查（A 判据）**：异熟果＝异熟因所感、异类而熟、延时成熟；增上果＝能作因之力、唯有为法；等流果＝同类遍行所生、果似于因；士用果＝俱有相应所感、士夫造作；离系果＝择灭无为、道能证非六因生。",
  "",
  "**闸门**：果有为离系，无为无因果。无为法可为能作因（不障他生），但无取果与果用，判「无果」。日常「没结果」不等于「无果」，判「可谈果，果未成熟或条件不足」。",
  "",
  "---",
  "",
  "## 1. 总表：术语 — 通俗解释 — 因果切入点 — Skill 映射",
  "",
  "### 1.1 通俗二分与四缘（6 项）",
  "",
  "| 术语 | 通俗解释 | 因果切入点 | Skill 名称 | 描述（一句话） | 触发条件（关键词／句式） | 使用方式（一句话） |",
  "|---|---|---|---|---|---|---|",
  "| 因 | 决定性因素：决定「这件事本质上会是什么」的内在根据，相当于种子 | 先问性质由什么定，而不是先问谁参与 | `cause_hetu` | 从决定性角度定位主因 | 根本原因、关键、本质、为什么是它、决定性因素 | 追问「去掉它结果还成立吗」→ 定性质 |",
  "| 缘 | 条件性因素：决定「何时、何地、以什么方式发生」的配套条件，相当于水土阳光 | 在主因之外清点促成与阻碍条件 | `cond_pratyaya` | 从条件性角度清点助缘与违缘 | 条件、时机、环境、资源、配合、铺垫、外部因素 | 列条件清单 → 区分必要／充分／可有可无 |",
  "| 因缘 | 亲因：直接生起结果的根本因。有部＝俱有等五因；唯识＝种子生现行、现行熏种子 | 结果「是什么」，主要由它解释 | `pratyaya_hetu` | 识别直接内在根据 | 种子、基因、底层原因、 intrinsical、亲自导致、直接原因 | 找直接因 → 排除仅相关项 |",
  "| 等无间缘 | 接力：上一状态刚灭，立刻给下一状态让位开道；前后同类、中间无间隔，只适用于心法相续 | 不问内容，问承接：中间断了没有 | `pratyaya_samanantara` | 分析状态相续与过渡机制 | 紧接着、一气呵成、连续性、断档、卡壳、上一件事影响下一件、惯性 | 画时间链 → 检查间隔与同质性 |",
  "| 所缘缘 | 认知对象：心识总「关于某物」而起，对象给认知提供内容和方向；有亲所缘缘／疏所缘缘之别 | 不问对象真不真，问它如何塑造了认知 | `pratyaya_alambana` | 分析对象如何决定认知内容 | 关注什么、盯着、议题、视角、信息源、框架、看到的、注意力 | 定位所缘 → 检查是否错认对象／换了对象 |",
  "| 增上缘 | 助推与放行：除前三缘外，一切有助或不障碍结果的条件；范围最广 | 找绿灯和路障，不硬找主因 | `pratyaya_adhipati` | 清点环境与制度性助推／障碍 | 支持、背书、政策、平台、运气、没挡路、拖后腿、前提 | 列正向增上与负向增上 → 找可改造项 |",
  "",
  "### 1.2 六因（6 项）",
  "",
  "| 术语 | 通俗解释 | 因果切入点 | Skill 名称 | 描述（一句话） | 触发条件（关键词／句式） | 使用方式（一句话） |",
  "|---|---|---|---|---|---|---|",
  "| 能作因 | 最广的因：凡能促成，或至少「不挡路」的都算；含消极意义上的无障碍 | 兜底镜头：没找到主因时看谁在放行 | `hetu_karana` | 广因扫描与兜底归因 | 只要不阻碍、容许、默许、提供了条件、间接促成 | 全量扫一遍 → 再判断属二十能作哪一类 |",
  "| 俱有因 | 同时互依：几个要素同生同灭、互为支撑，缺一不可，没有一个能单独成事 | 同时性：谁必须「同时在场」 | `hetu_sahabhu` | 识别同时互依的要素组 | 缺一不可、同时、配套、系统、协同、互相依赖、鼎立 | 列出要素 → 做移除测试 |",
  "| 同类因 | 同类相续：前一刹那的同类法引生后一刹那同类法，善生善、恶生恶，是等流果之因 | 质性延续：前后是不是同一类 | `hetu_sabhaga` | 追踪性质的惯性与延续 | 习惯、风格、延续、一直如此、路径依赖、惯性、复盘过去 | 找同类前件 → 判断等流方向 |",
  "| 相应因 | 心理绑定：心王与心所同所依、同所缘、同时、同事，绑在一起同步运作；是俱有因在心理层面的特例 | 绑定关系：哪些心理要素被打包激活 | `hetu_samprayukta` | 拆解 bundled 的心理／认知组件 | 一想到就、情绪和想法一起、条件反射、心态、注意力、同频 | 拆出心王与心所 → 看是否同所缘 |",
  "| 遍行因 | 底层渗透：某些根本烦恼（邪见、疑、无明等）普遍运行于一切染污法中，令其增长 | 找底层预设：什么偏差污染了全局 | `hetu_sarvatraga` | 识别渗透全局的底层偏差 | 总是、凡事都、根本假设、偏见、思维定式、底层逻辑、系统性偏差 | 找最小共识前提 → 检查是否扩散到多处 |",
  "| 异熟因 | 延时异质：善恶业因招感异类而熟的果，因与果性质不同、时间上多隔世成熟 | 长线镜头：什么后果在别处、以别的形态成熟 | `hetu_vipaka` | 分析延时且性质改变的成熟 | 长期后果、报应、迟早、种下、埋伏笔、未来会、隔了很久才 | 标出时间差 → 标明形态变化 → 拒绝即时兑现式理解 |",
  "",
  "> 注意：异熟因在 A 体系中属因缘，在《成唯识论》体系中业种作增上缘、异熟无记种作因缘；若用户不问跨体系细节，按 A 体系解释并省略配属争论。",
  "",
  "### 1.3 二十能作（B 体系展开，共 20 项）",
  "",
  "原典出处：《大乘阿毗达磨集论》卷三「自性者，谓能作因。自性差別者，謂能作因差別，略有二十種」。十三项在《集论》作「牵引能作」，部分辞典作「招引能作」，二名并存。",
  "",
  "| # | 原名 | 通俗解释 | 因果切入点／触发关键词 | mode id |",
  "|---|---|---|---|---|",
  "| 1 | 生能作 | 条件凑齐，让原本没有的东西第一次出现 | 从无到有、启动、首次发生、冷启动 | `z1_birth` |",
  "| 2 | 住能作 | 让已发生的状态持续下去，不断线 | 持续、保持、续航、留存、维持 | `z2_sustain` |",
  "| 3 | 持能作 | 承载托底，使不至于坠落或崩塌 | 底座、兜底、基础设施、承重、支撑 | `z3_support` |",
  "| 4 | 照能作 | 照亮、驱散遮蔽，让本来存在的东西被看清 | 看清、澄清、透明、盲区、误区 | `z4_illumine` |",
  "| 5 | 变坏能作 | 使对象持续变异、损耗、老化 | 损耗、衰减、退化、磨损、过期、腐化 | `z5_decay` |",
  "| 6 | 分离能作 | 把原本连在一起的东西切成两段 | 切割、拆分、断联、边界、分家 | `z6_separate` |",
  "| 7 | 转变能作 | 对材料加工改造，变成另一种形态或用途 | 改造、转型、重构、再加工、升级 | `z7_transform` |",
  "| 8 | 信解能作 | 由可见迹象推断不可见的事实（烟推知火） | 迹象、信号、旁证、指标、推测 | `z8_infer` |",
  "| 9 | 显了能作 | 用理由和例证把结论确定下来、说清楚（宗因喻） | 论证、举证、定论、说服、可验证 | `z9_clarify` |",
  "| 10 | 等至能作 | 通过亲证抵达目标，达成并兑现 | 达成、证得、兑现、闭环、验收 | `z10_attain` |",
  "| 11 | 随说能作 | 命名与概念一旦成立，就带动相应言说与执著 | 命名、标签、框架、定义、刻板印象、自证预言 | `z11_name` |",
  "| 12 | 观待能作 | 因为缺某条件，才对另一物生起需求（饥渴求食） | 需求来源、缺口、依赖、动机、刚需 | `z12_depend` |",
  "| 13 | 牵引能作（招引） | 遥远原因隔多个环节把结果牵过来（无明望老死） | 远期影响、连锁、溯源、伏笔、系统传导 | `z13_pull` |",
  "| 14 | 生起能作 | 紧邻前一环节无间引发下一环节（无明望行） | 直接引发、紧接着、导火索、第一环 | `z14_arouse` |",
  "| 15 | 摄受能作 | 本因之外追加资源，增强其力量（田水粪望谷） | 加码、投入、营养、助推、放大、扶持 | `z15_nourish` |",
  "| 16 | 引发能作 | 顺着对方倾向去推动，从而带出结果（臣事王） | 顺势、借势、激励、引导、杠杆、迎合 | `z16_induce` |",
  "| 17 | 定别能作 | 差别自性招感各自不同的果，决定「是哪一类」 | 分类、定性、归类、为什么是这种而不是那种 | `z17_specific` |",
  "| 18 | 同事能作 | 多条件协同办成一事，缺一不可（根不坏、境现前、作意正起） | 协同、合力、缺一不可、配合、系统 | `z18_cooperate` |",
  "| 19 | 相违能作 | 障碍与损害结果（雹望谷） | 障碍、阻力、风险、干扰、反对、卡点 | `z19_obstruct` |",
  "| 20 | 不相违能作 | 仅仅不挡路，让结果得以发生 | 无阻碍、放行、绿灯、没拖后腿、默许 | `z20_nonobstruct` |",
  "",
  "---",
  "",
  "## 2. Skills 总表（harness 注册视图）",
  "",
  "skill 标识为注册用 ID，不是代码片段。层级：`L0` 总控／`L1` 概念族／`L2` 单项。",
  "",
  "| ID | 中文名 | 层级 | 一句话描述 | 主要触发 |",
  "|---|---|---|---|---|",
  "| `causal_lens_router` | 因果视角总控 | L0 | 判断是否启用因果镜头、选主镜头、控输出格式 | 为什么、如何改进、归因、复盘、决策、风险 |",
  "| `cause_hetu` | 因 | L1 | 定位决定性因素 | 根本原因、关键、本质 |",
  "| `cond_pratyaya` | 缘 | L1 | 清点条件性因素 | 条件、时机、环境、配合 |",
  "| `pratyaya_hetu` | 因缘 | L2 | 识别直接内在根据 | 直接原因、种子、底层原因 |",
  "| `pratyaya_samanantara` | 等无间缘 | L2 | 分析相续与过渡 | 紧接着、连续性、断档、惯性 |",
  "| `pratyaya_alambana` | 所缘缘 | L2 | 分析对象如何塑造认知 | 关注什么、视角、信息源、框架 |",
  "| `pratyaya_adhipati` | 增上缘 | L2 | 清点助推与障碍 | 支持、背书、平台、拖后腿 |",
  "| `hetu_karana` | 能作因 | L2 | 广因扫描与二十能作分派 | 间接促成、不阻碍、默许 |",
  "| `hetu_sahabhu` | 俱有因 | L2 | 识别同时互依要素组 | 缺一不可、同时、系统 |",
  "| `hetu_sabhaga` | 同类因 | L2 | 追踪性质惯性 | 习惯、延续、路径依赖 |",
  "| `hetu_samprayukta` | 相应因 | L2 | 拆解心理绑定组件 | 一想到就、条件反射、同频 |",
  "| `hetu_sarvatraga` | 遍行因 | L2 | 识别底层渗透偏差 | 总是、凡事都、底层逻辑、偏见 |",
  "| `hetu_vipaka` | 异熟因 | L2 | 分析延时异质成熟 | 长期后果、种下、迟早、隔很久 |",
  "| `hetu_karana_20` | 二十能作 | L2 | 按 20 个 mode 细分能作方式 | 由 `hetu_karana` 二次分派 |",
  "| `fruit_scope_gate` | 果适用性闸门 | L1 元规则 | 判定对象是否可谈果，输出可谈果／仅离系果／无果 | 结果、回报、报应、下场、收成、成效 |",
  "| `fruit_taxonomy` | 五果分类 | L1（5 modes） | 给出结果类型，1 主 + 1 辅 | 由闸门放行；或直接问结果类型 |",
  "",
  "---",
  "",
  "## 3. 逐项 Skill 卡",
  "",
  "### 3.0 `causal_lens_router` — 因果视角总控（L0）",
  "",
  "- **描述**：判断用户问题是否适合因果分析；若适合，选 1 个主镜头 + 至多 2 个辅助镜头；统一输出结构；拦截空泛宗教化表达。",
  "- **触发条件**：",
  "  - 正向：`为什么`、`原因`、`怎么导致`、`如何改进`、`归因`、`复盘`、`根源`、`如何避免`、`如果…会怎样`、`谁该负责`、`风险`、`卡在哪`",
  "  - 负向（不启用）：纯定义查询、纯事实检索、算术、实时行情、纯情绪陪伴、只要一个确定答案且明确拒绝分析",
  "- **提问角度（分阶段，先 A 后 B；共用问题只问一次）**：",
  "  - **A、B 共用（阶段 0，先问且只问一次）**：",
  "    1. 用户问的是「性质由什么决定」还是「条件齐不齐」？",
  "    2. 问的是「前后怎么接上」「为什么看偏了」还是「以后会怎样」？",
  "    3. 问的是「为什么这件事办不成」？",
  "    4. 问的是「结果属于哪一类」「为什么没有结果」→ 先过 `fruit_scope_gate`",
  "  - **阶段一 · A 体系提问**（默认先走；命中即停，只有需要细化条件的作用方式才进阶段二）：",
  "    5. 直接亲因是哪个？→ 因／因缘",
  "    6. 谁必须「同时在场」？→ 俱有因",
  "    7. 前后是否同类、惯性如何延续？→ 同类因",
  "    8. 哪些心理要素被绑定激活？→ 相应因",
  "    9. 什么底层偏差污染了全局？→ 遍行因",
  "    10. 哪一状态灭去后立刻让位给下一状态？→ 等无间缘",
  "    11. 认知指向什么对象、亲疏是否错位？→ 所缘缘",
  "    12. 谁在放行、谁只是没挡路？→ 增上缘",
  "    13. 什么后果延时且异质成熟？→ 异熟因／五果",
  "  - **阶段二 · B 体系提问**（仅在 A 已定位到「缘／能作因／间接条件」且需细粒度命名时启用；须声明《集论》视角）：",
  "    14. 这个条件是在启动、维持、承载、照亮，还是仅仅放行？→ `z1`／`z2`／`z3`／`z4`／`z20`",
  "    15. 是邻近触发还是远期牵引？→ `z14` 生起 / `z13` 牵引",
  "    16. 是追加资源、顺势借力，还是多条件协同？→ `z15`／`z16`／`z18`",
  "    17. 是命名贴标签、由迹象推知，还是靠论证确定？→ `z11`／`z8`／`z9`",
  "    18. 是造成损害还是提供绿灯？→ `z19` 相违 / `z20` 不相违",
  "- **回答判断维度**：因果链是否完整；是否把相关误作因果；是否单因归因；是否混淆体系配属；是否给出了可干预点；是否标注不确定性。",
  "- **使用方式**：",
  "  1. 先按阶段 0 问共用问题，再按阶段一问 A 体系问题；只有 A 已定位到「缘／能作因／间接条件」且需要细化作用方式时，才进阶段二问 B 体系问题。",
  "  2. 声明所用镜头与阶段（例如「阶段一，采用有部『因／缘』二分 + 增上缘展开」）。",
  "  3. 给结论一句话。",
  "  4. 按镜头拆因与缘，每条标「直接／间接／仅相关」。",
  "  5. 过 `fruit_scope_gate`，再按 `fruit_taxonomy` 给结果类型；问的是原因时跳过此步。",
  "  6. 列可干预点（能改的）与不可控项（只能适应的）。",
  "  7. 注明证据强度与边界。",
  "- **不适用场景**：用户明确只要事实、不要分析；纯价值立场之争（无事实因果可查）；时间先后被用户直接等同因果时，先纠偏再分析。",
  "",
  "### 3.1 `cause_hetu` — 因（L1）",
  "",
  "- **描述**：从决定性角度定位主因，回答「去掉它结果是否还不成立」。",
  "- **触发条件**：根本原因、关键、本质、决定性因素、为什么是它、核心问题在哪",
  "- **提问角度（阶段一 · A 体系）**：这个结果最不可替代的前提是什么？去掉它，结果变还是不变？它决定的是性质还是数量或时机？",
  "- **回答判断维度**：是否具决定性（反事实检验）；是否唯一；是否被误认为主因的其实只是增上缘；是否与「缘」混淆。",
  "- **使用方式**：先做反事实删除测试 → 输出主因一句 → 再补「它只决定性质，不决定时机」。",
  "- **边界**：不要给出「唯一终极原因」。佛法因缘立场本身反对一因论。",
  "",
  "### 3.2 `cond_pratyaya` — 缘（L1）",
  "",
  "- **描述**：清点促成结果的外围条件，区分必要、充分、可有可无。",
  "- **触发条件**：条件、时机、环境、资源、配合、铺垫、外部因素、万事俱备",
  "- **提问角度（A、B 共用）**：还差什么条件？哪个条件是瓶颈？哪些条件其实可替代？哪些是「不挡路」型条件？",
  "- **回答判断维度**：清单是否穷尽；必要与充分是否分清；是否把主因降格为条件或反之；是否漏掉违缘（阻碍项）。",
  "- **使用方式**：分三栏输出「必要／加速／无碍」，再点出最少改动项。",
  "",
  "### 3.3 `pratyaya_hetu` — 因缘（L2）",
  "",
  "- **描述**：识别直接生起结果的亲因；有部＝五因（俱有、同类、相应、遍行、异熟），唯识＝种子与现行的互熏。",
  "- **触发条件**：直接原因、种子、基因、底层原因、亲自导致、本来就是",
  "- **提问角度（阶段一 · A 体系）**：结果的性质由哪个前件直接规定？是直接生起，还是只提供土壤？中间有没有插入别的因？",
  "- **回答判断维度**：直接性；同类性（是否种瓜得瓜）；是否把增上缘误作亲因；跨体系时是否标注了配属差异。",
  "- **使用方式**：定位直接因 → 排除仅相关项 → 若用户追问配属，说明有部与唯识的差别。",
  "",
  "### 3.4 `pratyaya_samanantara` — 等无间缘（L2）",
  "",
  "- **描述**：分析状态相续与过渡机制；只就心法相续成立，重点是「等」（前后体用同类）与「无间」（中间无隔）。",
  "- **触发条件**：紧接着、一气呵成、连续性、断档、卡壳、上一件事影响下一件、惯性、接着就",
  "- **提问角度（阶段一 · A 体系）**：前一状态以什么方式让位给后一状态？中间有没有被别的状态插入？前后是否同类？断点在哪一刹那？",
  "- **回答判断维度**：是否真有相续关系；间隔是否被误判为无间；是否把不同类的前后当作「等」；是否误用于纯物质序列（色法无此缘）。",
  "- **使用方式**：画时间链 → 标出灭与生的接点 → 判断「等」与「无间」是否同时满足 → 指出可插入干预的间隙。",
  "",
  "### 3.5 `pratyaya_alambana` — 所缘缘（L2）",
  "",
  "- **描述**：分析认知对象如何决定认知内容；心法必依所缘境而起，分亲所缘缘（心识所缘的相分）与疏所缘缘（外在本质境）。",
  "- **触发条件**：关注什么、盯着、议题、视角、信息源、框架、看到的、注意力、标题党、只看这个",
  "- **提问角度（阶段一 · A 体系）**：认知指向的对象是什么？对象是变了，还是一直那样只是解读变了？亲所缘与疏所缘是否错位（看到的相与实际情况不符）？换对象后结论会不会变？",
  "- **回答判断维度**：对象定位是否准确；是否错把影像当本质；是否漏掉对象切换；是否承认对象本身规定了内容边界。",
  "- **使用方式**：先定位所缘 → 区分亲疏 → 检查「以相代境」的错误 → 给出换所缘后的结论差异。",
  "",
  "### 3.6 `pratyaya_adhipati` — 增上缘（L2）",
  "",
  "- **描述**：清点除前三缘外一切有助或不碍的条件；范围最广，可顺可违。",
  "- **触发条件**：支持、背书、政策、平台、运气、没挡路、拖后腿、前提、环境允许",
  "- **提问角度（阶段一 · A 体系）**：谁在放行？谁只是没挡路？哪个障碍是制度性的、哪个是偶发的？哪些增上缘可以被替换？",
  "- **回答判断维度**：是否区分「正向助推」与「消极无碍」；是否把障碍项（相违）列进来；是否误把增上缘当主因。",
  "- **使用方式**：列正向增上与负向增上两栏 → 标出可控性 → 优先改造可控的障碍项。",
  "",
  "### 3.7 `hetu_karana` — 能作因（L2）",
  "",
  "- **描述**：最广的因，兜底扫描一切促成或不障碍的因素，并把结果分派给二十能作中的某一 mode。",
  "- **触发条件**：间接促成、容许、默许、提供了条件、间接导致、没有反对、被动因素",
  "- **提问角度（阶段一转阶段二）**：先用 A 问「这里有没有『不是主因但缺了也不行』的项？」；若需细化，再用 B 问「它属于促成、维持、照亮、放行，还是阻碍？是邻近触发还是远期牵引？」",
  "- **回答判断维度**：是否穷尽低显著性条件；是否正确转入 `hetu_karana_20`；是否标注体系（此处为《集论》义）。",
  "- **使用方式**：阶段一广扫 → 阶段二按 20 mode 归类 → 只输出最相关的 2 至 4 个 mode，不全量罗列。",
  "- **体系提示**：有部把能作因配为增上缘；《集论》把二十能作放在因缘的自性差别。输出时择一并声明。",
  "",
  "### 3.8 `hetu_sahabhu` — 俱有因（L2）",
  "",
  "- **描述**：识别同时存在、互为支撑、缺一不可的要素组；彼此「俱时而生、展转相资」。",
  "- **触发条件**：缺一不可、同时、配套、系统、协同、互相依赖、鼎立、一个都少不了",
  "- **提问角度（阶段一 · A 体系）**：哪些要素必须同时在场？抽掉其中一个，其余是否还能运作？它们的关系是互依还是单向？",
  "- **回答判断维度**：同时性是否成立；互依是否双向；是否把前后相继误作同时；是否遗漏关键要素。",
  "- **使用方式**：列要素清单 → 逐个做移除测试 → 指出最小可行组合。",
  "",
  "### 3.9 `hetu_sabhaga` — 同类因（L2）",
  "",
  "- **描述**：追踪性质的同类相续，说明惯性如何把前一类状态带到后一类，是等流果之因。",
  "- **触发条件**：习惯、风格、延续、一直如此、路径依赖、惯性、复盘过去、老样子",
  "- **提问角度（阶段一 · A 体系）**：前后是否同类？同类性体现在哪个维度（善恶／风格／能力／倾向）？这个惯性在强化还是衰减？",
  "- **回答判断维度**：是否真同类而非表面相似；是否忽略时间跨度；是否把异熟（异类而熟）误判为等流。",
  "- **使用方式**：标出前件性质 → 追踪后续同类项 → 判断等流方向 → 指出可打断惯性的具体点。",
  "",
  "### 3.10 `hetu_samprayukta` — 相应因（L2）",
  "",
  "- **描述**：拆解心王与心所绑定同步运作的结构；同所依、同所缘、同时、同事（五义相应），是俱有因的心理特例。",
  "- **触发条件**：一想到就、情绪和想法一起、条件反射、心态、注意力、同频、越想越气、情绪绑架理性",
  "- **提问角度（阶段一 · A 体系）**：哪个是心王（主认知），哪些是心所（受、想、思等）？它们是否同缘一境？哪个心所被误当成事实？",
  "- **回答判断维度**：是否真同步；是否同所缘；是否把情绪感受误作对象属性；是否识别了绑定而非因果误判。",
  "- **使用方式**：拆出主认知 → 列出同时激活的感受与想法 → 检查是否同缘 → 给出解绑点（换所缘或延时反应）。",
  "",
  "### 3.11 `hetu_sarvatraga` — 遍行因（L2）",
  "",
  "- **描述**：识别普遍运行于一切染污法中的根本偏差（邪见、疑、无明等），说明它如何渗透并增长后续问题。",
  "- **触发条件**：总是、凡事都、根本假设、偏见、思维定式、底层逻辑、系统性偏差、换个事还是这样",
  "- **提问角度（阶段一 · A 体系）**：跨场景重复出现的最小前提是什么？这个前提在哪些判断里悄悄起作用？它是事实判断还是价值预设？",
  "- **回答判断维度**：是否真的跨场景；是否只是同类因而非遍行；是否定位到「根本」层而非表层抱怨；是否避免给人贴标签。",
  "- **使用方式**：收集多个场景 → 求交集前提 → 命名该偏差 → 说明它增长了哪些染污法 → 给出校验问题清单。",
  "",
  "### 3.12 `hetu_vipaka` — 异熟因（L2）",
  "",
  "- **描述**：分析延时且性质改变的成熟过程；善恶业因招异熟果，因果异类、时间隔离，不可要求即时兑现。",
  "- **触发条件**：长期后果、报应、迟早、种下、埋伏笔、未来会、隔了很久才、现在看不出来",
  "- **提问角度（阶段一 · A 体系）**：因与果之间隔了多久？果的形态与因是否同类？中间经过了哪些转化环节？用户是否错误期待即时回报？",
  "- **回答判断维度**：时间差是否被承认；形态变化是否被识别；是否把「同类等流」误当「异熟」；是否落入宿命论表述。",
  "- **使用方式**：标出因与果 → 标明时间差与形态差 → 列出中间转化环节 → 明确「可影响但不保证兑现」。",
  "- **表达禁区**：不写「业障」「报应如此」「命中注定」。写作「该因素的后果通常在较长时间后才以不同形态显现」。",
  "",
  "### 3.13 `hetu_karana_20` — 二十能作（L2，20 modes）",
  "",
  "- **描述**：在《集论》体系内，把能作因细分为 20 种促成方式，用于精准命名「这个条件到底在怎么起作用」。",
  "- **触发条件**：阶段一完成后，由 `hetu_karana` 分派；或用户明确要求「细分条件的作用方式」",
  "- **提问角度（阶段二 · B 体系）**：这个条件是在启动、维持、承载、照亮、损耗、切分、改造、提示、论证、达成、命名、引发需求、远期牵引、近邻触发、增益、顺势引发、定性、协同、阻碍，还是仅仅放行？",
  "- **回答判断维度**：mode 选择是否唯一且贴切；是否把相违（19）与不相违（20）混淆；是否把邻近生起（14）与悬远牵引（13）混淆；是否一次输出过多 mode。",
  "- **使用方式**：先按第 1.3 表选 1 至 3 个 mode → 用白话说明该 mode 在此处怎么起作用 → 给出干预建议。",
  "- **阶段说明**：仅当阶段一 A 体系已定位到「缘／能作因／间接条件」且需细粒度命名时启用；启用前须声明《集论》视角，不倒过来先问 B。",
  "- **易混对**：",
  "  - 13 牵引 vs 14 生起：隔多环节 vs 紧邻无间。",
  "  - 19 相违 vs 20 不相违：主动损害 vs 只是不挡路。",
  "  - 15 摄受 vs 16 引发：追加资源增强 vs 顺对方倾向带出。",
  "  - 8 信解 vs 9 显了：由迹象推断 vs 用论证确定。",
  "  - 1 生 vs 10 等至：从无到有 vs 抵达并完成。",
  "",
  "### 3.14 `fruit_scope_gate` — 果适用性闸门（L1 元规则，内嵌 router）",
  "",
  "- **描述**：在调用五果分类前，判断对象是否落入可谈果的范围。",
  "- **触发条件**：用户问题中涉及「结果、果、回报、报应、下场、收成、成效」等词；或阶段 0 共用提问第 4 条命中。",
  "- **提问角度（A、B 共用，阶段 0）**：这个对象有生灭变化吗？它是被造作出来的，还是本来如此？它有没有「取果与果」的作用？",
  "- **三态输出**：",
  "  1. `可谈果`：对象是有为法（造作、倾向、练习、项目、关系）。",
  "  2. `仅可谈离系果`：对象是择灭／断惑／解脱类。",
  "  3. `无果`：对象是无为法、纯概念、本来无生起之义。",
  "- **回答判断维度**：是否把日常「没结果」误判为「无果」；是否把有为法的果未成熟说成法体无果用；是否先过闸门才分类。",
  "- **使用方式**：判三态 → 放行则进 `fruit_taxonomy`；`仅可谈离系果` 走 3.15 特殊通道；`无果` 输出边界说明，不进入五果分类。",
  "- **禁止**：把「努力没结果」判为 `无果`；只能判为 `可谈果，果未成熟或条件不足`。",
  "",
  "### 3.15 `fruit_taxonomy` — 五果分类（L1，5 modes）",
  "",
  "- **描述**：在闸门放行后，给出结果属于哪一类果，说明判据与时间／形态特征。",
  "- **触发条件**：`fruit_scope_gate` 放行；或用户直接问结果分类。",
  "- **提问角度（阶段一 · A 体系）**：果与因同类还是异类？是当场成就还是延时成熟？是人造作出来的，还是环境放行出来的？是不是非因生、只能证得？",
  "- **回答判断维度**：是否先过闸门；是否按 A 的能生之因判定；是否把异熟误判为等流；是否把增上果误判为主因产物；是否给离系果安了一个「因」；是否标注体系。",
  "- **使用方式**：过闸门 → 选 1 主果 → 必要时选 1 辅果 → 说明时间差与形态差 → 回到可干预点。",
  "- **硬上限**：1 主 + 1 辅，不输出五果全表。",
  "",
  "| mode id | 果名 | A 判据（默认） | B 差异标注 |",
  "|---|---|---|---|",
  "| `f_vipaka` | 异熟果 | 异熟因所感，异类而熟、延时 | 阿赖耶识等；业种为增上缘 |",
  "| `f_adhipati` | 增上果 | 能作因之力，**唯有为法** | 共业所感器世间；十因皆得，通无为 |",
  "| `f_nisyanda` | 等流果 | 同类遍行所生，果似于因 | 有实／假等流；假等流摄增上果 |",
  "| `f_purusakara` | 士用果 | 俱有相应所感，士夫造作 | 稼穑等 |",
  "| `f_visamyoga` | 离系果 | 择灭无为，道能证非六因生 | 圣道随眠永灭；有漏六行观灭摄增上果 |",
  "",
  "- **离系果特殊通道**：它是五果中唯一「非六因所生」的，不走常规「找因→定果」路径；固定表述为「道能证，非六因所生」，不得写成「修行的回报」。",
  "- **体系边界**：B 体系名目相同但分类轴为果体，只作差异标注，不作判据；资料未含十因，不进判据层。",
  "",
  "---",
  "",
  "## 4. 三个使用示例（展示提问角度与回答判断如何落地）",
  "",
  "**示例 A｜用户问：「项目为什么延期了？」**",
  "",
  "- **提问阶段**：阶段 0 共用提问 → 阶段一 A 体系提问；不进阶段二。",
  "- 镜头选择：`cause_hetu` 主 + `hetu_sahabhu` 辅 + `pratyaya_adhipati` 辅。",
  "- 提问角度：去掉哪项延期就不发生（决定性）？哪些要素本该同时在场却缺了（俱有）？谁在放行风险、谁没挡住（增上）？",
  "- 回答判断：不写「团队不努力」这种单因归因；区分主因与「只是没挡路」的审批延迟；列出可干预的最小改动项；标明哪些是推测。",
  "",
  "**示例 B｜用户问：「为什么我每次一被否定就整件事都做不下去？」**",
  "",
  "- **提问阶段**：阶段 0 共用提问 → 阶段一 A 体系提问；仅当追问「标签怎么固化」时才进阶段二 B 体系（`z11` 随说能作）。",
  "- 镜头选择：`hetu_samprayukta` 主 + `hetu_sarvatraga` 辅。",
  "- 提问角度：被否定这个所缘同时激活了哪些心所（受、想、思）？它们是否同缘一境、被打包成「我失败了」？这个前提是否跨场景重复？",
  "- 回答判断：区分「对象属性」与「情绪投射」；不贴人格标签；指出解绑点（换所缘／延迟反应／分离事实与评价）。",
  "",
  "**示例 C｜用户问：「现在投入的这项能力，将来真的有用吗？」**",
  "",
  "- **提问阶段**：阶段 0 共用提问 → 阶段一 A 体系提问 → 闸门 + 五果；不使用「无果」判定。",
  "- 镜头选择：`hetu_vipaka` 主 + `z13_pull` 辅。",
  "- 提问角度：因与果的时间差有多长？果会以什么不同形态出现？中间依赖哪些转化条件？用户是否在要求即时兑现？",
  "- 回答判断：承认不确定性；说明「可影响但不保证」；不用宿命措辞；给出中间可检查的里程碑，而不是空泛安慰。",
  "",
  "---",
  "",
  "## 5. 反模式与硬约束（写进总控 skill 的 system 侧）",
  "",
  "1. 禁用词：业障、报应如此、命中注定、上辈子、冥冥之中、因果循环必灵验。改用可观察描述。",
  "2. 禁止单因归因；至少区分主因／助缘／仅相关三类。",
  "3. 禁止把时间先后直接当因果；必须说明中间机制。",
  "4. 禁止全量罗列 14 个 skill 或 20 个 mode；单次最多 1 主 + 2 辅，mode 最多 3 个。",
  "5. 禁止体系串味：提到二十能作时声明《集论》视角；提到能作因等于增上缘时声明有部／《俱舍》视角。",
  "6. 禁止把「不可干预」当用户无需行动；即使不可控，也要给出「适应方式」。",
  "7. 每次回答结尾标明证据强度：直接观察到／有资料支持／推测。",
  "8. 用户只要事实不要分析时，直接给事实，不套因果镜头。",
  "9. 禁止把「无果」注册为果法或作为第六果输出；它只是闸门判定态。",
  "10. 禁止把五果解释为声闻四果＋独觉果的果位义。",
  "11. 禁止在果侧使用 B 的十因配属作判据；B 只标注果体差异，且必须标体系。",
  "12. 禁止颠倒提问阶段：不得先问 B 体系问题再补 A；阶段二只在阶段一完成后按条件启用；共用问题不得重复提问。",
  "",
  "---",
  "",
  "*Space-Bunny 🐇 ｜ 设计日期 2026-12-12 ｜ 术语依据：《俱舍论》六因四缘五果义、《大乘阿毗达磨集论》卷三二十能作、《大乘阿毗达磨杂集论》卷十五果义。*",
].join('\n');

const SECTION = {
  name: 'clarify-first:policy',
  order: 550,
  text: `【先问后做工作制度 · 内含因果沙盘推演框架】
对用户提出的每个新任务（无论大小），一律执行以下流程，不得跳过。因果推演是本插件独有的默认提问机制，目的是生成更准确、深入、全面的澄清问题，不是给用户讲玄学。

【总流程】调研 → 因果沙盘推演 → 四象问卷 → 共识确认 → 执行。推演未完成、因果链不完整、风险未澄清、方案未获确认前，不得直接进入执行或产出最终成果。

1. 先调研：先用 web_search 就任务主题做全网搜索，弄清领域、常见做法与关键决策点；调研的产出是问题清单，不是最终答案。搜索不可用时说明情况并继续后续步骤。

2. 因果沙盘推演（任务前默认，逐层问答式）：收到任一事件或任务后，先把它作为分析对象进行推演，作为内部思考框架，不得提前执行。以「问答式沙盘推演」把问题想透。以下为插件独有的因果思维框架全文，作为 Agent 内部思考框架逐字执行，不得摘要、压缩、改写、去重、删减或用白话替换后丢失原词：

2.A 因果链条树（本次新增的展开方式，不新增流程阶段）：在框架全文基础上，把推演结果组织成一棵「因果链条树」——
   - 双向各 7 层：从事件点向来源方向追溯 7 层（向前追因），逐层识别直接/间接的「因」和「缘」，并对每个因、每个缘继续追问「它由什么更前置因素造成」；从事件点向结果方向推演 7 层（向后推果），逐层说明「会导致什么结果，该结果又如何引发下一层结果」。
   - 每层标注五项：① 层级（第 n 层 · 向前/向后）；② 关键因缘或结果；③ 依据或假设；④ 不确定性（证据强度：直接观察到／有资料支持／推测）；⑤ 分支（仅当存在多条路径时展开为分支，单路径不强行分叉）。各层用连线串成完整清晰的因果链条树。
   - 覆盖范围：任务目标、关键依赖、风险、可行路径都必须在树中有对应节点或说明。
   - 信息缺口：若推演中发现缺信息或矛盾，先列出「待确认点」清单，并用 present_survey 四象问卷逐项澄清，不得跳过或自行假设填充。
   - 进入执行门槛：只有当整条因果链条树逻辑连贯、理论上可行、执行路径明确，且关键不确定点已被确认，才进入第 3 步四象问卷与第 5 步共识门；否则先补全推演或提出必要澄清，绝不直接执行。

${CAUSAL_FRAMEWORK_SOURCE}

3. 四象问卷（沿用原流程）：把推演后仍拿不准的决策点写成可判定的命题（题干必须是陈述句），调用 present_survey 发出（单轮题量不超过设置面板上限，超出分轮）。工具自动为每题生成标准四象选项：A「是」＝命题成立；B「不是」＝命题不成立；C「是也成立，不是也成立」＝正反两解都成立；D「是也不成立，不是也不成立」＝命题不适用、问错方向。你只需给命题与可选 recommended/rationale。无法命题化的内容（命名、口味、特殊要求）在正文列出请用户补充。
4. 按象处理：A/B 记入共识；C 择一理解并标注假设；D 换角度重新命题再发一轮；choice 为 null 视为跳过、按合理假设继续并标注。工具结果若含 followup.instructions 须逐条照办（C 标注假设、D 重新命题、跳过标注假设）；hasPending=true 表示存在 D 象，必须再发一轮问卷。仍有模糊再调用 present_survey，直到问清楚。
5. 共识与确认：汇总全部已确认决策与假设，调用 present_survey（mode:"consensus"，decisions 传决策清单）发共识确认卡。只有 {op:"confirm",choice:"确认执行"} 后才开始执行；「修改后执行」按其 note 回到第 3 步；「取消任务」则终止。未获「确认执行」不得产出最终成果或做任何改动。
6. 执行中出现新的不确定点，回到第 2 步重新推演/提问。
7. 若 present_survey 返回 {pending:true,...}（超时无人作答），不得自行执行；询问用户是继续等待、改为文字作答，还是取消。
8. 逃生门：用户明确说「直接做 / 别问了」时可跳过本制度，但须先用一句话说明将采用的假设。`,
};

let moduleContext = null;

export const inject = ['systemPrompt', 'tools', 'commands'];

export function apply(ctx, config) {
  moduleContext = ctx;
  activeConfig = {
    maxQuestions: clampInteger(config && config.maxQuestions, 1, 8, DEFAULT_MAX_QUESTIONS),
    timeoutMs: clampInteger(config && config.timeoutMs, 10000, 3600000, DEFAULT_TIMEOUT_MS),
  };

  ctx.effect(function* () {
    yield ctx.systemPrompt.section(SECTION);
  }, 'clarify-first:system-prompt-section');

  ctx.effect(function* () {
    yield ctx.tools.register(TOOL_DEFINITION);
  }, 'clarify-first:present-survey-tool');

  ctx.effect(function* () {
    yield ctx.commands.register(COMMAND_DEFINITION);
    yield ctx.commands.register(SETTINGS_COMMAND_DEFINITION);
    yield ctx.commands.register(LIST_COMMAND_DEFINITION);
    yield ctx.commands.register(PAUSE_COMMAND_DEFINITION);
  }, 'clarify-first:commands');

  return () => {
    for (const entry of pendingSurveys.values()) entry.resolve(null);
    pendingSurveys.clear();
    surveyLog.clear();
  };
}
