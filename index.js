/**
 * 先问后做（Clarify-First）M4 —— Host 半部。
 *
 * 注册：
 *   1. systemPrompt.section —— 行为守则；
 *   2. tools.register       —— present_survey 四象问卷工具（挂起等待点选）；
 *   3. commands.register    —— cf-survey（作答）、cf-settings（配置读写）、
 *                             cf-surveys（问卷列表，M4 支持客户端持久化合并）；
 *   4. Config               —— 官方 Standard Schema 形态（零依赖手写），
 *                             宿主通过 Config['~standard'].validate(config) 校验。
 *
 * M4：
 *   - Config 官方形态：手写 Standard Schema（version 1），带默认值填充与夹取；
 *   - 问卷列表持久化由 Client 侧 localStorage 完成，Host 运行期登记表仍作兜底；
 *   - C/D 象假设标注由工具结果结构 + 客户端卡片呈现承担。
 *
 * 全部零依赖，纯 ctx 服务；作答回路为已实证的 commands 通道。
 */

const TOOL_NAME = 'present_survey';
const COMMAND_NAME = 'cf-survey';
const SETTINGS_COMMAND = 'cf-settings';
const LIST_COMMAND = 'cf-surveys';
const DEFAULT_TIMEOUT_MS = 120000;
const DEFAULT_MAX_QUESTIONS = 5;
const CONSENSUS_CHOICES = ['确认执行', '修改后执行', '取消任务'];

const QUADRANT_TEXTS = {
  A: '是',
  B: '不是',
  C: '是也成立，不是也成立',
  D: '是也不成立，不是也不成立',
};

/** ---------------------------------------------------- Config（官方 Standard Schema 形态） */

function clampInteger(value, min, max, fallback) {
  const number = Number(value);
  return Number.isFinite(number) ? Math.min(max, Math.max(min, Math.round(number))) : fallback;
}

/**
 * Standard Schema v1：宿主 fiber.resolveConfig 会调用
 *   Config['~standard'].validate(config) → { value } 或 { issues }。
 * 无依赖手写，避开 M3 两次因 import schemastery 导致的激活失败。
 */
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

/** ---------------------------------------------------------------- 工具定义 */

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
/** 运行期登记表：callId → {title, mode, questionCount, status, createdAt, result?} */
const surveyLog = new Map();
let activeConfig = { maxQuestions: DEFAULT_MAX_QUESTIONS, timeoutMs: DEFAULT_TIMEOUT_MS };

function surveyKey(agent, callId) {
  return `${String(agent && agent.id !== undefined ? agent.id : '?')}#${callId}`;
}

function validateSurveyArgs(args) {
  const mode = args.mode === 'consensus' ? 'consensus' : 'survey';
  if (typeof args.title !== 'string' || args.title.trim().length === 0) {
    return 'title 必须是非空字符串';
  }
  if (mode === 'survey') {
    if (!Array.isArray(args.questions) || args.questions.length === 0) {
      return 'survey 模式必须提供非空 questions 数组';
    }
    if (args.questions.length > activeConfig.maxQuestions) {
      return `单轮题量上限为 ${activeConfig.maxQuestions} 题，收到 ${args.questions.length} 题；请分轮发出`;
    }
    for (const q of args.questions) {
      if (!q || typeof q.id !== 'string' || typeof q.statement !== 'string' || q.statement.trim().length === 0) {
        return '每个 question 需要 id 与非空 statement（可判定的陈述句）';
      }
      if (q.recommended !== undefined && !QUADRANT_TEXTS[q.recommended]) {
        return `recommended 必须是 A/B/C/D 之一，收到 ${JSON.stringify(q.recommended)}`;
      }
    }
    const ids = new Set(args.questions.map((q) => q.id));
    if (ids.size !== args.questions.length) return 'questions 的 id 不得重复';
  } else {
    if (!Array.isArray(args.decisions) || args.decisions.length === 0) {
      return 'consensus 模式必须提供非空 decisions 数组';
    }
  }
  return null;
}

/**
 * M5-b：按象生成后续指令，随工具结果返回给 Agent，闭环「C 标注假设 / D 重新命题」。
 * 不改动 answers 原结构，只追加 followup 字段（向后兼容）。
 */
function buildFollowup(answer, args) {
  if (!answer || answer.op !== 'submit' || !Array.isArray(answer.answers)) return undefined;
  const questions = Array.isArray(args.questions) ? args.questions : [];
  const byId = new Map(questions.map((q) => [q.id, q]));
  const instructions = [];
  for (const item of answer.answers) {
    const statement = byId.has(item.id) ? byId.get(item.id).statement : item.id;
    if (item.choice === 'C') {
      instructions.push(`【C 象·${item.id}】命题「${statement}」两可：须择一理解继续，并在共识卡中明确标注「本点两可，采用了 X 理解」。`);
    } else if (item.choice === 'D') {
      instructions.push(`【D 象·${item.id}】命题「${statement}」不适用/问错方向：不得按原命题继续，须换角度重新表述为可判定命题，再发一轮问卷追问。`);
    } else if (item.choice === null || item.choice === undefined) {
      instructions.push(`【跳过·${item.id}】未作答：按合理假设继续，并在共识卡中标注所采假设。`);
    }
  }
  if (instructions.length === 0) return undefined;
  return {
    hasPending: instructions.some((line) => line.startsWith('【D 象')),
    instructions,
  };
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
      callId: exec.callId,
      title: args.title,
      mode,
      questionCount: mode === 'survey' ? args.questions.length : 0,
      status: 'open',
      createdAt: Date.now(),
      timeoutMs,
    };
    surveyLog.set(exec.callId, logEntry);
    let resolveEntry;
    const answerPromise = new Promise((resolve) => {
      resolveEntry = resolve;
    });
    const entry = {
      survey, agent: exec.agent, resolve: resolveEntry, logEntry,
      remainingMs: timeoutMs,
      paused: false,
      timer: null,
      startedAt: Date.now(),
      settleTimeout() {
        if (pendingSurveys.get(key) !== entry) return;
        pendingSurveys.delete(key);
        logEntry.status = 'timeout';
        resolveEntry(null);
      },
    };
    // M6-c 暂停计时：timer 由 entry 持有，暂停时 clearTimeout + 冻结剩余时间。
    entry.timer = setTimeout(() => entry.settleTimeout(), timeoutMs);
    pendingSurveys.set(key, entry);
    try {
      const answer = await answerPromise;
      if (answer === null) {
        return {
          pending: true,
          surveyTitle: args.title,
          message: `问卷等待超时（${Math.round(timeoutMs / 1000)} 秒）无人作答。不得自行执行任务；应询问用户是继续等待、改为文字作答，还是取消问卷。`,
        };
      }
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

/** ------------------------------------------------------------ 命令（回传通道） */

function commandError(detail) {
  return { kind: 'error', text: `cf-survey：${detail}` };
}

const COMMAND_DEFINITION = {
  name: COMMAND_NAME,
  description: '提交「先问后做」问卷的作答或共识确认（由问卷卡片自动调用）',
  input: {
    hint: 'JSON：{"op":"submit","callId":"…","answers":[{"id":"…","choice":"A|B|C|D"}],"note":"…"} 或 {"op":"confirm","callId":"…","choice":"确认执行|修改后执行|取消任务"}',
  },
  recordInput: false,
  async handler({ agent, rawInput }) {
    let payload;
    try {
      payload = JSON.parse(rawInput);
    } catch {
      return commandError('参数不是合法 JSON');
    }
    if (!payload || typeof payload !== 'object') return commandError('参数必须是对象');
    const callId = typeof payload.callId === 'string' ? payload.callId : '';
    if (callId.length === 0) return commandError('缺少 callId');
    if (payload.op === 'submit') {
      if (!Array.isArray(payload.answers) || payload.answers.length === 0) {
        return commandError('submit 需要 answers 数组');
      }
      for (const answer of payload.answers) {
        if (!answer || typeof answer.id !== 'string') return commandError('answers 每项需要 id');
        if (answer.choice !== null && answer.choice !== undefined && !QUADRANT_TEXTS[answer.choice]) {
          return commandError(`choice 必须是 A/B/C/D 之一，收到 ${JSON.stringify(answer.choice)}`);
        }
      }
    } else if (payload.op === 'confirm') {
      if (!CONSENSUS_CHOICES.includes(payload.choice)) {
        return commandError(`confirm 的 choice 必须是 ${CONSENSUS_CHOICES.join('/')}`);
      }
    } else {
      return commandError(`未知 op：${String(payload.op)}`);
    }
    const key = surveyKey(agent, callId);
    let entry = pendingSurveys.get(key);
    if (!entry) {
      for (const [existingKey, candidate] of pendingSurveys) {
        if (existingKey.endsWith(`#${callId}`)) {
          entry = candidate;
          break;
        }
      }
    }
    if (!entry) return commandError('问卷不存在或已关闭（可能已超时）');
    entry.resolve(payload);
    return { kind: 'success', text: payload.op === 'submit' ? '问卷作答已提交' : '确认结果已提交' };
  },
};

/** 从 configEditor 读持久化的配置（override 优先于继承层），避免重启后读回默认值。 */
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
  } catch {
    return null;
  }
}

/** 设置命令：经 configEditor.edit 写回 patch（Config 为标准 schema，宿主会校验）。 */
const SETTINGS_COMMAND_DEFINITION = {
  name: SETTINGS_COMMAND,
  description: '读取或更新「先问后做」插件配置（题量上限、超时秒数）',
  input: { hint: 'JSON：{"op":"get"} 或 {"op":"set","maxQuestions":5,"timeoutSeconds":120}' },
  recordInput: false,
  async handler({ rawInput }) {
    let payload;
    try {
      payload = JSON.parse(rawInput || '{}');
    } catch {
      return commandError('参数不是合法 JSON');
    }
    const persisted = readPersistedConfig();
    const effective = persisted || activeConfig;
    if (!payload || payload.op === 'get') {
      return {
        kind: 'success',
        text: JSON.stringify({
          maxQuestions: effective.maxQuestions,
          timeoutSeconds: Math.round(effective.timeoutMs / 1000),
        }),
      };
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
      // 宿主契约：change(current, inherited) → next。这里返回完整校验后的配置。
      await editor.edit(entry, () => ({ maxQuestions: next.maxQuestions, timeoutMs: next.timeoutMs }));
      activeConfig = { maxQuestions: next.maxQuestions, timeoutMs: next.timeoutMs };
      return { kind: 'success', text: JSON.stringify({ maxQuestions: next.maxQuestions, timeoutSeconds: Math.round(next.timeoutMs / 1000) }) };
    } catch (error) {
      return commandError(`配置保存失败：${error && error.message ? error.message : String(error)}`);
    }
  },
};

/** 问卷列表命令：运行期登记表（客户端会与 localStorage 历史合并）。 */
const PAUSE_COMMAND = 'cf-survey-pause';

function findPendingByCallId(callId) {
  for (const [key, entry] of pendingSurveys) {
    if (key.endsWith(`#${callId}`)) return entry;
  }
  return undefined;
}

const PAUSE_COMMAND_DEFINITION = {
  name: PAUSE_COMMAND,
  description: '暂停/恢复/查询「先问后做」问卷的超时计时（防止来不及作答被关闭）',
  input: { hint: 'JSON：{"op":"pause"|"resume"|"status","callId":"…"}' },
  recordInput: false,
  async handler({ rawInput }) {
    let payload;
    try {
      payload = JSON.parse(rawInput || '{}');
    } catch {
      return commandError('参数不是合法 JSON');
    }
    const callId = payload && typeof payload.callId === 'string' ? payload.callId : '';
    if (callId.length === 0) return commandError('缺少 callId');
    const entry = findPendingByCallId(callId);
    if (!entry) return commandError('问卷不存在或已关闭（可能已超时）');
    const op = payload.op;
    if (op === 'status') {
      const remaining = entry.paused
        ? entry.remainingMs
        : Math.max(0, entry.remainingMs - (Date.now() - entry.startedAt));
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

/** ------------------------------------------------------ 行为守则（M4 版） */

const SECTION = {
  name: 'clarify-first:policy',
  order: 550,
  text: `【先问后做工作制度】
对用户提出的每个新任务（无论大小），一律执行以下流程，不得跳过：
1. 先调研：先用 web_search 就任务主题做全网搜索，弄清领域、常见做法与关键决策点；调研的产出是问题清单，不是最终答案。搜索不可用时说明情况并继续后续步骤。
2. 四象问卷：把所有拿不准的决策点写成可判定的命题（题干必须是陈述句），调用 present_survey 工具发出问卷（单轮题量不超过设置面板中的上限，超出分轮发出）。工具会自动为每题生成标准四象选项卡片：A「是」＝命题成立；B「不是」＝命题不成立；C「是也成立，不是也成立」＝正反两种理解都成立；D「是也不成立，不是也不成立」＝命题不适用、问错了方向。你只需提供命题，并可用 recommended 标注基于调研推荐的象限（附 rationale 一句话理由）。开放式大问题先拆解成多个命题；无法命题化的内容（命名、口味、特殊要求）不进问卷，在正文中列出请用户直接补充。
3. 按象处理答案（工具结果 answers[].choice）：A/B 记入共识；C 择一理解继续，并在共识中标注所采假设；D 换角度重新命题再发一轮问卷，不得强行执行。choice 为 null 的题视为跳过，按合理假设继续并在共识中标注。工具结果若含 followup.instructions，须逐条照办（C 标注假设、D 重新命题、跳过标注假设）；followup.hasPending=true 时表示存在 D 象，必须再发一轮问卷。仍有模糊就再次调用 present_survey，直到问清楚。
4. 共识与确认：问卷答完后，用简短文字汇总全部已确认决策与假设，然后调用 present_survey（mode:"consensus"，decisions 传入决策清单）发出共识确认卡。结果 {op:"confirm",choice:"确认执行"} 后才开始执行；choice 为「修改后执行」时按其 note 中的修改点回到第 2 步；「取消任务」则终止且不做任何改动。未得到「确认执行」不得产出最终成果或做任何改动。
5. 执行中出现新的不确定点，回到第 2 步先问后做。
6. 若 present_survey 返回 {pending:true,...}（超时无人作答），不得自行执行；询问用户是继续等待、改为文字作答，还是取消。
7. 逃生门：用户明确说「直接做 / 别问了」时可跳过本制度，但须先用一句话说明将采用的假设。`,
};

let moduleContext = null;

export const inject = ['systemPrompt', 'tools', 'commands'];

export function apply(ctx, config) {
  moduleContext = ctx;
  // config 已由宿主用 Config['~standard'].validate 校验并填充默认值。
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
