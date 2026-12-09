/**
 * 先问后做（Clarify-First）M3 —— Client 半部。
 *
 * 数据提取对照 @deepseek-ai/dsh-client-ui-tool 官方源码模式：
 *   - start 阶段：block.argsRaw 是参数 JSON 字符串；
 *   - result 阶段：block.call.argsRaw 回带参数，block.content 单文本块为结果 JSON。
 * 作答回路：卡片点选 → ctx.remote.commands.execute(sessionId, '/cf-survey {…}')。
 *
 * M3 四项：
 *   a. 显式锁定/解锁按钮（卡片本地状态；锁定禁改、解锁回改，不改会话记录）；
 *   b. 独立弹出窗口（window.open + 自带样式；不与主窗口实时同步，主题不联动）；
 *   c. 问卷列表（面板区域，数据源 /cf-surveys 命令返回的运行期登记表）；
 *   d. 设置面板（两个配置项，经 /cf-settings 命令读写插件 Config）。
 */

window.__ModuleLoader__.load({
  id: 'dsh-plugin-clarify-first',
  factory(require) {
    const React = require('react');

    const QUADRANTS = [
      { key: 'A', label: '是', meaning: '命题成立' },
      { key: 'B', label: '不是', meaning: '命题不成立' },
      { key: 'C', label: '是也成立，不是也成立', meaning: '正反两种理解都成立' },
      { key: 'D', label: '是也不成立，不是也不成立', meaning: '命题不适用、问错了方向' },
    ];
    const CHOICES = ['确认执行', '修改后执行', '取消任务'];

    /** ------------------------------------------------ 块数据提取（官方模式） */

    function parseMaybeJson(text) {
      if (typeof text !== 'string') return undefined;
      try {
        return JSON.parse(text);
      } catch {
        return undefined;
      }
    }

    /** 远程调用的返回值可能是 { ok, value } 包装，也可能是直接 execution；统一解包。 */
    function unwrapCommandReply(reply) {
      return reply && reply.value !== undefined ? reply.value : reply;
    }

    function isSurveyArgs(value) {
      return Boolean(value && typeof value === 'object' && typeof value.title === 'string'
        && (Array.isArray(value.questions) || Array.isArray(value.decisions)));
    }

    function isSurveyOutcome(value) {
      return Boolean(value && typeof value === 'object'
        && (value.op === 'submit' || value.op === 'confirm' || value.pending === true));
    }

    function extractBlockData(props) {
      const block = props && props.block;
      if (!block || typeof block !== 'object') return { phase: 'none' };
      if (block.phase === 'preparing') return { phase: 'preparing' };
      const settled = Object.prototype.hasOwnProperty.call(block, 'kind');
      const call = settled ? block.call : block;
      const args = call && typeof call.argsRaw === 'string' ? parseMaybeJson(call.argsRaw) : undefined;
      let settle;
      if (settled && Array.isArray(block.content) && block.content.length === 1 && block.content[0] && block.content[0].type === 'text') {
        settle = parseMaybeJson(block.content[0].text);
      }
      return {
        phase: settled ? 'result' : 'start',
        args: isSurveyArgs(args) ? args : undefined,
        settle: isSurveyOutcome(settle) ? settle : undefined,
        errorCode: settled && block.error && typeof block.error.code === 'string' ? block.error.code : undefined,
      };
    }

    function safeDeep(value, depth = 0, seen = new WeakSet()) {
      if (value === null) return 'null';
      const kind = typeof value;
      if (kind === 'function') return 'ƒ';
      if (kind === 'string') return JSON.stringify(value.length > 100 ? `${value.slice(0, 100)}…` : value);
      if (kind !== 'object') return String(value);
      if (seen.has(value)) return '[circular]';
      if (depth > 2) return '…';
      seen.add(value);
      const parts = Object.keys(value).slice(0, 30).map((key) => `${key}:${safeDeep(value[key], depth + 1, seen)}`);
      return Array.isArray(value) ? `[${parts.join(',')}]` : `{${parts.join(',')}}`;
    }

    function clip(text, max = 600) {
      return typeof text === 'string' && text.length > max ? `${text.slice(0, max)}…(截断)` : text;
    }

    /** ---------------------------------------------------------------- 样式 */

    const token = (name, fallback) => `var(${name}, ${fallback})`;
    const styles = {
      card: {
        border: `1px solid ${token('--dsw-alias-border-l2', 'rgba(128,128,128,0.35)')}`,
        borderRadius: 10,
        background: token('--dsw-alias-bg-module-platform', 'rgba(128,128,128,0.06)'),
        padding: '12px 14px', margin: '6px 0',
        color: token('--dsw-alias-label-primary', 'inherit'), fontSize: 15, lineHeight: 1.6, maxWidth: 620,
      },
      titleRow: { display: 'flex', alignItems: 'center', gap: 8, marginBottom: 10, fontWeight: 600, flexWrap: 'wrap', fontSize: 16 },
      chip: {
        fontSize: 12, padding: '1px 8px', borderRadius: 999,
        border: `1px solid ${token('--dsw-alias-border-l2', 'rgba(128,128,128,0.35)')}`,
        color: token('--dsw-alias-label-secondary', 'inherit'), fontWeight: 400,
      },
      question: { marginBottom: 14 },
      statementRow: { display: 'flex', alignItems: 'flex-start', gap: 8, marginBottom: 8 },
      questionNumber: {
        flex: '0 0 auto', minWidth: 24, height: 24, borderRadius: 6,
        display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
        background: token('--dsw-alias-interactive-bg-active', 'rgba(66,153,225,0.12)'),
        color: token('--dsw-alias-label-primary', 'inherit'), fontSize: 14, fontWeight: 700,
      },
      statement: { flex: 1, fontSize: 15, fontWeight: 600, lineHeight: 1.5 },
      grid: { display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 7 },
      option: {
        textAlign: 'left', padding: '8px 11px', borderRadius: 8,
        border: `1px solid ${token('--dsw-alias-border-l2', 'rgba(128,128,128,0.35)')}`,
        background: 'transparent', color: 'inherit', cursor: 'pointer', font: 'inherit', fontSize: 14, lineHeight: 1.45,
      },
      optionLocked: { opacity: 0.62, cursor: 'not-allowed' },
      optionSelected: {
        borderColor: token('--dsw-alias-focus-ring', '#4299e1'),
        background: token('--dsw-alias-interactive-bg-active', 'rgba(66,153,225,0.12)'),
      },
      recommendBadge: { fontSize: 13, color: token('--dsw-alias-label-secondary', 'inherit'), marginLeft: 4 },
      footer: { display: 'flex', gap: 8, marginTop: 12, alignItems: 'center', flexWrap: 'wrap' },
      primary: {
        padding: '6px 16px', borderRadius: 8, border: 'none',
        background: token('--dsw-alias-brand-primary', '#2b6cb0'),
        color: token('--dsw-alias-label-primary-foreground', '#fff'), cursor: 'pointer', font: 'inherit', fontSize: 14,
      },
      ghost: {
        padding: '6px 14px', borderRadius: 8,
        border: `1px solid ${token('--dsw-alias-border-l2', 'rgba(128,128,128,0.35)')}`,
        background: 'transparent', color: 'inherit', cursor: 'pointer', font: 'inherit', fontSize: 14,
      },
      ghostDisabled: { opacity: 0.45, cursor: 'not-allowed' },
      muted: { color: token('--dsw-alias-label-secondary', 'inherit'), fontSize: 13 },
      error: { color: '#c53030', fontSize: 13, marginTop: 6 },
      textarea: {
        width: '100%', marginTop: 8, borderRadius: 8,
        border: `1px solid ${token('--dsw-alias-border-l2', 'rgba(128,128,128,0.35)')}`,
        background: 'transparent', color: 'inherit', font: 'inherit', fontSize: 14, padding: '8px 10px', resize: 'vertical',
      },
      summaryRow: { display: 'flex', gap: 8, fontSize: 13, padding: '3px 0' },
      lockedBanner: {
        fontSize: 13, padding: '5px 10px', borderRadius: 6, marginTop: 8,
        background: token('--dsw-alias-interactive-bg-active', 'rgba(66,153,225,0.12)'),
        color: token('--dsw-alias-label-secondary', 'inherit'),
      },
      pauseBanner: {
        display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap',
        fontSize: 13, padding: '6px 10px', borderRadius: 8, marginTop: 8,
        border: `1px solid ${token('--dsw-alias-border-l2', 'rgba(128,128,128,0.35)')}`,
        color: token('--dsw-alias-label-secondary', 'inherit'),
      },
      countdown: { fontVariantNumeric: 'tabular-nums', fontWeight: 600, color: token('--dsw-alias-label-primary', 'inherit') },
      input: {
        padding: '4px 8px', borderRadius: 6, width: 90,
        border: `1px solid ${token('--dsw-alias-border-l2', 'rgba(128,128,128,0.35)')}`,
        background: 'transparent', color: 'inherit', font: 'inherit', fontSize: 13,
      },
      listRow: {
        display: 'flex', gap: 8, alignItems: 'center', padding: '7px 9px', marginBottom: 5,
        border: `1px solid ${token('--dsw-alias-border-l2', 'rgba(128,128,128,0.35)')}`,
        borderRadius: 8, fontSize: 12,
      },
      listScroll: {
        maxHeight: 300, overflowY: 'auto', overflowX: 'hidden', paddingRight: 4, marginTop: 4,
      },
      listToolbar: {
        display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', marginBottom: 8,
      },
      checkbox: {
        width: 15, height: 15, cursor: 'pointer', flex: '0 0 auto',
        accentColor: token('--dsw-alias-brand-primary', '#2b6cb0'),
      },
      deleteButton: {
        padding: '3px 9px', borderRadius: 6, cursor: 'pointer', font: 'inherit', fontSize: 12,
        border: `1px solid ${token('--dsw-alias-border-l2', 'rgba(128,128,128,0.35)')}`,
        background: 'transparent', color: '#c53030', flex: '0 0 auto',
      },
      dangerButton: {
        padding: '5px 12px', borderRadius: 8, cursor: 'pointer', font: 'inherit', fontSize: 13,
        border: 'none', background: '#c53030', color: '#fff',
      },
    };

    /** M4-a 持久化：客户端 localStorage（仅本浏览器，跨重启保留）。 */
    const STORAGE_KEY = 'clarify-first:survey-log:v1';
    const DELETED_KEY = 'clarify-first:survey-deleted:v1';
    const MAX_STORED = 50;

    /** 已删除问卷的墓碑：删除后卡片回放或 Host 合并都不会把它带回来。 */
    function loadDeletedIds() {
      try {
        const raw = window.localStorage.getItem(DELETED_KEY);
        const parsed = raw ? JSON.parse(raw) : [];
        return new Set(Array.isArray(parsed) ? parsed.filter((id) => typeof id === 'string') : []);
      } catch {
        return new Set();
      }
    }

    function addDeletedIds(ids) {
      try {
        const set = loadDeletedIds();
        for (const id of ids) if (typeof id === 'string') set.add(id);
        window.localStorage.setItem(DELETED_KEY, JSON.stringify([...set].slice(-500)));
      } catch {
        /* 存储不可用时静默降级 */
      }
    }

    function notifyLogUpdated() {
      try {
        window.dispatchEvent(new CustomEvent('cf-survey-log-updated'));
      } catch {
        /* 事件 API 不可用时轮询兜底仍生效 */
      }
    }

    function loadStoredLog() {
      try {
        const raw = window.localStorage.getItem(STORAGE_KEY);
        const parsed = raw ? JSON.parse(raw) : [];
        const deleted = loadDeletedIds();
        return Array.isArray(parsed)
          ? parsed.filter((row) => row && typeof row.callId === 'string' && !deleted.has(row.callId))
          : [];
      } catch {
        return [];
      }
    }

    function saveStoredLog(rows) {
      try {
        window.localStorage.setItem(STORAGE_KEY, JSON.stringify(rows.slice(0, MAX_STORED)));
      } catch {
        /* 存储不可用（隐私模式等）时静默降级为运行期列表 */
      }
    }

    function mergeLogRows(hostRows, storedRows) {
      const byId = new Map();
      const deleted = loadDeletedIds();
      for (const row of storedRows) if (row && typeof row.callId === 'string' && !deleted.has(row.callId)) byId.set(row.callId, row);
      for (const row of hostRows) if (row && typeof row.callId === 'string' && !deleted.has(row.callId)) byId.set(row.callId, row);
      return [...byId.values()].sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0)).slice(0, MAX_STORED);
    }

    /**
     * M4-a 修复：问卷卡片渲染时就把本次问卷登记进 localStorage。
     * 不依赖 sessionId / 命令通道 / Host 运行期内存，刷新回放即自动补齐历史。
     * args 来自 block.argsRaw（官方模式），settle 来自结果文本（可能未结算）。
     */
    function recordSurveyLocally(callId, args, settle, phase) {
      if (!callId || !args || typeof args.title !== 'string') return;
      if (loadDeletedIds().has(callId)) return;
      const stored = loadStoredLog();
      const existing = stored.find((row) => row.callId === callId);
      let status = existing ? existing.status : 'open';
      if (settle && settle.pending === true) status = 'timeout';
      else if (settle && (settle.op === 'submit' || settle.op === 'confirm')) status = 'answered';
      const row = {
        callId,
        title: args.title,
        mode: args.mode === 'consensus' ? 'consensus' : 'survey',
        questionCount: Array.isArray(args.questions) ? args.questions.length : 0,
        status,
        createdAt: existing ? existing.createdAt : Date.now(),
        ...(settle && settle.op === 'submit' ? { result: settle } : {}),
      };
      const next = mergeLogRows([row], stored.filter((entry) => entry.callId !== callId));
      saveStoredLog(next);
      notifyLogUpdated();
    }

    /** -------------------------------------------- 独立弹出窗口（M3-b / M4-b 主题联动） */

    /** M4-b：读取主窗口的 --dsw-alias-* 令牌计算值，注入弹窗实现明暗联动。 */
    const THEME_TOKENS = [
      '--dsw-alias-bg-base', '--dsw-alias-bg-layer-1', '--dsw-alias-bg-layer-2', '--dsw-alias-bg-overlay',
      '--dsw-alias-border-l1', '--dsw-alias-border-l2', '--dsw-alias-brand-primary',
      '--dsw-alias-label-primary', '--dsw-alias-label-secondary',
      '--dsw-alias-state-error-primary', '--dsw-alias-state-idle-primary',
      '--dsw-alias-state-success-primary', '--dsw-alias-state-warn-primary',
      '--dsw-specific-sidebar-fill',
    ];

    function collectThemeTokens() {
      try {
        const computed = window.getComputedStyle(document.documentElement);
        const tokens = {};
        for (const name of THEME_TOKENS) {
          const value = computed.getPropertyValue(name).trim();
          if (value) tokens[name] = value;
        }
        tokens['--cf-dark'] = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches ? '1' : '0';
        return tokens;
      } catch {
        return {};
      }
    }

    function openSurveyWindow({ title, mode, questions, decisions, callId, sessionId, ctx, getSelections, onSelectionSync }) {
      const win = window.open('', 'cf-survey-window', 'width=620,height=680,resizable=yes,scrollbars=yes');
      if (!win) return false;
      const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
      const quadrant = (q) => `<div style="font-size:12px;line-height:1.4"><b>${esc(q.key)}「${esc(q.label)}」</b><br><span style="opacity:.7">${esc(q.meaning)}</span></div>`;
      let body = `<h2 style="font-size:16px;margin:0 0 12px">📋 ${esc(title)}</h2>`;
      if (mode === 'consensus') {
        body += `<div style="font-size:13px;line-height:1.6">${decisions.map((d) => `<div>• ${esc(d)}</div>`).join('')}</div>`;
        body += `<div id="cfw-confirm" style="margin-top:16px;display:flex;gap:8px;flex-wrap:wrap"></div>`;
      } else {
        body += `<div id="cfw-questions"></div>`;
      }
      body += `<div id="cfw-pause" style="margin-top:10px;display:flex;gap:8px;align-items:center;font-size:13px"><button id="cfw-pause-btn" style="border:1px solid var(--cf-line,#cbd5e0);background:var(--cf-surface,#fff);color:inherit" onclick="sendPause()">⏸ 暂停计时</button><span id="cfw-pause-status">点击可冻结超时，防止来不及作答</span></div>`;
      body += `<div id="cfw-status" style="margin-top:14px;font-size:12px;opacity:.75"></div>`;
      const html = `<!doctype html><html lang="zh"><head><meta charset="utf-8"><title>${esc(title)} · 先问后做</title>
<style>body{margin:0;padding:18px;font-family:system-ui,-apple-system,"Segoe UI",sans-serif;background:var(--cf-bg,#f7f8fa);color:var(--cf-ink,#1a202c)}
button{font:inherit;cursor:pointer;border-radius:8px;padding:7px 12px;font-size:13px}
.opt{display:block;width:100%;text-align:left;margin:5px 0;border:1px solid var(--cf-line,#cbd5e0);background:var(--cf-surface,#fff);color:inherit}
.opt.sel{border-color:var(--cf-accent,#3182ce);background:var(--cf-active,#ebf4ff)}.q{margin-bottom:14px}.st{font-size:13px;margin-bottom:7px;font-weight:600}
#cfw-grid{display:grid;grid-template-columns:1fr 1fr;gap:6px}
#cfw-submit{margin-top:14px;border:none;background:var(--cf-accent,#2b6cb0);color:#fff}
#cfw-note{width:100%;margin-top:10px;padding:7px;border:1px solid var(--cf-line,#cbd5e0);border-radius:8px;font:inherit;font-size:12px;background:var(--cf-surface,#fff);color:inherit;box-sizing:border-box}</style>
</head><body>${body}
<script>
var selections={};
var questions=${JSON.stringify(questions)};
var choices=${JSON.stringify(CHOICES)};
var mode=${JSON.stringify(mode)};
var settled=false;
var timerPaused=false;
function send(payload){
  var status=document.getElementById('cfw-status');
  status.textContent='提交中…';
  settled=true;
  parent.postMessage({source:'cf-survey-window',payload:payload},'*');
}
function sendPause(){
  parent.postMessage({source:'cf-survey-window-pause',resume:timerPaused},'*');
}
function publishState(){
  if(settled)return;
  parent.postMessage({source:'cf-survey-window-state',selections:selections},'*');
}
function render(){
  var root=document.getElementById('cfw-questions');
  if(!root)return;
  root.innerHTML=questions.map(function(q){
    return '<div class="q"><div class="st">'+q.statement.replace(/</g,'&lt;')+'</div><div id="cfw-grid">'+
      ${JSON.stringify(QUADRANTS)}.map(function(o){
        return '<button class="opt'+(selections[q.id]===o.key?' sel':'')+'" onclick="pick(\\''+q.id+'\\',\\''+o.key+'\\')">'+quadrantHtml(o)+'</button>';
      }).join('')+'</div>'+(q.rationale?'<div style="font-size:11px;opacity:.7;margin-top:4px">推荐理由：'+q.rationale.replace(/</g,'&lt;')+'</div>':'')+'</div>';
  }).join('')+'<textarea id="cfw-note" rows="2" placeholder="补充说明（可留空）"></textarea><button id="cfw-submit" onclick="submitSurvey()">提交作答</button>';
}
function quadrantHtml(o){return '<b>'+o.key+'「'+o.label+'」</b>'+(o.key==='C'||o.key==='D'?'':'')+'<br><span style="opacity:.7">'+o.meaning+'</span>';}
function pick(id,key){if(settled)return;if(selections[id]===key)delete selections[id];else selections[id]=key;render();publishState();}
function submitSurvey(){
  var note=document.getElementById('cfw-note');
  send({op:'submit',callId:${JSON.stringify(callId)},answers:questions.map(function(q){return {id:q.id,choice:selections[q.id]||null};}),note:note&&note.value?note.value:undefined});
}
function applySync(sel){
  if(settled||!sel||typeof sel!=='object')return;
  selections={};
  for(var k in sel)if(sel[k]==='A'||sel[k]==='B'||sel[k]==='C'||sel[k]==='D')selections[k]=sel[k];
  render();
}
function renderConfirm(){
  var root=document.getElementById('cfw-confirm');
  if(!root)return;
  root.innerHTML=choices.map(function(c){
    return '<button style="'+(c==='确认执行'?'border:none;background:#2b6cb0;color:#fff':'border:1px solid #cbd5e0;background:#fff;color:inherit')+'" onclick="send({op:\\'confirm\\',callId:'+${JSON.stringify(callId)}+',choice:\\''+c+'\\'})">'+c+'</button>';
  }).join('');
}
window.addEventListener('message',function(e){
  var d=e.data;
  if(d&&d.source==='cf-survey-theme'&&d.tokens){
    var r=document.documentElement.style;
    for(var k in d.tokens)r.setProperty(k,d.tokens[k]);
    r.setProperty('--cf-bg',d.tokens['--dsw-alias-bg-layer-1']||d.tokens['--dsw-alias-bg-base']||'#f7f8fa');
    r.setProperty('--cf-ink',d.tokens['--dsw-alias-label-primary']||'#1a202c');
    r.setProperty('--cf-line',d.tokens['--dsw-alias-border-l2']||'#cbd5e0');
    r.setProperty('--cf-surface',d.tokens['--dsw-alias-bg-layer-2']||d.tokens['--dsw-alias-bg-overlay']||'#fff');
    r.setProperty('--cf-accent',d.tokens['--dsw-alias-brand-primary']||'#2b6cb0');
    r.setProperty('--cf-active',d.tokens['--dsw-alias-border-l1']||'rgba(66,153,225,.12)');
    document.body.style.colorScheme=d.tokens['--cf-dark']==='1'?'dark':'light';
  }
  if(d&&d.source==='cf-survey-window-sync'){
    applySync(d.selections);
    return;
  }
  if(d&&d.source==='cf-survey-window-pause-ack'){
    timerPaused=!!d.paused;
    var b=document.getElementById('cfw-pause-btn');
    var s=document.getElementById('cfw-pause-status');
    if(b)b.textContent=timerPaused?'▶ 恢复计时':'⏸ 暂停计时';
    if(s)s.textContent=timerPaused?'计时已暂停，暂停期间仍可作答':'点击可冻结超时，防止来不及作答';
    return;
  }
  if(e.data&&e.data.source==='cf-survey-window-ack'){document.getElementById('cfw-status').textContent=e.data.text||'已提交';}
});
if(mode==='consensus')renderConfirm();else render();
</script></body></html>`;
      win.document.open();
      win.document.write(html);
      win.document.close();
      // M4-b 主题联动：初始注入 + 明暗切换重发。
      const sendTheme = () => {
        try {
          win.postMessage({ source: 'cf-survey-theme', tokens: collectThemeTokens() }, '*');
        } catch {
          /* 窗口已关闭 */
        }
      };
      // M5-a 实时状态同步：把主窗口当前选中项推送给弹窗。
      const pushStateToWindow = () => {
        try {
          const selections = typeof getSelections === 'function' ? getSelections() : {};
          win.postMessage({ source: 'cf-survey-window-sync', selections: selections || {} }, '*');
        } catch {
          /* 窗口已关闭 */
        }
      };
      sendTheme();
      pushStateToWindow();
      let mediaQuery;
      try {
        mediaQuery = window.matchMedia ? window.matchMedia('(prefers-color-scheme: dark)') : null;
        if (mediaQuery && typeof mediaQuery.addEventListener === 'function') mediaQuery.addEventListener('change', sendTheme);
        else if (mediaQuery && typeof mediaQuery.addListener === 'function') mediaQuery.addListener(sendTheme);
      } catch {
        mediaQuery = null;
      }
      // 接收新窗口的提交，转发到已验证的 commands 通道（新窗口自身无宿主 ctx）。
      const onMessage = (event) => {
        const data = event.data;
        if (!data) return;
        if (data.source === 'cf-survey-window-theme-request') {
          sendTheme();
          return;
        }
        if (data.source === 'cf-survey-window-state') {
          // 弹窗点选 → 同步到主窗口卡片。
          if (typeof onSelectionSync === 'function') {
            try {
              onSelectionSync(data.selections && typeof data.selections === 'object' ? data.selections : {});
            } catch {
              /* 卡片已卸载 */
            }
          }
          return;
        }
        if (data.source === 'cf-survey-window-pause') {
          // 弹窗暂停/恢复 → 转发到 Host 命令，再把结果回显弹窗。
          const pauseRemote = ctx && ctx.remote;
          if (pauseRemote && pauseRemote.commands && typeof pauseRemote.commands.execute === 'function') {
            const op = data.resume ? 'resume' : 'pause';
            Promise.resolve(pauseRemote.commands.execute(sessionId, `/cf-survey-pause ${JSON.stringify({ op, callId })}`, []))
              .then((reply) => {
                const execution = unwrapCommandReply(reply);
                const parsed = execution && execution.result ? parseMaybeJson(execution.result.text) : null;
                win.postMessage({ source: 'cf-survey-window-pause-ack', paused: parsed ? parsed.paused === true : !data.resume }, '*');
              })
              .catch(() => win.postMessage({ source: 'cf-survey-window-pause-ack', paused: !data.resume }, '*'));
          }
          return;
        }
        if (data.source !== 'cf-survey-window' || !data.payload) return;
        const payload = data.payload;
        const remote = ctx && ctx.remote;
        if (!remote || !remote.commands || typeof remote.commands.execute !== 'function') {
          win.postMessage({ source: 'cf-survey-window-ack', text: '提交失败：命令通道不可用' }, '*');
          return;
        }
        Promise.resolve(remote.commands.execute(sessionId, `/cf-survey ${JSON.stringify(payload)}`, []))
          .then((reply) => {
            const execution = unwrapCommandReply(reply);
            if (reply && reply.ok === false) throw new Error(`远程调用失败：${JSON.stringify(reply).slice(0, 160)}`);
            if (!execution || !execution.result) throw new Error('命令无返回');
            const failed = execution.result.kind === 'error' ? execution.result.text : null;
            win.postMessage({ source: 'cf-survey-window-ack', text: failed || '已提交 ✓' }, '*');
          })
          .catch((error) => {
            win.postMessage({ source: 'cf-survey-window-ack', text: `提交失败：${error && error.message ? error.message : String(error)}` }, '*');
          });
      };
      window.addEventListener('message', onMessage);
      // 窗口关闭时移除监听（用轮询检测，避免依赖新窗口的 beforeunload 跨域问题）。
      const poll = setInterval(() => {
        if (win.closed) {
          clearInterval(poll);
          window.removeEventListener('message', onMessage);
          try {
            if (mediaQuery && typeof mediaQuery.removeEventListener === 'function') mediaQuery.removeEventListener('change', sendTheme);
            else if (mediaQuery && typeof mediaQuery.removeListener === 'function') mediaQuery.removeListener(sendTheme);
          } catch {
            /* 忽略清理异常 */
          }
        }
      }, 1000);
      return { win, pushState: pushStateToWindow };
    }

    /** ------------------------------------------------------------ 问卷卡片 */

    /** M6-c：暂停计时 hook（经 cf-survey-pause 命令；本地倒计时仅为展示，权威计时在 Host）。 */
    function usePauseTimer(ctx, sessionId, callId, enabled, timeoutMs) {
      const [paused, setPaused] = React.useState(false);
      const [remainingMs, setRemainingMs] = React.useState(timeoutMs);
      const [busy, setBusy] = React.useState(false);
      const [error, setError] = React.useState('');
      const baseRef = React.useRef({ remaining: timeoutMs, since: Date.now(), paused: false });

      async function invoke(op) {
        if (!ctx || !sessionId || !callId) return null;
        const remote = ctx.remote;
        if (!remote || !remote.commands || typeof remote.commands.execute !== 'function') throw new Error('命令通道不可用');
        const reply = await remote.commands.execute(sessionId, `/cf-survey-pause ${JSON.stringify({ op, callId })}`, []);
        const execution = unwrapCommandReply(reply);
        if (!execution || !execution.result) throw new Error('命令无返回');
        if (execution.result.kind === 'error') throw new Error(execution.result.text);
        return parseMaybeJson(execution.result.text) || {};
      }

      async function toggle() {
        setBusy(true);
        setError('');
        try {
          const value = await invoke(paused ? 'resume' : 'pause');
          const nextPaused = value && typeof value.paused === 'boolean' ? value.paused : !paused;
          const nextRemaining = value && typeof value.remainingMs === 'number' ? value.remainingMs : remainingMs;
          setPaused(nextPaused);
          setRemainingMs(nextRemaining);
          baseRef.current = { remaining: nextRemaining, since: Date.now(), paused: nextPaused };
        } catch (toggleError) {
          setError(toggleError && toggleError.message ? toggleError.message : String(toggleError));
        } finally {
          setBusy(false);
        }
      }

      React.useEffect(() => {
        if (!enabled) return;
        // 挂载时用 Host 的权威剩余时间校正本地估算（配置的超时值可能不是 120 秒）。
        let active = true;
        invoke('status')
          .then((value) => {
            if (!active || !value || typeof value.remainingMs !== 'number') return;
            const nextPaused = value.paused === true;
            setPaused(nextPaused);
            setRemainingMs(value.remainingMs);
            baseRef.current = { remaining: value.remainingMs, since: Date.now(), paused: nextPaused };
          })
          .catch(() => {});
        const tick = setInterval(() => {
          const base = baseRef.current;
          if (base.paused) return;
          setRemainingMs(Math.max(0, base.remaining - (Date.now() - base.since)));
        }, 1000);
        return () => {
          active = false;
          clearInterval(tick);
        };
      }, [enabled]);

      return { paused, remainingMs, busy, error, toggle };
    }

    function SurveyCard(props) {
      const { callId, sessionId } = props;
      const data = extractBlockData(props);
      const ctx = props && props.ctx;
      const [selections, setSelections] = React.useState({});
      const [note, setNote] = React.useState('');
      const [phase, setPhase] = React.useState('idle');
      const [error, setError] = React.useState('');
      const [locked, setLocked] = React.useState(false);
      const windowBridge = React.useRef(null);
      const selectionsRef = React.useRef(selections);
      selectionsRef.current = selections;
      const args = data.args;
      const settle = data.settle;
      const unanswered = Boolean(args) && !settle && data.phase !== 'preparing' && data.phase !== 'none';
      const timerState = usePauseTimer(ctx, sessionId, callId, unanswered, 120000);

      // M5-a：主窗口选中项变化时实时推给弹窗。
      React.useEffect(() => {
        const bridge = windowBridge.current;
        if (bridge && typeof bridge.pushState === 'function' && !bridge.win.closed) bridge.pushState();
      }, [selections]);

      // 问卷渲染即登记到本地历史（不依赖命令通道或 Host 内存；所有分支之前调用，Hooks 顺序稳定）。
      React.useEffect(() => {
        recordSurveyLocally(callId, args, settle, data.phase);
      }, [callId, args && args.title, settle && (settle.op || settle.pending), data.phase]);

      if (data.phase === 'preparing' || data.phase === 'none') {
        return React.createElement('div', { style: styles.card },
          React.createElement('div', { style: styles.titleRow }, '📋 ', React.createElement('span', { style: styles.muted }, '问卷准备中…')));
      }

      if (!args) {
        return React.createElement('div', { style: styles.card },
          React.createElement('div', { style: styles.muted }, '（先问后做问卷：调用参数不可读。'),
          React.createElement('div', { style: { ...styles.muted, wordBreak: 'break-all' } },
            `调试：phase=${data.phase} callId=${callId ? `${String(callId).slice(0, 8)}…` : '缺'} err=${data.errorCode || '无'} block=${clip(safeDeep(props.block))}`));
      }

      const mode = args.mode === 'consensus' ? 'consensus' : 'survey';
      const questions = Array.isArray(args.questions) ? args.questions : [];
      const decisions = Array.isArray(args.decisions) ? args.decisions : [];

      async function submit(payload) {
        if (!sessionId || !callId) {
          setError('无法定位会话或调用记录，请在对话中文字作答。');
          return;
        }
        setPhase('submitting');
        setError('');
        try {
          const remote = ctx && ctx.remote;
          const reply = remote && remote.commands && typeof remote.commands.execute === 'function'
            ? await remote.commands.execute(sessionId, `/cf-survey ${JSON.stringify(payload)}`, [])
            : undefined;
          if (reply === undefined) throw new Error('命令通道不可用或命令未注册');
          const execution = unwrapCommandReply(reply);
          if (reply && reply.ok === false) throw new Error(`远程调用失败：${JSON.stringify(reply).slice(0, 160)}`);
          if (!execution || !execution.result) throw new Error('命令无返回');
          if (execution.result.kind === 'error') throw new Error(execution.result.text);
          setPhase('done');
        } catch (submitError) {
          setPhase('idle');
          setError(`提交失败：${submitError && submitError.message ? submitError.message : String(submitError)}`);
        }
      }

      if (phase === 'done') {
        return React.createElement('div', { style: styles.card },
          React.createElement('div', { style: styles.titleRow }, '📋 ', args.title, React.createElement('span', { style: styles.chip }, '已提交 ✓')),
          React.createElement('div', { style: styles.muted }, '作答已写入会话，Agent 正在继续。'));
      }

      if (settle) {
        const rows = [];
        if (settle.op === 'confirm') rows.push(`共识确认：${settle.choice}`);
        else if (settle.pending === true) rows.push('等待超时，未收到作答。');
        else if (Array.isArray(settle.answers)) {
          for (const answer of settle.answers) {
            const question = questions.find((q) => q && q.id === answer.id);
            const statement = question && typeof question.statement === 'string' ? question.statement : answer.id || '?';
            const choice = answer.choice && QUADRANTS.find((q) => q.key === answer.choice);
            rows.push(`${choice ? `${choice.key}「${choice.label}」` : '跳过'} ← ${statement}`);
          }
        }
        if (typeof settle.note === 'string' && settle.note.length > 0) rows.push(`补充说明：${settle.note}`);
        // M4-d：C/D 象与跳过项的假设标注在摘要中显式呈现。
        const assumptions = [];
        if (Array.isArray(settle.answers)) {
          for (const answer of settle.answers) {
            if (answer.choice === 'C') assumptions.push(`${answer.id}：两可，后续按「择一理解继续」处理（假设已标注）`);
            else if (answer.choice === 'D') assumptions.push(`${answer.id}：命题不适用，后续须换角度重新命题`);
            else if (answer.choice === null || answer.choice === undefined) assumptions.push(`${answer.id}：跳过，按合理假设继续`);
          }
        }
        return React.createElement('div', { style: styles.card },
          React.createElement('div', { style: styles.titleRow }, mode === 'consensus' ? '🤝 ' : '📋 ', args.title,
            React.createElement('span', { style: styles.chip }, '已作答')),
          ...rows.map((row, index) => React.createElement('div', { key: index, style: styles.summaryRow }, row)),
          ...(assumptions.length > 0 ? [
            React.createElement('div', { key: 'assumptions', style: { ...styles.lockedBanner, marginTop: 8 } }, '⚠ 假设标注'),
            ...assumptions.map((text, index) => React.createElement('div', { key: `a${index}`, style: styles.muted }, `• ${text}`)),
          ] : []));
      }

      // M6-c 暂停计时条（未作答时显示；倒计时为展示，权威计时在 Host）。
      const pauseRow = unanswered
        ? React.createElement('div', { style: styles.pauseBanner },
            React.createElement('span', null, timerState.paused ? '⏸ 计时已暂停' : '⏱ 剩余时间：'),
            React.createElement('span', { style: styles.countdown }, `${Math.ceil(timerState.remainingMs / 1000)} 秒`),
            React.createElement('button', {
              style: styles.ghost,
              disabled: timerState.busy,
              onClick: () => timerState.toggle(),
            }, timerState.busy ? '处理中…' : timerState.paused ? '▶ 恢复计时' : '⏸ 暂停计时'),
            timerState.paused ? React.createElement('span', { style: styles.muted }, '暂停期间仍可点选与提交') : null,
            timerState.error ? React.createElement('span', { style: styles.error }, timerState.error) : null)
        : null;

      // 卡片头部工具条：锁定/解锁 + 独立窗口。
      const toolbar = React.createElement('div', { style: { ...styles.footer, marginTop: 0, marginBottom: 8 } },
        mode === 'survey'
          ? React.createElement('button', {
              style: locked ? styles.ghost : { ...styles.ghost, borderColor: token('--dsw-alias-focus-ring', '#4299e1') },
              onClick: () => setLocked((value) => !value),
            }, locked ? '🔓 解锁并修改' : '🔒 锁定作答')
          : null,
        React.createElement('button', {
          style: styles.ghost,
          onClick: () => {
            const bridge = openSurveyWindow({
              title: args.title, mode, questions, decisions, callId, sessionId, ctx,
              getSelections: () => selectionsRef.current,
              onSelectionSync: (synced) => {
                if (!locked) setSelections(synced);
              },
            });
            if (!bridge) setError('弹出窗口被浏览器拦截，请允许本站弹窗。');
            else windowBridge.current = bridge;
          },
        }, '↗ 独立窗口作答'));

      if (mode === 'consensus') {
        return React.createElement('div', { style: styles.card },
          React.createElement('div', { style: styles.titleRow }, '🤝 ', args.title, React.createElement('span', { style: styles.chip }, '共识确认')),
          ...decisions.map((decision, index) => React.createElement('div', { key: index, style: styles.summaryRow }, `• ${String(decision)}`)),
          pauseRow,
          toolbar,
          React.createElement('div', { style: styles.footer },
            CHOICES.map((choice) => React.createElement('button', {
              key: choice,
              style: choice === '确认执行' ? styles.primary : styles.ghost,
              disabled: phase === 'submitting',
              onClick: () => submit({ op: 'confirm', callId, choice }),
            }, choice))),
          error ? React.createElement('div', { style: styles.error }, error) : null);
      }

      return React.createElement('div', { style: styles.card },
        React.createElement('div', { style: styles.titleRow }, '📋 ', args.title,
          React.createElement('span', { style: styles.chip }, `${questions.length} 题 · 单选`),
          locked ? React.createElement('span', { style: styles.chip }, '🔒 已锁定') : null),
        pauseRow,
        toolbar,
        locked ? React.createElement('div', { style: styles.lockedBanner }, '问卷已锁定，选项不可修改；点「解锁并修改」可回改。') : null,
        ...questions.map((question, index) => {
          const selected = selections[question.id];
          return React.createElement('div', { key: question.id, style: styles.question },
            React.createElement('div', { style: styles.statementRow },
              React.createElement('span', { style: styles.questionNumber }, String(index + 1)),
              React.createElement('span', { style: styles.statement }, question.statement)),
            React.createElement('div', { style: styles.grid },
              QUADRANTS.map((quadrant) => {
                const recommended = question.recommended === quadrant.key;
                return React.createElement('button', {
                  key: quadrant.key,
                  style: { ...styles.option, ...(selected === quadrant.key ? styles.optionSelected : {}), ...(locked ? styles.optionLocked : {}) },
                  disabled: locked,
                  onClick: () => setSelections((current) => {
                    if (locked) return current;
                    const next = { ...current };
                    if (next[question.id] === quadrant.key) delete next[question.id];
                    else next[question.id] = quadrant.key;
                    return next;
                  }),
                },
                  React.createElement('div', null, `${quadrant.key}「${quadrant.label}」`, recommended ? React.createElement('span', { style: styles.recommendBadge }, '★ 推荐') : null),
                  React.createElement('div', { style: styles.muted }, quadrant.meaning));
              })),
            question.rationale ? React.createElement('div', { style: { ...styles.muted, marginTop: 4 } }, `推荐理由：${question.rationale}`) : null);
        }),
        React.createElement('textarea', {
          style: { ...styles.textarea, ...(locked ? { opacity: 0.6 } : {}) },
          rows: 2, disabled: locked,
          placeholder: '补充说明（可留空；未点选的题视为跳过，按假设继续）',
          value: note, onChange: (event) => setNote(event.target.value),
        }),
        // M4-d：C/D 象义提示（点选前明确「两可 / 不适用」的处理方式）。
        React.createElement('div', { style: { ...styles.lockedBanner, marginTop: 8 } },
          '四象说明：C＝两可（择一理解继续并标注假设）；D＝命题不适用（换角度重新命题）；未点选＝跳过（按合理假设继续）'),
        React.createElement('div', { style: styles.footer },
          React.createElement('button', {
            style: styles.primary,
            disabled: phase === 'submitting' || locked,
            onClick: () => submit({
              op: 'submit', callId,
              answers: questions.map((question) => ({ id: question.id, choice: selections[question.id] || null })),
              note: note.length > 0 ? note : undefined,
            }),
          }, phase === 'submitting' ? '提交中…' : locked ? '已锁定（先解锁）' : '提交作答'),
          React.createElement('span', { style: styles.muted }, locked ? '解锁后即可提交' : '再次点击已选选项可取消选择')),
        error ? React.createElement('div', { style: styles.error }, error) : null);
    }

    /** ------------------------------------------------------------- 面板区域 */

    function PanelIcon() {
      return React.createElement('svg', { width: 18, height: 18, viewBox: '0 0 64 64', 'aria-hidden': true },
        React.createElement('circle', { cx: 32, cy: 32, r: 29, fill: '#1a365d' }),
        React.createElement('path', { d: 'M32 3 A29 29 0 0 1 61 32 L32 32 Z', fill: '#FFFFFF' }),
        React.createElement('path', { d: 'M61 32 A29 29 0 0 1 32 61 L32 32 Z', fill: '#E8112D' }),
        React.createElement('path', { d: 'M32 61 A29 29 0 0 1 3 32 L32 32 Z', fill: '#A6CEDD' }),
        React.createElement('path', { d: 'M3 32 A29 29 0 0 1 32 3 L32 32 Z', fill: '#F2B600' }),
        React.createElement('circle', { cx: 32, cy: 32, r: 6, fill: '#ffffff' }));
    }

    /**
     * 面板会话 id 解析（修复「会话上下文不可用」）：
     * 宿主 MainPanel 用 renderSlot('main', {}, ...) 渲染，root-scope 的面板 props
     * 不含 sessionId（已从 AppFrame.tsx 实证）。改从 ctx.sessions.list 快照中
     * 找 mainView retain 计数 > 0 的会话（ui-session 的 isMain 判据），
     * 找不到再退回 Host 列表首项。全部读不到时返回 undefined 并显示本地历史。
     */
    function resolvePanelSessionId(ctx, props) {
      const direct = props && typeof props.sessionId === 'string' ? props.sessionId : undefined;
      if (direct && direct.length > 0) return direct;
      try {
        const sessions = ctx && ctx.sessions;
        const snapshot = sessions && sessions.list && typeof sessions.list.getSnapshot === 'function'
          ? sessions.list.getSnapshot()
          : undefined;
        if (snapshot && Array.isArray(snapshot.ids) && snapshot.byId) {
          for (const id of snapshot.ids) {
            const row = snapshot.byId[id];
            if (row && row.retainedBy && (row.retainedBy.mainView ?? 0) > 0) return String(id);
          }
          if (snapshot.ids.length > 0) return String(snapshot.ids[0]);
        }
      } catch {
        /* 会话服务不可用时保持降级 */
      }
      return undefined;
    }

    const SETTINGS_CACHE_KEY = 'clarify-first:settings-cache:v1';

    function loadSettingsCache() {
      try {
        const raw = window.localStorage.getItem(SETTINGS_CACHE_KEY);
        const value = raw ? JSON.parse(raw) : null;
        return value && typeof value === 'object' ? value : null;
      } catch {
        return null;
      }
    }

    function saveSettingsCache(value) {
      try {
        window.localStorage.setItem(SETTINGS_CACHE_KEY, JSON.stringify(value));
      } catch {
        /* 存储不可用时静默降级 */
      }
    }

    /** 设置面板（M3-d）：经 cf-settings 命令读写插件 Config。 */
    function SettingsForm({ ctx, sessionId }) {
      const cached = loadSettingsCache();
      const [maxQuestions, setMaxQuestions] = React.useState(() => String(cached && cached.maxQuestions || 5));
      const [timeoutSeconds, setTimeoutSeconds] = React.useState(() => String(cached && cached.timeoutSeconds || 120));
      const [status, setStatus] = React.useState('');
      const [busy, setBusy] = React.useState(false);

      async function call(payload) {
        const remote = ctx && ctx.remote;
        if (!remote || !remote.commands || typeof remote.commands.execute !== 'function') throw new Error('命令通道不可用');
        const reply = await remote.commands.execute(sessionId, `/cf-settings ${JSON.stringify(payload)}`, []);
        const execution = unwrapCommandReply(reply);
        if (execution === undefined || execution === null) throw new Error('命令未解析');
        if (reply && reply.ok === false) throw new Error('远程调用失败');
        if (!execution.result || execution.result.kind === 'error') throw new Error(execution.result ? execution.result.text : '命令无返回');
        const parsed = parseMaybeJson(execution.result.text);
        if (!parsed) throw new Error('返回解析失败');
        return parsed;
      }

      React.useEffect(() => {
        if (!sessionId) return;
        call({ op: 'get' })
          .then((value) => {
            if (typeof value.maxQuestions === 'number') setMaxQuestions(String(value.maxQuestions));
            if (typeof value.timeoutSeconds === 'number') setTimeoutSeconds(String(value.timeoutSeconds));
            if (typeof value.maxQuestions === 'number' && typeof value.timeoutSeconds === 'number') {
              saveSettingsCache({ maxQuestions: value.maxQuestions, timeoutSeconds: value.timeoutSeconds });
            }
          })
          .catch(() => {});
      }, [sessionId]);

      async function save() {
        setBusy(true);
        setStatus('');
        try {
          const value = await call({ op: 'set', maxQuestions: Number(maxQuestions), timeoutSeconds: Number(timeoutSeconds) });
          if (value && typeof value.maxQuestions === 'number' && typeof value.timeoutSeconds === 'number') {
            saveSettingsCache({ maxQuestions: value.maxQuestions, timeoutSeconds: value.timeoutSeconds });
          }
          setStatus(`已保存：题量上限 ${value.maxQuestions} 题、超时 ${value.timeoutSeconds} 秒`);
        } catch (error) {
          setStatus(`保存失败：${error && error.message ? error.message : String(error)}（值已存本地缓存）`);
          try {
            saveSettingsCache({ maxQuestions: Number(maxQuestions), timeoutSeconds: Number(timeoutSeconds) });
          } catch {
            /* 忽略 */
          }
        } finally {
          setBusy(false);
        }
      }

      return React.createElement('div', { style: { padding: '10px 0', borderTop: `1px solid ${token('--dsw-alias-border-l2', 'rgba(128,128,128,0.35)')}`, marginTop: 12 } },
        React.createElement('div', { style: { fontWeight: 600, marginBottom: 8 } }, '⚙ 设置'),
        React.createElement('div', { style: { display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' } },
          React.createElement('label', { style: styles.muted }, '单轮题量上限',
            React.createElement('input', { style: styles.input, type: 'number', min: 1, max: 8, value: maxQuestions,
              onChange: (event) => setMaxQuestions(event.target.value) })),
          React.createElement('label', { style: styles.muted }, '问卷超时（秒）',
            React.createElement('input', { style: styles.input, type: 'number', min: 10, max: 3600, value: timeoutSeconds,
              onChange: (event) => setTimeoutSeconds(event.target.value) })),
          React.createElement('button', { style: styles.primary, disabled: busy, onClick: save }, busy ? '保存中…' : '保存')),
        status ? React.createElement('div', { style: { ...styles.muted, marginTop: 6 } }, status) : null);
    }

    /** 问卷列表（M3-c）：运行期登记表 + localStorage 历史，合并展示。 */
    function SurveyList({ ctx, sessionId }) {
      const [rows, setRows] = React.useState(() => loadStoredLog());
      const [status, setStatus] = React.useState('加载中…');
      const [selected, setSelected] = React.useState(() => new Set());
      const [pendingDelete, setPendingDelete] = React.useState(null); // { ids: string[], titles: string[] }

      React.useEffect(() => {
        // 本地历史先显示，并订阅卡片登记事件/定时重读（卡片登记是异步的）。
        const refreshLocal = () => setRows(loadStoredLog());
        refreshLocal();
        try {
          window.addEventListener('cf-survey-log-updated', refreshLocal);
        } catch {
          /* 忽略 */
        }
        const poll = setInterval(refreshLocal, 3000);
        return () => {
          clearInterval(poll);
          try {
            window.removeEventListener('cf-survey-log-updated', refreshLocal);
          } catch {
            /* 忽略 */
          }
        };
      }, []);

      React.useEffect(() => {
        // M4-a：再与 Host 运行期登记表合并（有 sessionId 时）。
        if (!sessionId) {
          setStatus('暂无法读取运行期问卷记录（会话服务不可用）；仅显示本地历史。');
          return;
        }
        const remote = ctx && ctx.remote;
        if (!remote || !remote.commands || typeof remote.commands.execute !== 'function') {
          setStatus('命令通道不可用；仅显示本地历史。');
          return;
        }
        Promise.resolve(remote.commands.execute(sessionId, '/cf-surveys', []))
          .then((reply) => {
            const execution = unwrapCommandReply(reply);
            if (reply && reply.ok === false) throw new Error(`远程调用失败：${JSON.stringify(reply).slice(0, 160)}`);
            if (!execution || !execution.result) throw new Error('命令无返回');
            if (execution.result.kind === 'error') throw new Error(execution.result.text);
            const hostRows = execution && execution.result ? parseMaybeJson(execution.result.text) : undefined;
            const merged = mergeLogRows(Array.isArray(hostRows) ? hostRows : [], loadStoredLog());
            setRows(merged);
            saveStoredLog(merged);
            setStatus(merged.length === 0 ? '还没有问卷记录。' : '');
          })
          .catch((error) => setStatus(`读取失败（显示本地历史）：${error && error.message ? error.message : String(error)}`));
      }, [sessionId]);

      // 删除后清理勾选状态，防止残留 id 影响后续操作。
      React.useEffect(() => {
        setSelected((prev) => {
          const valid = new Set(rows.map((row) => row.callId));
          const next = new Set([...prev].filter((id) => valid.has(id)));
          return next.size === prev.size ? prev : next;
        });
      }, [rows]);

      function requestDelete(ids) {
        const targets = [...new Set(ids)].filter((id) => typeof id === 'string');
        if (targets.length === 0) return;
        const titles = targets.map((id) => {
          const row = rows.find((item) => item.callId === id);
          return row ? row.title : id;
        });
        setPendingDelete({ ids: targets, titles });
      }

      function confirmDelete() {
        if (!pendingDelete) return;
        const targets = pendingDelete.ids;
        addDeletedIds(targets);
        saveStoredLog(loadStoredLog().filter((row) => !targets.includes(row.callId)));
        setRows(loadStoredLog());
        setSelected(new Set());
        setStatus(`已删除 ${targets.length} 条问卷记录。`);
        setPendingDelete(null);
        notifyLogUpdated();
      }

      const label = { open: '等待作答', answered: '已作答', timeout: '已超时' };
      const allSelected = rows.length > 0 && rows.every((row) => selected.has(row.callId));
      const selectedCount = selected.size;
      return React.createElement('div', { style: { marginTop: 12 } },
        React.createElement('div', { style: { fontWeight: 600, marginBottom: 8 } }, '📋 问卷列表', React.createElement('span', { style: { ...styles.muted, marginLeft: 8, fontWeight: 400 } }, `共 ${rows.length} 条`)),
        status ? React.createElement('div', { style: styles.muted }, status) : null,
        rows.length > 0 ? React.createElement('div', { style: styles.listToolbar },
          React.createElement('label', { style: { ...styles.muted, display: 'flex', alignItems: 'center', gap: 5, cursor: 'pointer' } },
            React.createElement('input', {
              type: 'checkbox', style: styles.checkbox, checked: allSelected,
              onChange: () => setSelected(allSelected ? new Set() : new Set(rows.map((row) => row.callId))),
            }),
            '全选'),
          React.createElement('span', { style: styles.muted }, `已选 ${selectedCount} 条`),
          React.createElement('button', {
            style: styles.dangerButton,
            disabled: selectedCount === 0,
            onClick: () => requestDelete([...selected]),
          }, `删除选中${selectedCount > 0 ? ` (${selectedCount})` : ''}`))
        : null,
        pendingDelete ? React.createElement('div', { style: { ...styles.pauseBanner, borderColor: '#c53030', background: 'rgba(197,48,48,0.08)' } },
          React.createElement('div', { style: { flex: 1, minWidth: 0 } },
            React.createElement('div', { style: { fontWeight: 600, color: '#c53030' } }, `确认删除 ${pendingDelete.ids.length} 条问卷记录？`),
            React.createElement('div', { style: { ...styles.muted, wordBreak: 'break-all', marginTop: 2 } }, pendingDelete.titles.join('、')),
            React.createElement('div', { style: styles.muted, marginTop: 2 }, '仅删除本机列表记录，不影响会话里的原始卡片。')),
          React.createElement('button', { style: styles.ghost, onClick: () => setPendingDelete(null) }, '取消'),
          React.createElement('button', { style: styles.dangerButton, onClick: confirmDelete }, '确认删除'))
        : null,
        rows.length === 0 ? null : React.createElement('div', { style: styles.listScroll },
          ...rows.map((row) => React.createElement('div', { key: row.callId, style: styles.listRow },
            React.createElement('input', {
              type: 'checkbox', style: styles.checkbox,
              checked: selected.has(row.callId),
              onChange: () => setSelected((prev) => {
                const next = new Set(prev);
                if (next.has(row.callId)) next.delete(row.callId);
                else next.add(row.callId);
                return next;
              }),
            }),
            React.createElement('span', { style: styles.chip }, label[row.status] || row.status),
            React.createElement('span', { style: { flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }, title: row.title }, row.title),
            React.createElement('span', { style: styles.muted }, row.mode === 'consensus' ? '共识卡' : `${row.questionCount} 题`),
            React.createElement('span', { style: styles.muted }, new Date(row.createdAt).toLocaleTimeString()),
            React.createElement('button', {
              style: styles.deleteButton,
              title: `删除「${row.title}」`,
              onClick: () => requestDelete([row.callId]),
            }, '删除'))))
      );
    }

    function PanelBody(props) {
      const ctx = props && props.ctx;
      const directId = props && typeof props.sessionId === 'string' ? props.sessionId : undefined;
      const [sessionId, setSessionId] = React.useState(() => resolvePanelSessionId(ctx, props));

      // 会话列表是异步到达的：订阅快照，首次拿到可用 id 后更新（避免一直停在 undefined）。
      React.useEffect(() => {
        if (directId) {
          setSessionId(directId);
          return;
        }
        try {
          const list = ctx && ctx.sessions && ctx.sessions.list;
          if (!list || typeof list.subscribe !== 'function') return;
          const refresh = () => {
            const next = resolvePanelSessionId(ctx, props);
            if (next) setSessionId((current) => (current === next ? current : next));
          };
          refresh();
          return list.subscribe(refresh);
        } catch {
          /* 订阅失败时保持当前值 */
        }
      }, [ctx, directId]);

      return React.createElement('div', { style: { padding: 16, fontSize: 13, lineHeight: 1.6, color: token('--dsw-alias-label-primary', 'inherit') } },
        React.createElement('div', { style: { fontWeight: 600, marginBottom: 8 } }, '先问后做 · 问卷'),
        React.createElement('div', { style: styles.muted },
          'Agent 发出 present_survey 后，四象卡片内嵌在会话聊天流中；卡片上可锁定/解锁作答、或点「独立窗口作答」在新窗口完成（窗口颜色跟随主界面明暗主题）。下面是本地历史与运行期合并的问卷记录，以及插件设置。'),
        React.createElement(SurveyList, { ctx, sessionId }),
        React.createElement(SettingsForm, { ctx, sessionId }),
        React.createElement('ul', { style: { margin: '12px 0 0', paddingLeft: 18, ...styles.muted } },
          React.createElement('li', null, '四象模板：A 是 / B 不是 / C 是也成立，不是也成立 / D 是也不成立，不是也不成立'),
          React.createElement('li', null, '作答后未点「确认执行」前，Agent 不会执行任务'),
          React.createElement('li', null, '独立窗口为纯客户端渲染，颜色跟随主界面明暗主题；不与主窗口做实时状态同步')));
    }

    /** -------------------------------------------------------------- 注册 */

    return {
      inject: ['slots', 'sessions', 'connection', 'locale', 'remote', 'remote.commands'],
      apply(ctx) {
        ctx.slots.inject('tool.call.toolview', () =>
          ctx.slots.register({ name: 'tool.call.toolview', key: 'present_survey' }, (viewProps) =>
            React.createElement(SurveyCard, { ...viewProps, ctx })));
        ctx.slots.inject('sidebar.panellist', () =>
          ctx.slots.register({ name: 'sidebar.panellist', id: 'cf-survey-panel', order: 90, label: '问卷' }, PanelIcon));
        ctx.slots.inject('main', () =>
          ctx.slots.register({ name: 'main', key: 'cf-survey-panel' }, (panelProps) =>
            React.createElement(PanelBody, { ...panelProps, ctx })));
      },
    };
  },
});
