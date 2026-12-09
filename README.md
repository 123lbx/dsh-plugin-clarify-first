# 先问后做（Clarify-First）— DSH 插件

把 Agent 从「接到任务就开干」改造成「**先调研 → 四象问卷问清楚 → 你确认后才执行**」的对话式工作流插件，适用于 DeepSeek Harness（DSH / Cordis）Web profile。

- 仓库：<https://github.com/123lbx/dsh-plugin-clarify-first>
- 当前版本：**v6.1.0**（标签 `v6.1.0`）
- 兼容范围：DSH `>=0.2.0 <0.3.0`（本地验证环境 `0.2.2-rc.5`）
- 许可证：MIT
- GitHub topic：`dsh-plugin`

## 功能

插件向宿主注入「先问后做」行为守则，并注册 `present_survey` 四象问卷工具与配套 Web 卡片：

1. **先调研后提问**：收到任务先搜索/梳理资料，产出「问题清单」而不是直接给答案。
2. **四象单选题**：每个不确定点写成可判定的陈述句命题，选项统一为 A/B/C/D 四象模板。
3. **点选作答**：聊天流内嵌卡片、独立弹出窗口、界面专属「问卷」面板三种呈现形式。
4. **锁定 / 解锁**：整卷可锁定防误改，也可解锁后修改再锁；点「确认执行」前始终可回改。
5. **暂停 / 恢复计时**：卡片与弹窗均可暂停倒计时，暂停期间仍可作答与提交。
6. **共识确认门**：汇总全部已确认决策与假设，发出共识卡；只有点「确认执行」才进入执行。
7. **C/D 象追问**：C（两可）标注所采假设；D（皆非）换角度重新命题再问，不强行执行。
8. **问卷列表管理**：面板内查看、单条删除、勾选批量删除、删除前确认条；本地持久化并带墓碑防复活。
9. **可配置**：单轮题量上限（1–8，默认 5）、超时时间（10 秒–1 小时，默认 120 秒）。

### 四象选项模板

| 象 | 选项 | 含义 |
|---|---|---|
| A | 是 | 命题成立 |
| B | 不是 | 命题不成立 |
| C | 是也成立，不是也成立 | 正反两种理解都成立，Agent 择一理解并标注假设 |
| D | 是也不成立，不是也不成立 | 命题不适用/问错方向，Agent 换角度重问 |

逃生门：用户明确说「直接做 / 别问了」时可跳过流程，但 Agent 须先用一句话说明将采用的假设。

## 安装

### 从 GitHub 安装（推荐）

```bash
dsh plugin --profile web add github:123lbx/dsh-plugin-clarify-first#v6.1.0
```

### 从本地源码安装

```bash
git clone https://github.com/123lbx/dsh-plugin-clarify-first.git
cd dsh-plugin-clarify-first
dsh plugin --profile web add ./
```

纯 JavaScript 实现，**没有 TypeScript 构建步骤**，用户安装时不需要运行 `build`，也不需要放行安装期构建脚本。

### 启动与验证

```bash
# 查看组合配置，应能看到 # == dsh-plugin-clarify-first layer / clarify-first 行
dsh --profile web --dump-config

# 启动 Web UI
dsh --profile web
# 或
dsh web
```

### 更新与卸载

```bash
dsh plugin --profile web update dsh-plugin-clarify-first
dsh plugin --profile web remove dsh-plugin-clarify-first
```

## 使用

安装后无需手动开启：插件会把行为守则注入系统提示词，并在 Agent 需要澄清时调用 `present_survey` 工具生成四象问卷卡片。

- `present_survey(mode: "survey", questions: [...])`：发出四象问卷；每题可带 `recommended` 与 `rationale`。
- `present_survey(mode: "consensus", decisions: [...])`：发出任务共识卡，等待「确认执行 / 修改后执行 / 取消任务」。
- 内部命令（一般由卡片自动调用）：`/cf-survey`（作答）、`/cf-settings`（配置读写）、`/cf-surveys`（问卷列表）、`/cf-survey-pause`（暂停/恢复计时）。

配置可通过界面专属问卷面板的「设置」区域调整，等价命令示例：

```bash
# 示例（在 DSH 会话中由 Agent 或用户触发）
{"op":"set","maxQuestions":5,"timeoutSeconds":120}
```

## 下载

- 仓库主页：<https://github.com/123lbx/dsh-plugin-clarify-first>
- 版本标签 / 源码压缩包：<https://github.com/123lbx/dsh-plugin-clarify-first/releases/tag/v6.1.0>
- 直接克隆：`git clone https://github.com/123lbx/dsh-plugin-clarify-first.git`

## 目录结构

```
dsh-plugin-clarify-first/
├── package.json          # bundle 声明、元数据、files 白名单、engines.dsh
├── cordis.patch.yml      # insert id: clarify-first，name 指向本包名
├── index.js              # Host 半部：系统提示词、present_survey 工具、命令、Config
├── client.js             # Web 半部：问卷卡片、面板、弹窗、列表管理
├── icon.svg              # 四象插件图标
├── locale/               # zh.json / en.json
├── docs/CHARTER.zh-CN.md # 设计与评审章程
├── README.md
└── LICENSE
```

## 版本信息

| 项目 | 值 |
|---|---|
| 插件版本 | 6.1.0 |
| 发布标签 | v6.1.0 |
| DSH 兼容范围 | `>=0.2.0 <0.3.0` |
| 入口 | `index.js`（Host）、`client.js`（Web） |
| 构建要求 | 无，已为可直接安装的 JS 产物 |
| 许可证 | MIT |

详细设计、四象规则与迭代记录见 [`docs/CHARTER.zh-CN.md`](docs/CHARTER.zh-CN.md)。
