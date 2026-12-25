# Nuwax Harness 使用指南

同一个引擎,两个使用入口。**按你的使用方式选读对应部分即可,两部分各自自足**:

- **第一部分 — 直接使用 `nuwax-harness`(CLI)**:终端里自己跑模型(交互式、单次执行);
- **第二部分 — 通过 `nuwax-harness-acp-ts`(ACP 协议)**:给编辑器 / Agent 宿主接模型
  (Zed、JetBrains、自研客户端),宿主通过 stdio 拉起适配器。

```
终端 ─────────────────────────────────> nuwax-harness CLI ──┐
                                                           ├─ rig / native 桥 ──> 你的模型平台
ACP 宿主 ──stdio──> nuwax-harness-acp-ts 适配器 ──JSON-RPC──┘
                    (即 nuwax-harness app-server)
```

两个入口接同一批自定义模型平台(OpenAI Chat / OpenAI Responses / Anthropic Messages
协议均可),无需登录或额外认证流程。

## 0. 读前须知

1. **配置有两种写法,效果相同**:
   - **环境变量**——名字都带 `NUWAX_` 前缀(如 `NUWAX_MODEL_CONTEXT_WINDOW`),
     只管"本次运行";注意前缀是名字的一部分,不带前缀的裸名(如
     `MODEL_CONTEXT_WINDOW`)**不生效**;
   - **config.toml 配置键**——无前缀(如 `model_context_window = 131072`),
     长期生效(§1.5)。
   本指南每张变量表都会给出对应写法。
2. 两种写法**不要表达矛盾的选择**:已在 config.toml 里选好 provider 的用户,
   环境变量里那组网关配置就不要再设(宿主 `env` 里通常只留一个 Key 就够)。
3. **三个默认值最常见的坑**(两条入口都适用,详见各表的同名行):

   | 想知道的事 | 变量 | 不设时的行为 |
   | --- | --- | --- |
   | 模型按哪档"思考"跑、怎么关 | `NUWAX_THINKING_CONFIG`(推荐,一个 JSON 说清;旧的 `NUWAX_MODEL_REASONING_EFFORT` / `NUWAX_REASONING_EFFORT_LEVELS` / `NUWAX_DISABLE_THINKING` / `NUWAX_THINKING_OFF_STYLE` 仍可用) | 不发档位字段,由平台默认执行;显式关思考但没声明写法时**省略**并提示"本轮使用厂商默认"(见 §1.3「思考行为」) |
   | MCP 工具是否首轮全量直出 | `NUWAX_TOOL_SEARCH` | 默认懒加载(`tool_search`),自托管网关常需设为 `false` |
   | 图片占多少请求体 | `NUWAX_IMAGE_MAX_BYTES` / `NUWAX_REQUEST_IMAGE_MAX_BYTES`;工具输出另有 `NUWAX_IMAGE_ENTRY_*`(§1.3) | 单图按线路(2 MiB 或不限),整请求 20 MiB;工具输出入口 8 张 / 16 MiB / 24 MiB |

## 0.1 包与版本

| npm 包 | 命令 | 说明 |
| --- | --- | --- |
| `@nuwax-ai/nuwax-harness` | `nuwax-harness` | 引擎本体:CLI + `app-server` + 平台二进制 |
| `@nuwax-ai/nuwax-harness-acp-ts` | `nuwax-harness-acp-ts` | ACP 适配器,自带引擎作为依赖 |

本指南的功能基线:**引擎 `0.18.51` 及以上**、**适配器 `1.2.37` 及以上**
(这两个版本起带智谱/网关识图修复、沙箱默认放行出站网络、推理档位表校验——
不设 effort 时不再被网关静默映射)。更早的版本会缺本指南里的部分变量或行为不同
(例如引擎 `0.18.41` 的沙箱默认仍不放行出站网络,CLI 里跑 curl 会弹提权)。
已装旧版先升级:`npm install -g <包名>@latest`。

**思考行为(`NUWAX_THINKING_CONFIG`、`thinking_effort_style`、关思考的省略回退与
"本轮使用厂商默认"提示、Chat 线内联 `<think>` 自动拆分)需要引擎 ≥0.18.87 且适配器 ≥1.2.73**
(当前 1.2.83 锁定引擎 0.18.97;本次适配器代码无改动。0.18.97 加固 0.18.96 的 MCP 环境变量模板:
模板只为宿主自己写的配置展开,executor 声明的 server 与远程环境选中的插件(HTTP 与 stdio)引用
`${VAR}`/`{env:VAR}` 时直接启动失败且不读取任何宿主环境变量;OAuth 登录与 `mcp add` 只展开一次;
`mcp add` 对未闭合、非法变量名的模板在写入前报错。1.2.82 锁定引擎 0.18.96:MCP 配置支持环境变量模板
`${VAR}`、`${VAR:-默认值}`、`{env:VAR}`(stdio 与远程 HTTP MCP 均适用,只在建立连接时展开,读配置/写回
配置仍保留模板;必填的 `command`/`url` 缺变量时直接报错)。1.2.81/0.18.95 修失败轮终态与编辑标题:文件变更标题统一为 `Edit`
(旧标题 `Editing files`/`Edit files` 的审批规则由客户端按别名兼容),对未协商 typed 失败的客户端也把
`turn/completed status=failed` 的终态失败挂在 `PromptResponse._meta.codex.sessionFailure`(`stopReason`
仍为 `end_turn`),声明 `_meta.codex.terminalFailureMeta: true` 的客户端不再收到作为助手正文的错误文本,
`guidance` 仅在适配器自己写了可操作说明时出现;0.18.95 把截断恢复的"小步增量编辑"约束保留到同轮后续
请求与压缩之后。1.2.80/0.18.94 继续收口后台工具卡生命周期:按引擎存活列表确认
后台进程、跨成功轮/失败轮/provider 重启/自动崩溃收尾与早卡别名释放、后台列表查询有界等待,
并修复 WebSocket 截断恢复重发完整历史、`tool_search_call` 未完成 Done 不确认;1.2.79 修复后台调用早卡别名跨 prompt 退出与后续成功轮保留到真实
`item/completed`;0.18.93 收紧截断恢复:显式未完成的工具 Done 不再确认、typed 截断补齐
PostModelRequest 用量与压缩边界。0.18.92 带 `NUWAX_OUTPUT_CONTINUATION`,0.18.91 起输出超限为结构化
`outputLimitExceeded`、工具调用被截断可同轮恢复、并发出工具调用开始信号——分别需要适配器 ≥1.2.78
才能变成失败态/本地化文案与 AIR 早建卡;1.2.74 起所带的引擎修复了"从 SSH/服务启动时 Windows
沙箱内 PowerShell 起不来")。更早的版本不认识这些字段:
旧引擎会静默忽略,请先升级;旧的
单用途变量(`NUWAX_MODEL_REASONING_EFFORT` / `NUWAX_REASONING_EFFORT_LEVELS` /
`NUWAX_DISABLE_THINKING`)仍然可用,行为见各表的"旧变量"行。

---

# 第一部分:直接使用 nuwax-harness(CLI)

## 1.1 安装

```bash
npm install -g @nuwax-ai/nuwax-harness
nuwax-harness --version
```

平台二进制由 postinstall 自动下载到 `~/.nuwax-harness-cache/`。若被 npm 的
install-scripts 安全门拦截,或提示 binary 未安装,执行一次 `nuwax-harness --version`
即可补下。

容器等运行期 `HOME` 与安装期不一致的场景,用绝对路径 `NUWAX_HARNESS_CACHE_DIR`
指定缓存根目录(默认仍是 `~/.nuwax-harness-cache`);适配器与 npm 包读同一个变量。
**必须在安装期就设好**:缓存由 npm 包的 postinstall 写入,只在运行期设置会让安装
仍落进构建期的 `HOME`,运行期依然找不到。

## 1.2 快速开始(30 秒验证)

**4 个必填变量** + **1 个建议显式配置**(推理力度),以 OpenAI Chat 协议为例:

```bash
export NUWAX_BASE_URL='https://your-provider.example/v1'   # 平台的协议基址
export NUWAX_WIRE_API='chat'                               # chat / responses / anthropic
export NUWAX_MODEL='your-model-id'                         # 平台的模型 ID
export NUWAX_API_KEY='<YOUR_API_KEY>'

# 思考行为建议用一个 JSON 说清(档位、怎么关、怎么写;详见 §1.3「思考行为」):
export NUWAX_THINKING_CONFIG='{"default_effort":"high","reasoning_effort_levels":["low","high"]}'
# 不需要模型思考:default_effort 改成 "none",Chat 线再按部署声明关的写法,如
#   '{"default_effort":"none","thinking_off":{"your-model-id":"chat_template_kwargs"}}'
# 旧的 NUWAX_MODEL_REASONING_EFFORT=high 仍可用,与 JSON 按字段合并

nuwax-harness exec '请只回复:OK'     # 收到 OK 即全链路正常
```

**在非 Git 目录里运行会直接报错** `Not inside a trusted directory`——引擎把 Git
仓库当作可信边界(改动可 review、可回滚)。两种处理:

- 在 Git 仓库内运行(最省事,`git init` 一下即可);
- 或给命令**加 `--skip-git-repo-check`**(跳过该检查):

  ```bash
  nuwax-harness exec --skip-git-repo-check '请只回复:OK'
  ```

  首次对接在最常用的目录跑通之后,建议把这个 flag 固化(写进 shell alias 或
  启动脚本),避免以后换个目录就莫名其妙启动失败却想不起这个参数。

Anthropic 协议:把基址换成平台的 Anthropic 端点,`NUWAX_WIRE_API` 设为 `anthropic`。

上面的 `export` 只对当前终端有效。**长期使用请写进配置文件**(一次配置,所有终端、
所有项目生效),见 §1.5 全局配置。

三家平台(MiMo / GLM / Step)的现成基址与模型名见第二部分 §2.6;按附录 A 换算:
基址、Key、模型、桥同名,仅 wire 换成单变量拼法。

## 1.3 变量总览(按用途分组)

### 启动组(三件套 + 模型)

| 变量 | 说明 |
| --- | --- |
| `NUWAX_BASE_URL` | 平台协议基址(必填)。用平台提供的协议基址,不要自行拼接 `/chat/completions`、`/responses`、`/messages` |
| `NUWAX_WIRE_API` | `chat` / `responses` / `anthropic`,必须显式设置 |
| `NUWAX_API_KEY` | 该端点的 Key,与上两项成组设置(在 config.toml 里用 `env_key` 按名字引用它,Key 不落盘) |
| `NUWAX_MODEL` | 平台实际模型 ID(完整启动组需要它,或用 `-m` 显式给) |

三件套成组激活临时 provider `nuwax_env`。**只单独设 `NUWAX_MODEL`** 表示"换用已有
provider 的模型",不会切端点。

### 连接、传输与重试

| 变量 | 说明 | 不设时 |
| --- | --- | --- |
| `NUWAX_BRIDGE` | `rig`(默认)/ `native`。`native` 仅支持 Responses | `rig` |
| `NUWAX_REQUEST_MAX_RETRIES` | 可选:HTTP 请求重试次数,`0` = 本层只发一次 | 4 |
| `NUWAX_STREAM_MAX_RETRIES` | 可选:流恢复/采样重试预算,`0` = 禁用本层重试 | 5 |
| `NUWAX_STREAM_IDLE_TIMEOUT_MS` | 可选:流空闲超时(毫秒),不是整轮总时限 | 300000 |
| `NUWAX_MAX_OUTPUT_TOKENS` | 可选:每次生成的输出上限(正整数,不是上下文窗口) | 不设 |

`NUWAX_BRIDGE`、输出上限、重试与空闲超时**须随完整启动组使用**,孤立设置会报错;
重试次数有效值最多 100。

### 模型能力

| 变量 | 说明 |
| --- | --- |
| `NUWAX_MODEL_CONTEXT_WINDOW` | 可选:模型真实上下文窗口(token)。非目录模型建议显式给,压缩阈值由它派生 |
| `NUWAX_THINKING_CONFIG` | **推荐**:思考行为(默认档位、允许档位、能否关、关与正档位的写法),见下节 |

#### 思考行为(推荐:一个 JSON 说清)

**`NUWAX_THINKING_CONFIG`**(2026-12-06 起,引擎 ≥0.18.87 / 适配器 ≥1.2.73)——一个 JSON 对象
描述**当前部署**的思考行为。平台按部署保存,下发时序列化成一个字符串放进 agent 的 env
(ACP 宿主);CLI 直接 `export`。两侧同一套字段与校验(`thinking_inline` 自引擎 2026-12-14 的源码起两侧
都认;更早的引擎版本只有 ACP 适配器认它,见字段表)。

##### 先按场景选配置

| 你的部署 | 配置(档位词按你的部署实测替换) |
| --- | --- |
| 默认不思考,用户也不需要开 | 什么都不配(走厂商默认);或显式关:`{"default_effort":"none","thinking_off":{"<精确模型ID>":"chat_template_kwargs"}}` |
| 要打开思考,Chat 线(vLLM / SGLang 的 Qwen 等) | `{"default_effort":"low","reasoning_effort_levels":["low","high","xhigh"],"thinking_inline":true}` |
| 要打开思考,Anthropic 线(MiMo / MiniMax 实测) | `{"default_effort":"high","reasoning_effort_levels":["low","high"],"thinking_effort_style":"adaptive"}` |
| 始终思考、不能关(GLM-5.3-Flash 等) | `{"default_effort":"high","reasoning_effort_levels":["low","high","max"],"reasoning_can_disable":false}` |
| 强制关闭,用户不能改选 | `{"force_off":true,"default_effort":"none","thinking_off":{"<精确模型ID>":"chat_template_kwargs"}}` |

档位词(`low` / `high` / `xhigh` / `max` …)必须是**这台部署真实接受**的值:引擎不按模型名或
端点推断,按部署探测后声明(方法见 §2.6「自定义 / 私有部署模型」)。

```bash
# 例 1:Qwen4 自建 vLLM(Chat 线)。默认关;关的写法是模板开关;允许档位 low/high
export NUWAX_THINKING_CONFIG='{"default_effort":"none","reasoning_effort_levels":["low","high"],"thinking_off":{"qwen4-35b-a3b":"chat_template_kwargs"}}'

# 例 2:MiMo 的 Anthropic 部署。默认 high;档位要和 thinking:adaptive 一起发才生效
export NUWAX_THINKING_CONFIG='{"default_effort":"high","reasoning_effort_levels":["low","high"],"thinking_effort_style":"adaptive"}'

# 例 3:Qwen4 自建 vLLM(Chat 线),要打开思考。模板层只认 low/high/xhigh;默认 low;
#      模板预填裸 <think> 且未开 reasoning parser,thinking_inline 让思考从首个响应起就拆进 thinking 块
#      (引擎 2026-12-14 起两侧都认;更早版本的 CLI 把 thinking_inline 写进 config.toml,见字段表)
export NUWAX_THINKING_CONFIG='{"default_effort":"low","reasoning_effort_levels":["low","high","xhigh"],"thinking_inline":true}'

# 例 4:同一部署改为关闭思考(按精确模型 ID 声明关的写法;档位表按该模板写成 low/high/xhigh)
export NUWAX_THINKING_CONFIG='{"default_effort":"none","reasoning_effort_levels":["low","high","xhigh"],"thinking_off":{"qwen4-35b-a3b":"chat_template_kwargs"}}'
```

> `thinking_inline: true` 的前提是这条路由**真的会思考**(请求带了能打开思考的档位):流里若始终没有
> `</think>`,整条回复都会被当作思考、正文为空。关思考的配置里不要写它。正档位的 `default_effort` 要和
> `reasoning_effort_levels` 一起声明:只写前者时,宿主紧接着的"选模型"会把档位回落成厂商默认,请求里
> 就没有任何思考字段。

##### 字段详解

| 字段 | 取值(不填时) | 作用 | 适用线 / 注意 |
| --- | --- | --- | --- |
| `default_effort` | `"vendor_default"` / `"none"` / 档位词(`minimal` `low` `medium` `high` `xhigh` `max` `ultra` `persistent`);不填 = `vendor_default` | 会话没有用户选择时用哪档。`vendor_default` = 不设显式档位,请求不带 effort 字段;`none` = 显式关闭(怎么写由 `thinking_off` 决定) | 用户在宿主里选的档位**优先**于它。声明了 `reasoning_effort_levels` 时,填的正档位必须出现在表里 |
| `force_off` | `true` / `false`;默认 `false` | 把会话**钉**在关思考,而且是**运行时锁**:宿主改选档位、旧版 `session/set_model`、CLI 的 `/model` 都改不掉(改选会被拒绝并点名此字段;引擎每一步都按锁解析档位)。它钉的是"关"的**意图**;没声明写法时仍可能回退厂商默认,界面会提示。模型本身不可关时回落到模型默认档位 | 不能与 `reasoning_can_disable=false`、正档位 `default_effort`、`NUWAX_MODEL_REASONING_EFFORT=<正档位>` 同配 |
| `reasoning_effort_levels` | 档位数组,如 `["low","high"]`;不填 = 不校验,线宽松 | 允许哪些档位(rig Chat / Anthropic 线)。**只校验,不选**:选了表外档位在**请求发出前**报错;声明后宿主的档位选项就是这张表。模型在引擎目录里且目录档位更宽时,只宣传**交集**(选不了的档位不该出现在菜单里);不会发明目录没有的档位 | `none` / `off` 不是档位,写进去报错(用 `reasoning_can_disable` / `default_effort` 表达)。**填了正档位 `default_effort` 时要一起声明**:ACP 宿主紧接着的"选模型"在没档位表时会把档位回落成厂商默认 |
| `reasoning_can_disable` | `true` / `false`;不填 = 推断:该模型有 `thinking_off` 条目 ⇒ `true` → 厂商目录该模型有 `toggle` ⇒ `true` → 否则 `false`(兼容行:声明了档位即始终思考) | 能否关思考。`false` = 显式关思考在请求前被拒(本地零请求);`true` = 只说能关、不指明写法,关思考仍按下面的决策走(没声明 `thinking_off` 就是省略 + 提示) | `false` 须同时给 `reasoning_effort_levels`,且不得与 `force_off` / `default_effort: none` / 非空 `thinking_off` 并存。**provider 级**:整体覆盖目录按模型的推断,只在单模型家族的 provider 上声明 |
| `thinking_off` | `{"<精确模型ID>":"chat_template_kwargs"}` 或 `{"<精确模型ID>":"none"}`;`{}` = 显式清除下层配置里的整张映射 | 关思考怎么写:`chat_template_kwargs` = 模板开关(`chat_template_kwargs.enable_thinking=false`,vLLM / SGLang / Qwen 模板);`none` = OpenAI 写法(`reasoning_effort:"none"`) | **仅 Chat 线 + rig 桥**。按**精确模型 ID**查表,一个 provider 服务多个模型不会串用;同一模型在不同部署可声明不同写法 |
| `thinking_inline` | `true` / `false`;不填 = 自动 | 部署的模板预填裸 `<think>`(vLLM / SGLang Qwen 模板且未开 reasoning parser)时,思考会以普通 content 到达。**不填 = 自动**:引擎从同一部署+模型+思考设置的流里学习——每个会话的首个响应原样显示(思考仍在消息里),之后的响应自动把思考放进 thinking 块。`true` 在**本次请求带正档位**时从首个响应起就拆(2026-12-14 起;实测预填只发生在发了档位的时候);没选档位或想关但写法未知时与不填一样走自动学习,与不填共用学习状态。请求已把关闭编码发出时即使 `true` 也不拆——网关直接给出的答案保持为正文;`false` 是总开关,预填拆分、显式 `<think>` 拆分、学习全部关闭(出现误拆时用) | 只有 `true` 受线限制:**仅 Chat 线 + rig 桥**(`false` 在任何线都接受)。`true` 的前提是这条路由真的会思考,否则整条回复变成思考、正文为空。**引擎 2026-12-14 之前的版本,JSON 里这个字段只有 ACP 适配器认**:那版 CLI 直接读 `NUWAX_THINKING_CONFIG` 会报 `unknown field`,改写 config.toml 的 `model_providers.<id>.thinking_inline`(§1.5);之后的版本两侧都认 |
| `thinking_effort_style` | `"adaptive"` / `"output_config"`;不填 = `output_config` | **仅 Anthropic 线**。正档位怎么写:`adaptive` = `thinking:adaptive` + `output_config.effort`(MiMo、MiniMax 实测只认这种);`output_config` = 只发 `output_config.effort`(GLM-5.3 实测只认这种) | 仅 rig 桥。显式 Off 不受它影响(仍是 `thinking:disabled`) |

##### 规则

- **意图字段走会话,provider 字段落网关定义**:`default_effort` / `force_off` 不写进 provider;
  其余五个字段等价于 config.toml 里该 provider 的同名字段。
- **与旧变量按字段合并**:`NUWAX_MODEL_REASONING_EFFORT` → `default_effort`、
  `NUWAX_DISABLE_THINKING` → `force_off`、`NUWAX_REASONING_EFFORT_LEVELS` → `reasoning_effort_levels`、
  `NUWAX_THINKING_OFF_STYLE`(含旧名 `NUWAX_THINKING_OFF`)→ `thinking_off`。同一字段两边
  都设:解析后相同视为一致,不同则**启动报错点名两边**。不同字段可并存。一个例外:JSON 写
  `default_effort: "vendor_default"` 且旧的 `NUWAX_MODEL_REASONING_EFFORT` 有值时,旧值继续生效
  (`vendor_default` 的含义就是"本部署不指定",不是冲突)。
- **校验全部在启动期**,错误带路径:未知字段、`null`、类型错、空档位表、模型 ID 前后空白、
  非法词、跨字段冲突(`reasoning_can_disable=false` 与 `force_off` / `default_effort=none` /
  非空 `thinking_off` 冲突,且仍需档位表;`force_off` 与正档位 `default_effort` 冲突)。
  例:`Invalid NUWAX_THINKING_CONFIG.thinking_off["m"]: expected "chat_template_kwargs" or "none"`。
- **wire 不匹配在启动期报错**:`thinking_off` 与 `thinking_inline: true` 只认 Chat 线(rig 桥),
  `thinking_effort_style` 只认 Anthropic 线(rig 桥),配错线直接点名变量。
- **换部署不继承**:provider 字段与 `default_effort` / `force_off` 只作用于 JSON 所描述的那个
  部署。"同一部署"= 同一个 base URL + 同一条 wire + 同一个桥;宿主切到另一个地址、或同一地址的
  另一条 wire 时,目标部署没下发就不带任何旧值,旧的单用途变量也不再替它说话。
- **没有环境网关时**(只用 config.toml 选 provider):JSON 的意图字段照常生效(走会话);provider
  字段因无处附着而**启动报错点名**,应写进该 provider 的表里。
- **同一模型 ID 可以在不同部署声明不同写法**:JSON 绑定的是"当前部署",不是模型名。

**钉与禁止互相矛盾时拒绝**:部署意图 `force_off=true`(或旧的 `NUWAX_DISABLE_THINKING`)与 provider 的
`reasoning_can_disable=false` 可以来自不同地方(一个来自环境,一个来自 config.toml)。同一来源的矛盾在
JSON 解析期报错;跨来源的在回合入口报错并点名两者——绝不静默放行正档位。MiniMax M3.1-Flash 这类已知
不可关的部署,请在 provider 里明确声明 `reasoning_can_disable = false`。

**档位表是菜单,不是线**:显式 Off 在任何**不拒绝**的路由都可选——Anthropic/Responses 模型即便菜单只有 low/high,
线上也发 `thinking:disabled`;ACP 侧唯一的拒绝证据是 provider 的 `reasoning_can_disable=false`(每条线都识别,
含只在 config.toml 里声明的 provider)。网关自己拒绝的 Off 由引擎在首请求上报。

**显式关思考时的决策(Chat 线,首条命中即止)**:① `reasoning_can_disable=false` → 请求前拒绝;
② `thinking_off` 有该精确模型的条目 → 按声明写;③ `=true` → 落到 ④;④ 其余 → **省略**并发一次
`reasoningControl` 通知("本轮使用厂商默认")。省略后模型是否仍思考取决于部署的模板默认——
所以"关不掉"时不要猜写法,去探测后声明。

##### 在 ACP 宿主里怎么用

- 放进宿主 agent 的 env(平台 agent_config.env),与 CLI 同一个 JSON、同一套校验。适配器**消费**它,
  不会原样转发给引擎子进程(§2.5)。
- 宿主在 `session/new` 里看到:`reasoning_effort` 配置项(当前值来自 `default_effort`,选项就是
  `reasoning_effort_levels`;该模型声明了 `thinking_off` 机制时,还会多一个 "Turn thinking off" 选项);
  `availableModels` 里每个档位一个条目(如 `qwen4-35b-a3b[low]`)。用户选档优先于 `default_effort`,
  `force_off=true` 时改选被拒。
- `providers/set` 也可用 `_meta.thinking` 携带同一对象。

##### 常见报错与改法

| 报错(节选) | 原因 | 改法 |
| --- | --- | --- |
| `unknown field \`x\`; expected one of ...` / `null is not a value; omit the field` | 字段名拼错,或给字段写了 `null` | 用字段表里的名字;不用的字段直接不写 |
| `unknown field \`thinking_inline\``(旧引擎的 CLI 出现) | 引擎 2026-12-14 之前的 CLI 种子不认这个字段 | 升级引擎;或改写 config.toml 的 `model_providers.<id>.thinking_inline`;ACP 宿主不受影响 |
| `default_effort: \`high\` is not in reasoning_effort_levels (low/medium)` | 默认档位不在档位表里 | 加进档位表,或换一个表内档位 |
| `default_effort: conflicts with force_off = true` | 钉在关又给了正档位 | 去掉其中一个 |
| `force_off` / `default_effort` / `thinking_off`: `conflicts with reasoning_can_disable = false` | 声明"不能关"又要求关 | 二选一 |
| `reasoning_can_disable: false needs reasoning_effort_levels` | 档位门只在声明档位时运行 | 补档位表 |
| `reasoning_effort_levels[i]: \`none\` is not an effort tier` | 把关闭词写进了档位表 | 用 `default_effort` / `reasoning_can_disable` 表达 |
| `thinking_off applies to the chat wire only` / `thinking_inline applies to the chat wire only` / `thinking_effort_style applies to the anthropic wire only` | 字段配错协议族 | 对照 `NUWAX_API_PROTOCOL` / `NUWAX_WIRE_API` 删掉不适用的字段 |
| `NUWAX_MODEL_REASONING_EFFORT = \`high\` conflicts with NUWAX_THINKING_CONFIG.default_effort = \`low\`` / `... conflicts with ...force_off = true` | 新旧变量同字段、值不同 | 只留一处(建议留 JSON) |
| `NUWAX_REASONING_EFFORT_LEVELS (...) and NUWAX_THINKING_CONFIG.reasoning_effort_levels (...) disagree` / `NUWAX_THINKING_OFF_STYLE (...) and ...thinking_off (...) disagree` | 同上 | 同上 |
| provider 字段无处附着 | 没有环境网关却把 provider 字段写进了 JSON | 把这些字段写进 config.toml 的 provider 表(§1.5),JSON 只留 `default_effort` / `force_off` |

#### 旧的单用途变量(仍可用,建议迁到上面的 JSON)

| 变量 | 说明 |
| --- | --- |
| `NUWAX_MODEL_REASONING_EFFORT` | 推理力度:`none` / `minimal` / `low` / `medium` / `high` / `xhigh` / `max` / `ultra` 等;不设则不发档位字段、由平台默认执行。等价于 JSON 的 `default_effort`(ACP 侧关思考另有 `NUWAX_DISABLE_THINKING`) |
| `NUWAX_REASONING_EFFORT_LEVELS` | 可选:逗号分隔的档位表(= JSON 的 `reasoning_effort_levels`),声明该网关模型**真实接受**的档位(如 GLM-5.3-Flash 是 `low,high,max`)。常用档位词是 `minimal` / `low` / `medium` / `high` / `xhigh` / `max` / `ultra`;`none` / `off` 不是档位,写进去会报错。**只校验,不选**:选了表里没有的档位会在**请求发出前**报错,而不是被网关静默映射(直连官方端点也可能不校验,对 `medium`/`minimal`/`ultra` 一律 200,所以 200 不代表被采纳)。不设则宽松、不校验 |
| `NUWAX_THINKING_OFF_STYLE` | 可选。按精确模型 ID 声明 rig Chat 线的关闭写法:`chat_template_kwargs`(vLLM/sglang/Qwen 模板开关)或 `none`(OpenAI 写法 `reasoning_effort:"none"`)。旧名 `NUWAX_THINKING_OFF` 仍可用(两者都设且解析后相同视为一致,不同则点名两个变量报错)。等价于 JSON 的 `thinking_off` |

`NUWAX_REASONING_EFFORT_LEVELS` 与 `NUWAX_THINKING_CONFIG` 的 provider 字段必须能附着到一个
provider:随网关启动组使用,或配合 `-c model_provider=<id>`。纯 config.toml 选 provider 时
**不要用**这些环境变量(会报错指路),直接把字段写进该 provider 表(见 §1.5)。只带意图字段
(`default_effort` / `force_off`)的 JSON 不需要附着。

### 自动压缩

| 变量 | 说明 |
| --- | --- |
| `NUWAX_AUTO_COMPACT_TOKEN_LIMIT` / `NUWAX_AUTO_COMPACT_RATIO` | 可选:自动压缩的 token 阈值 / 窗口比例。显式 `-c` 优先;两者都不设时按窗口 **80%** 触发;显式阈值直接生效不封顶 |

迁移压缩(换小窗口模型时把历史摘要进新窗口)的参数只有 config.toml 顶层键,没有
环境变量,默认无需调整(见 §1.5)。

#### 上下文窗口的取值优先级(谁说了算)

| 模型来源 | 不配 `NUWAX_MODEL_CONTEXT_WINDOW` 时 | 配了之后 |
| --- | --- | --- |
| **已知厂商模型**(GLM / MiMo / Step / DeepSeek 等,引擎目录内有条目) | 用目录里声明的窗口值,**无需配置** | 全额生效或按目录上限钳制(见下) |
| **自定义 / 私有部署模型**(目录没有条目,引擎回落到 fallback 元数据) | 用 **272,000 token 的合成占位值**,并打 `warn` 提示补配——预算会失真,**务必显式配置** | **全额生效**(可超过目录值,带 warn 提示自证) |
| **官方目录模型**(OpenAI / Anthropic 官方条目) | 用目录值 | 被目录上限**钳制**(取 min,不能调高) |

> 自定义模型不配窗口不会报错,但 272k 占位会让自动压缩/上下文预算全部失真——
> 启动日志里出现 `placeholder_context_window = 272_000` 的 warn 就是这个信号。

配置方式(三选一,优先级从高到低):`-c model_context_window=...` 显式 >
`NUWAX_MODEL_CONTEXT_WINDOW` 环境种子 > config.toml 的
`model_providers.<id>.model_context_window`(长期生效,见 §1.5)。

### 图片预算

| 变量 | 说明 | 不设时 |
| --- | --- | --- |
| `NUWAX_IMAGE_MAX_BYTES` | **单张**图片进入会话历史时的编码体积上限(字节)。超限图片无损优先处理:已达标直通;全不透明走 JPEG 阶梯 85→75→65;真半透明保 PNG 走尺寸阶梯。token 计数不变 | **按线路决定**:只有 Responses 线且模型声明支持 `detail: original` 才不设预算,其余(Chat 桥一律把 original 改写成 high、Anthropic 线没有 detail 字段)默认 **2 MiB**。设 `0` 显式关闭 |
| `NUWAX_REQUEST_IMAGE_MAX_BYTES` | **单次请求**内联图片总量上限(字节)。发请求前执行:超预算就从最大的一张开始对半重压,单张压到 192 KiB 以下不再压;压到下限仍超预算时保留原图并打 `warn`(点名 budget/total),请求照发——网关仍可能 413,但不会再无声无息 | **20 MiB**。设 `0` 关闭该 pass;非法值告警一次并回落默认 |

截图密集的网页开发任务靠这两级把请求体压回网关限制内(常见 32 MiB 门限)。
Chat 协议每轮重发历史,单图预算撞线的概率最高。

**工具输出图片入口**(MCP 截图、`view_image`、Code Mode 图片等,引擎 `0.18.59+`/适配器
`1.2.49+`):

| 变量 | 说明 | 不设时 |
| --- | --- | --- |
| `NUWAX_IMAGE_MAX_COUNT` | 单次工具结果保留的图片张数(新图优先,旧的先压缩/丢弃)。范围 1–16 | **8** |
| `NUWAX_IMAGE_ENTRY_MAX_BYTES` | 单张图片 data URL 的入口字节上限(解码前判定)。范围 1–64 MiB | **16 MiB** |
| `NUWAX_IMAGE_ENTRY_MAX_TOTAL_BYTES` | 同一次工具结果的图片合计字节上限,必须 ≥ 单图上限。范围 8–128 MiB | **24 MiB** |

超限时引擎**先缩图再丢弃**:`original` 图按 patch 数把最长边压到本次工具预算内,其余
档位按字节阶梯重编码(必要时降尺寸);只有缩到下限仍放不下才替换成
`[omitted N image(s): …]` 文本。`high`/`auto`/`low` 固定计费 1,844 token,不因像素数
缩图(字节超限只重编码)。张数实际还受每结果约 9,744 视觉 token 约束(约 5 张),
调大 `NUWAX_IMAGE_MAX_COUNT` 只是放宽入口界。非法值、越界或"合计 < 单图"都会在
**启动时**报错并点名变量。这些变量只决定"丢不丢、先压哪张、压多狠";最终清晰度主要
看 `NUWAX_IMAGE_MAX_BYTES` 与视觉 token 预算(`original` 图超视觉预算时本来就会降
最长边)。

```bash
# 网页/MCP 截图密集的部署:合计放到 48 MiB,单图 24 MiB
export NUWAX_IMAGE_ENTRY_MAX_TOTAL_BYTES=50331648
export NUWAX_IMAGE_ENTRY_MAX_BYTES=25165824
```

### 工具与出站开关

| 变量 | 说明 | 不设时 |
| --- | --- | --- |
| `NUWAX_TOOL_SEARCH` | `false` = MCP 工具在首个请求**全量直出**(不注册 `tool_search`/Deferred)。仅接受大小写不敏感的 `true`/`false`,其他值启动即报错;显式配置 `[tools] tool_search` 优先于它 | **按模型声明**:`supports_search_tool` 的模型(官方目录模型)默认懒加载;**自定义/私有模型(未声明)默认就是全量直出**,一般无需设置 |
| `NUWAX_OPENAI_EGRESS` | `=1` 才打开 OpenAI 第一方出站总闸。fork 面向经自有网关访问厂商模型的部署,默认**关闭**:app-server 远程控制(会向 `chatgpt.com/backend-api/` 开 websocket,并把 `installation_id` 与本机 hostname 写进日志)、插件目录/已安装态同步(`chatgpt.com/backend-api/plugins/*`)与 curated 同步(`github.com/openai/plugins`)都不自行联网。任何其他非空值按"写错"处理:报一次并保持关闭 | 关闭 |
| `NUWAX_UPDATE_PLAN` | `true`/`false`(大小写不敏感)播种 `tools.update_plan.enabled`:开启后模型可用 `update_plan` 待办清单。上游自 0.152.0 起把它改为 opt-in,所以**不设等于关闭**;显式 `false` 会压过 `config.toml` 里已开启的配置;其他取值启动即报错并点名该变量。没有 `CODEX_*` 别名 | 关闭(opt-in) |
| `NUWAX_FREEFORM_TOOLS` | 仅第三方 **Responses** 线(rig 桥)。默认把 custom/freeform 工具声明(如 `apply_patch`)改写成 function 包装,因为多数网关只实现 function 半边;设 `1`/`true`/`yes`/`on` 恢复逐字透传。别名 `CODEX_FREEFORM_TOOLS`,两者都设且不等启动即报错;其他取值报错 | 改写为 function |
| `NUWAX_BYPASS_HOOK_TRUST` | 未受信 hook 的显式放行:`true` 时所有来源的已启用 hook 都执行,包括未审阅项目的(宽闸,等于放开命令执行)。只接受 `true`/`false`(大小写不敏感),`1`/`yes`/`on` 启动失败。优先级:显式 `-c` > 环境变量 > config.toml 的 `bypass_hook_trust`。不能穿透信任门:被信任门禁用的项目层 hook 连发现都不会。别名 `CODEX_BYPASS_HOOK_TRUST` | 关闭 |

### 目录

| 变量 | 说明 |
| --- | --- |
| `NUWAX_HOME` | 可选:会话与状态目录(默认 `~/.nuwax-harness`)。只设这一个变量即可,不要与其他名称相近的变量同时设置 |

## 1.4 常用命令

```bash
# 路由自检:provider / wire / bridge 是否符合预期(bridge 显示 rig (model bridge))
nuwax-harness doctor --json

# 交互式对话
nuwax-harness

# 单次执行,真实调一次模型
nuwax-harness exec '请只回复:OK'
```

> **为什么要求 Git 仓库**:交互式与 `exec` 会直接改文件、跑命令,引擎以 Git 仓库作为
> **可信边界**(改动可 review、可回滚);非 Git 目录里无法判断影响范围,因此拒绝启动。
> 这不是安装问题,是引擎启动 CLI 时的安全策略。
>
> **绕过方式**(任选其一):
> 1. 在 Git 仓库内运行——最省事,`git init` 一下即可,无需任何参数;
> 2. 加 `--skip-git-repo-check`(全局 flag,`nuwax-harness --skip-git-repo-check` 或
>    `nuwax-harness exec --skip-git-repo-check '...'` 都认);
> 3. 已在外层沙箱/容器中运行时用 `--yolo`,会连同审批沙箱一起绕过。
>
> **通过 ACP 宿主使用不受此限**:该检查只在 CLI 的 exec/交互层,适配器走 app-server
> 协议(见第二部分),任何目录都能用。

独立 app-server(`nuwax-harness app-server --stdio`)是给客户端的 JSON-RPC 协议口,
启动本身不发对话,日常使用不需要手动跑它(给 ACP 宿主用时,见第二部分)。

## 1.5 全局配置(config.toml,一次配置长期生效)

上面的 `export` 只对当前终端有效。日常长期使用建议把 provider 写进配置文件,
**所有终端、所有项目通用**:

```bash
~/.nuwax-harness/config.toml        # 目录可用 NUWAX_HOME 改到别处(如外接盘)
```

以 GLM Coding Plan(Anthropic 线)为例:

```toml
# ~/.nuwax-harness/config.toml
model = "GLM-5.3-Flash"
model_provider = "glm"

# 按平台规格填真实窗口;自定义模型的显式覆盖全额生效
model_context_window = 1000000  # GLM-5.3-Flash(2026-11-02 探针:81.5 万 token 通过、约 98 万被拒;保守可填 800000,超出部分会触发自动压缩)

[model_providers.glm]
name = "GLM Coding Plan (Anthropic)"
base_url = "https://open.bigmodel.cn/api/anthropic"
env_key = "GLM_API_KEY"          # Key 从该环境变量读取,不落盘
wire_api = "anthropic"           # responses | chat | anthropic
# max_output_tokens = 8192       # 可选:输出上限
# reasoning_effort_levels = ["low", "high", "max"]   # 可选:声明 GLM-5.3 系列真实档位
```

provider 表里还可以写思考相关的同名字段:`thinking_off`、`reasoning_can_disable`、`thinking_effort_style`,
以及 `thinking_inline`(仅 `wire_api = "chat"` + rig 桥:模板预填 `<think>` 且未开 reasoning parser 的部署,
设 `true` 从首个响应起拆分思考;不设 = 自动)。引擎 2026-12-14 之前的版本,`NUWAX_THINKING_CONFIG` 的 JSON 里
只有 ACP 适配器认 `thinking_inline`,旧版 CLI 用户请写在这里。

**API Key 不写进配置文件**——用 `env_key` 引用环境变量名,Key 放进受保护的环境文件:

```bash
mkdir -p "$HOME/.config/nuwax-harness"
echo "export GLM_API_KEY='<YOUR_API_KEY>'" >> "$HOME/.config/nuwax-harness/agent.env"
chmod 600 "$HOME/.config/nuwax-harness/agent.env"
. "$HOME/.config/nuwax-harness/agent.env"    # 每次开终端加载一次(可写进 ~/.zshrc)
```

之后直接 `nuwax-harness` 即用上该 provider,无需再设任何环境变量。

**多协议线对比**:每条线一个独立配置文件(放在同一目录),启动时用 `--profile` 切:

```bash
~/.nuwax-harness/mimo-responses.config.toml     # 文件名 = profile 名
```

```toml
# ~/.nuwax-harness/mimo-responses.config.toml
model = "mimo-v2.6-flash"
model_provider = "mimo-responses"

[model_providers.mimo-responses]
name = "MiMo (OpenAI Responses)"
base_url = "https://token-plan-cn.xiaomimimo.com/v1"
env_key = "MIMO_API_KEY"
wire_api = "responses"
```

```bash
nuwax-harness --profile mimo-responses          # 用该 profile(短写法 -p)
nuwax-harness -c model_provider=mimo-responses   # 临时覆盖,不改任何文件
```

(该 profile 用的 `MIMO_API_KEY` 同样放进上面的环境文件。)

> **不要**在 `config.toml` 里写 `[profiles.<名字>]` 表——该写法已废弃,配 `--profile`
> 会直接报错;应改用上面的独立配置文件。

**要点**:

- 优先级:显式 CLI(`-m` / `-c`)> 环境种子(`NUWAX_*`)> config.toml。
- `nuwax_env` 是引擎保留的 provider ID,不要在配置文件里手工定义同名 provider。
- 自定义 provider 不弹官方登录界面,Key 在环境变量里即可直接进交互式/exec。
- 思考相关的 provider 字段与 `NUWAX_THINKING_CONFIG` 的 provider 字段一一对应:
  `reasoning_effort_levels`(允许档位,只校验不选)、`reasoning_can_disable`(能否关)、
  `thinking_off`(Chat 线关的写法,按精确模型 ID)、`thinking_effort_style`(Anthropic 线
  正档位的写法:`adaptive` / `output_config`)。默认档位是顶层 `model_reasoning_effort`
  (等价于 JSON 的 `default_effort`)。写法取决于部署,探测后声明,不按模型名推断(§1.3)。
- 常用可选字段:`max_output_tokens`、`request_max_retries`、`stream_max_retries`、
  `stream_idle_timeout_ms`、`image_byte_budget_bytes`
  (同 `NUWAX_IMAGE_MAX_BYTES`)、`anthropic_prompt_caching`(Anthropic 线 prompt
  缓存,默认关);MCP 工具全量直出可写 `[tools] tool_search = false`(同
  `NUWAX_TOOL_SEARCH=false`)。
- 迁移压缩调参(0.18.30 起;`config.toml` 顶层键,**没有环境变量**,默认无需调整):
  `migration_compact_ratio`(默认 `0.8`,迁移预算 = 历史+固定前缀可占窗口比例)、
  `migration_compact_retain_ratio`(默认 `0.16`,原样保留的尾部占比)、
  `migration_compact_max_span_ratio`(默认 `0.5`,单次摘要请求占窗口上限)、
  `migration_compact_max_ranges`(默认 `8`,单次迁移最多摘要段数,1–64)。
  越界值启动即报错并点名键。本地小窗口(16K)模型建议 `migration_compact_ratio = 0.7`
  (固定前缀已占 4–5K)。何时触发见 §1.7「切到小窗口模型」行。
- 验证配置:`nuwax-harness doctor --json`,看 `checks["config.model_routing"].details`
  里的 `provider id` / `wire api` / `bridge` / `model` / `effective context window` /
  `endpoint source` 是否符合预期(`auth.credentials` 一项会显示 Key 环境变量是否被取到)。
  注意 doctor 输出里端点是打码的(`<redacted>`),可安全粘贴提问。

## 1.6 协议与桥

| 目标 | `NUWAX_WIRE_API` | `NUWAX_BRIDGE` |
| --- | --- | --- |
| OpenAI Chat Completions | `chat` | `rig`(或不设) |
| OpenAI Responses | `responses` | `rig`(或不设) |
| Anthropic Messages | `anthropic` | `rig`(或不设) |
| 原生 OpenAI Responses(直连 GPT 官方/中转站) | `responses` | `native` |

`native` 是进程环境到达原生 Responses 传输的唯一方式,且只允许配 `responses`;
走原生时 `doctor` 显示 `bridge: native transport`。

> 本表是 **CLI / config.toml 的取值**——`NUWAX_WIRE_API` 在这里支持全部三值
> (含 `anthropic`)。**ACP 宿主的 env 不同**:`NUWAX_WIRE_API` 只接受
> `responses` / `chat`,Anthropic 改由 `NUWAX_API_PROTOCOL=anthropic` 选择
> (详见 §2.3)。

## 1.7 排查

| 现象 | 原因与处理 |
| --- | --- |
| 报 NUWAX_* 组不完整 / 孤立设置 | CLI 启动组必须成组:`NUWAX_BASE_URL` + `NUWAX_WIRE_API` + `NUWAX_API_KEY`;`NUWAX_BRIDGE`、重试、输出上限、档位表也须随组(或用 `-c` 指定 provider) |
| 报 "Not inside a trusted directory" | 交互式与 `exec` 需在 Git 仓库内运行;非 Git 目录加 `--skip-git-repo-check`(见 §1.4) |
| 平台报 effort 取值不支持 / 不支持关闭思考 | 在 `NUWAX_THINKING_CONFIG.reasoning_effort_levels` 声明该网关模型真实接受的档位(如 `["low","high","max"]`),之后选了表里没有的档位会在**请求发出前**报错,而不是被网关静默映射——直连官方端点也可能不校验(实测对 `medium`/`minimal`/`ultra` 一律返回 200),所以 200 不代表档位被采纳。声明后务必同时给一个真实存在的 `default_effort`(或不给,走厂商默认) |
| 选了"关思考"但模型仍在思考 / 日志出现"本轮使用厂商默认" | 当前路由没声明关的写法,引擎按契约**省略**了开关(不猜),由部署的模板默认决定。Chat 线:探测部署接受哪种写法后在 `thinking_off` 里按精确模型 ID 声明(`chat_template_kwargs` 或 `none`);Anthropic 线固定发 `thinking:{type:"disabled"}`,网关拒绝的模型(如 MiniMax M3.1-Flash)请声明 `reasoning_can_disable=false` 让它在请求前拒绝 |
| 报 `Invalid NUWAX_THINKING_CONFIG.<路径>` | JSON 有未知字段 / `null` / 类型错 / 空表 / 空白 ID / 非法词 / 跨字段冲突,错误里带字段路径;wire 不匹配(`thinking_off` 配在非 Chat 线、`thinking_effort_style` 配在非 Anthropic 线)同样在此报错 |
| 报 `NUWAX_MODEL_REASONING_EFFORT = ... conflicts with NUWAX_THINKING_CONFIG.default_effort = ...` | 旧变量与 JSON 的同一字段取值不同;二选一,或改成相同值 |
| 401 / 鉴权失败 | Key 与基址不属于同一平台或套餐 |
| unknown model / 模型不存在 | `NUWAX_MODEL` 拼写与平台不一致(注意大小写) |
| bridge 相关报错 | `native` 只能配 Responses;已移除的 `genai` 值报 `Invalid ...; expected "rig" or "native"` |
| 网关返回 413 / 请求体过大 | 先设 `NUWAX_REQUEST_IMAGE_MAX_BYTES`(整请求图片预算,默认 20 MiB),再考虑 `NUWAX_IMAGE_MAX_BYTES`(单图);输出、文本、工具 schema 与图片都占请求体 |
| 工具截图被省略(`[omitted N image(s): …]`) | 命中工具输出图片入口限额:按需调大 `NUWAX_IMAGE_ENTRY_MAX_TOTAL_BYTES` / `NUWAX_IMAGE_ENTRY_MAX_BYTES` / `NUWAX_IMAGE_MAX_COUNT`(见 §1.3);长页截图建议分段截,而不是无限调大 |
| 抓包看到 `chatgpt.com` / 日志出现本机 hostname 与 `installation_id` | 这是 OpenAI 第一方出站总闸被打开了。检查是否误设 `NUWAX_OPENAI_EGRESS`(默认关闭,且只有 `1` 是有效值) |
| 模型不认识工具线格式 / MCP 工具在首轮缺失 | 设 `NUWAX_TOOL_SEARCH=false` 让工具表首轮全量直出;非法值会让引擎拒绝启动 |
| 上下文窗口耗尽报错 "ran out of room in the model's context window" | 0.18.25/1.2.25 起该场景会**自动压缩后重试**(事前:轮前判断把本轮待加入输入计入窗口上限,大输入先压缩再发;事后:网关拒绝或本地闸门超限时压缩一次重试一次),正常使用不应再见到该错误。若仍出现:自动压缩被显式禁用,或会话只剩单条超大消息(无可压缩)——开新会话,并把单条输入控制在 1MiB 字符以内 |
| 大窗口会话切到小窗口模型后卡住 / 报超窗 | 0.18.30 起**迁移压缩**自动处理:历史由**目标模型**逐段摘要(隐藏最老连续区间+保留尾部),在单个 turn 内循环直到装进预算(硬上限 32 个 pass);摘要不可收敛时只告警并回退旧路径,不静默丢内容。默认参数无需调整,调参键见 §1.5 |
| 上下文裁剪异常 | 设 `NUWAX_MODEL_CONTEXT_WINDOW` 为模型真实窗口;输出、文本和图片都占窗口 |

---

# 第二部分:通过 nuwax-harness-acp-ts(ACP 协议接入)

适配器把 ACP 协议(stdio)翻译给引擎,供编辑器 / Agent 宿主集成。环境变量配**环境网关**,
无需登录或显式认证。

## 1.8 配置目录与扩展：skills / agents（subagent 自定义提示词）/ 模型覆盖

配置根目录是 **`~/.nuwax-harness`**（`NUWAX_HOME` 可改走他处）。与上游 codex 的
`~/.codex` 完全隔离。目录布局与各类扩展配置的权威说明见引擎仓库
`NUWAX-HARNESS.md §8`，这里给最快上手：

**Skills（技能）** — 放 `~/.nuwax-harness/skills/<技能名>/SKILL.md`，一个目录一个
技能：

```
~/.nuwax-harness/skills/
├── my-skill/
│   └── SKILL.md        # frontmatter（名称/描述）+ 技能指令正文
└── .system/            # 内置技能（自动刷新），不要手改
```

`config.toml` 可按名字/路径逐个启停，并控制技能目录说明的注入与 token 预算：

```toml
[skills]
include_instructions = true
max_context_tokens = 10000
[[skills.config]]
name = "my-skill"
enabled = true
```

**Agents / subagent 自定义提示词** — 支持，两级：

```toml
# ~/.nuwax-harness/config.toml
[agents]
enabled = true
default_subagent_model = "GLM-5.3-Flash"      # spawn 兜底模型
default_subagent_reasoning_effort = "high"

[agents.reviewer]
description = "代码评审子代理"
nickname_candidates = ["评审", "reviewer"]
config_file = "/absolute/path/reviewer.agent.toml"
```

角色文件 `reviewer.agent.toml` 里 `developer_instructions` **必填且非空**（缺失或
空白会 fail-fast 点名文件）——这就是该角色 subagent 的自定义提示词；角色文件本身
是完整 config 层，可以再覆盖该角色的模型、沙箱等任意字段：

```toml
name = "reviewer"
developer_instructions = """
你是代码评审专家。只审查变更，不重写实现；
输出按严重度排序的问题列表，每条带文件与行号。
"""
```

没有角色专属提示词的 subagent，可用 `[features.multi_agent_v2]` 的
`subagent_developer_instructions` 提供全局兜底；顶层 `developer_instructions`
只作用于主线程。

**项目级配置** — 项目目录**优先用 `.nuwax-harness/`**，不存在时兼容上游的
`.codex/`（两者并存时 `.nuwax-harness` 胜出）：`${PWD}/config.toml`、逐级父目录的
`<配置目录>/config.toml`、git 仓库根同路径，三层都可覆盖任意字段（`[agents]`
角色、`[skills]`、provider 等）。目录被显式标记 untrusted 时这些层加载但禁用。项目指令用
`AGENTS.override.md` / `AGENTS.md`（沿目录树向上查找）。项目内技能经插件
manifest 的 `./skills` 提供或在项目层 `[[skills.config]]` 用 `path` 选择器指向。
**自定义模型** — `~/.nuwax-harness/models.d/*.toml` 逐字段覆盖目录外模型的
窗口/档位/能力声明。

ACP 侧注意：适配器与引擎读取同一份 `~/.nuwax-harness/config.toml`（§2.2 的
"只用全局配置文件"用法同样适用于 skills/agents），宿主 `env` 无需为它们添加任何
变量。

## 2.1 安装

```bash
npm install -g @nuwax-ai/nuwax-harness-acp-ts
nuwax-harness-acp-ts --version
```

适配器自带 `@nuwax-ai/nuwax-harness` 依赖,postinstall 自动下载平台二进制到
`~/.nuwax-harness-cache/`;若提示 binary 未安装,执行一次 `nuwax-harness --version` 补下
(单独装引擎的命令见第一部分)。

> 旧 npm 包名已停止更新(停在 1.2.19),新包同时提供旧命令名作为兼容别名,
> 既有启动命令不受影响;后续版本会移除。

## 2.2 快速开始(宿主最小配置)

> **对接约定(平台下发必读)**:平台 agent 配置下发的环境变量**统一使用本文
> 各表所列的 `NUWAX_*` 名称**。上下文窗口下发
> `NUWAX_MODEL_CONTEXT_WINDOW`(按模型真实窗口填写);输出上限用
> `NUWAX_MAX_OUTPUT_TOKENS`。

**4 个必填变量**,配进宿主的 agent 环境。**OpenAI 协议与 Anthropic 协议的
变量组合不同**,两份示例都给出:

**OpenAI 协议**(Chat Completions 或 Responses 端点)——用 `NUWAX_WIRE_API` 选 wire:

```json
{
  "nuwax-harness-acp-ts": {
    "command": "nuwax-harness-acp-ts",
    "env": {
      "NUWAX_BASE_URL": "https://your-provider.example/v1",
      "NUWAX_WIRE_API": "chat",
      "NUWAX_MODEL": "your-model-id",
      "NUWAX_API_KEY": "<YOUR_API_KEY>"
    }
  }
}
```

Responses 端点把 `"NUWAX_WIRE_API": "chat"` 换成 `"responses"` 即可。

**Anthropic 协议**(Messages 端点)——**不要设 `NUWAX_WIRE_API`**,改用
`NUWAX_API_PROTOCOL=anthropic`(ACP 侧 `NUWAX_WIRE_API` 只认
`responses` / `chat`,设 `anthropic` 会启动报错):

```json
{
  "nuwax-harness-acp-ts": {
    "command": "nuwax-harness-acp-ts",
    "env": {
      "NUWAX_BASE_URL": "https://your-provider.example/anthropic",
      "NUWAX_API_PROTOCOL": "anthropic",
      "NUWAX_MODEL": "your-model-id",
      "NUWAX_API_KEY": "<YOUR_API_KEY>"
    }
  }
}
```

基址按平台文档填:Anthropic 端点通常是平台根路径下的 `/anthropic`(如
MiMo 的 `https://token-plan-cn.xiaomimimo.com/anthropic`),不要自行拼接
`/v1/messages`。

> 思考档位默认**不传**——请求里不带 effort 字段,由模型侧走自身的默认值
> (各家模型支持的档位不同,不做统一假设)。需要固定档位、声明允许档位或关思考时,
> 用**一个** `NUWAX_THINKING_CONFIG`(与 CLI 同一 JSON,见 §1.3「思考行为」):
>
> ```json
> "NUWAX_THINKING_CONFIG": "{"default_effort":"high","reasoning_effort_levels":["low","high"],"thinking_effort_style":"adaptive"}"
> ```
>
> 宿主会在 `session/new` 的 `reasoning_effort` 选项里看到声明的档位,用户选档优先于
> `default_effort`,`force_off=true` 时改选被拒。旧的 `NUWAX_MODEL_REASONING_EFFORT` /
> `NUWAX_DISABLE_THINKING` / `NUWAX_REASONING_EFFORT_LEVELS` / `NUWAX_THINKING_OFF_STYLE`
> 仍可用,与 JSON 按字段合并。

**带思考行为的完整示例**(平台按部署下发;把 Key、基址、模型换成你的):

```json
{
  "nuwax-harness-acp-ts": {
    "command": "nuwax-harness-acp-ts",
    "env": {
      "NUWAX_BASE_URL": "https://token-plan-cn.xiaomimimo.com/anthropic",
      "NUWAX_API_PROTOCOL": "anthropic",
      "NUWAX_MODEL": "mimo-v2.6-flash",
      "NUWAX_API_KEY": "<YOUR_API_KEY>",
      "NUWAX_MODEL_CONTEXT_WINDOW": "128000",
      "NUWAX_THINKING_CONFIG": "{\"default_effort\":\"high\",\"reasoning_effort_levels\":[\"low\",\"high\"],\"thinking_effort_style\":\"adaptive\"}"
    }
  }
}
```

JSON 在宿主 env 里是一个**字符串**(引号要转义),引擎与适配器用同一套校验;写错会在适配器
启动时报 `Invalid NUWAX_THINKING_CONFIG.<路径>`。平台侧按部署保存这个对象,用户换模型服务时
只换这一组 env,不要把上一个部署的 `NUWAX_THINKING_CONFIG` 带过去。

在宿主里新建会话,发一句「请只回复:OK」,收到回复即接入完成。
也可以不全局安装,直接 `npx -y @nuwax-ai/nuwax-harness-acp-ts` 作为 command。

> **不想在宿主里配一串变量?** 也可以只用全局配置文件:按第一部分 §1.5 写好
> `~/.nuwax-harness/config.toml`,宿主 `env` 里只留 Key(如 `GLM_API_KEY`)即可,
> 其余变量都不用设——适配器的 app-server 同样读该配置(已实测)。
> 注意:一旦设了 `NUWAX_BASE_URL` 等网关变量,它们会**覆盖**配置文件里的
> provider 选择(优先级见附录 B),两者不要混用。

## 2.3 网关变量

| 变量 | 说明 | 默认 |
| --- | --- | --- |
| `NUWAX_BASE_URL` | 平台的协议基址(必填,设置即启用环境网关)。不要自行拼接 `/chat/completions`、`/responses`、`/messages` | 无 |
| `NUWAX_API_KEY` | 该端点的 Key。建议只设这一个,避免与其他 Key 串用 | 无 |
| `NUWAX_API_PROTOCOL` | 协议族:`openai` 或 `anthropic` | `openai` |
| `NUWAX_WIRE_API` | OpenAI 族内的 wire:`chat` 或 `responses`。**Anthropic 协议时不要设置**(由 `NUWAX_API_PROTOCOL=anthropic` 选择);不设时默认 `chat`(1.2.47 起,多数国内网关的 Chat 实现比 Responses 完整) | `chat`(`NUWAX_BRIDGE=native` 时为 `responses`) |
| `NUWAX_BRIDGE` | 传输桥:`rig`、`native`。`native` 仅支持 OpenAI Responses;单独设置而不设 base URL 会报错 | `rig` |
| `NUWAX_MODEL` | 平台的实际模型 ID。网关激活时会覆盖默认模型 | 无 |
| `NUWAX_MODEL_CONTEXT_WINDOW` | 模型真实上下文窗口(token 数,正整数)。强烈建议按平台规格填写,本地预算与压缩依赖它 | 无 |
| `NUWAX_MAX_OUTPUT_TOKENS` | 每次生成的输出上限(正整数,不是上下文窗口)。CLI 与 ACP 两侧同名同义,一处配置两侧通用;非法值会在适配器启动时报错 | 不设 |
| `NUWAX_PROVIDER_ID` | 网关的 provider ID(可选) | `custom-gateway` |
| `NUWAX_PROVIDER_NAME` | 网关展示名(可选),缺省回退 `NUWAX_MODEL`,再回退 `Custom Gateway` | — |
| `NUWAX_THINKING_CONFIG` | **推荐**。一个 JSON 描述当前部署的思考行为:`default_effort` / `force_off` / `reasoning_effort_levels` / `reasoning_can_disable` / `thinking_off`(Chat)/ `thinking_inline`(Chat)/ `thinking_effort_style`(Anthropic)。字段与规则见 §1.3「思考行为」。适配器消费它:意图字段进会话(用户选档优先,`force_off` 钉住),provider 字段进环境网关的 provider;**不会**把它原样转发给引擎子进程 | 不设 |
| `NUWAX_DISABLE_THINKING` | 设为 `true`/`1`/`yes`/`on` 时把推理力度固定为 `none`,即**关闭思考**。等价于 JSON 的 `force_off`;两者都设须一致。适配器消费,不转发给引擎 | 不启用 |
| `NUWAX_MODEL_REASONING_EFFORT` | 推理力度。等价于 JSON 的 `default_effort`;两者都设须一致。不设时请求不带 effort 字段(由模型侧走自身默认),不再无条件钉 `medium` | 不设 |
| `NUWAX_REASONING_EFFORT_LEVELS` | 逗号分隔的档位表,声明该网关模型真实接受的档位(如 `low,high,max`)。等价于 JSON 的 `reasoning_effort_levels`;**只校验,不选**(适配器不再取首项当默认)。适配器把它写进网关的 provider 定义,宿主的档位选项就是这张表;选了表里没有的档位在**请求发出前**报错 | 不设(宽松) |

> 请求/流重试与流空闲超时(`NUWAX_REQUEST_MAX_RETRIES` / `NUWAX_STREAM_MAX_RETRIES` /
> `NUWAX_STREAM_IDLE_TIMEOUT_MS`)属于 **CLI 启动组**,适配器不读它们,ACP 侧固定用
> 引擎默认值(4 / 5 / 300000 毫秒)。

## 2.4 通用与运维变量

| 变量 | 说明 |
| --- | --- |
| `NUWAX_PATH` | 指定其他 harness 可执行文件的绝对路径;默认用包内依赖。不能带子命令。别名 `CODEX_PATH` |
| `NUWAX_HARNESS_CACHE_DIR` | harness 二进制缓存根目录(绝对路径);默认 `~/.nuwax-harness-cache` |
| `NUWAX_CONFIG` | JSON 对象,合并进会话配置(高级用法)。别名 `CODEX_CONFIG` |
| `MODEL_PROVIDER` | 无活动网关时的 provider 选择;**不要**与环境网关同时表达矛盾选择 |
| `INITIAL_AGENT_MODE` | 初始模式:`read-only` / `workspace-write` / `agent` / `agent-full-access` |
| `NO_BROWSER` | 设置后隐藏浏览器登录入口 |
| `APP_SERVER_LOGS` / `NUWAX_LOG_DIR` | 日志目录(两者同义,`APP_SERVER_LOGS` 优先;`NUWAX_LOG_DIR` 别名 `CODEX_LOG_DIR`)。每天两个文件:`app-server.<日期>.log`(适配器收发,只记字节数)与 `engine.<日期>.log`(引擎 tracing 文本)。协议流量不含 Key 原文;引擎日志含工作内容,按敏感数据管理 |
| `NUWAX_HARNESS_LOG_DIR` | **引擎**自己的日志落点(`logs_2.sqlite` 等),必须是绝对路径;适配器把它作为 `-c log_dir=...` 传给引擎。不设时引擎写 `$CODEX_HOME`——ACP 宿主下每个项目一个隔离目录,排障要逐个项目找 |
| `NUWAX_ACP_APP_SERVER_CRASH_LIMIT` | 可选运维参数:引擎 app-server 在崩溃窗口内自动重启的次数上限(默认 `5`),超过后停止自动重启 |
| `NUWAX_ACP_APP_SERVER_CRASH_WINDOW_MS` | 可选运维参数:上述崩溃计数的时间窗口,毫秒(默认 `300000`,即 5 分钟) |
| `DISABLE_MCP_CONFIG_FILTERING` | `=true` 关闭 MCP 配置的冲突过滤。默认:会话请求的 MCP server 若与 config.toml 里已有的同名,跳过它(避免 url 与 stdio 两类 schema 被深合并);设后全部照配 |
| `DEFAULT_AUTH_REQUEST` | JSON,宿主未指定鉴权方式时使用的默认鉴权请求(高级用法,一般不设) |

## 2.5 引擎侧开关(环境变量同样生效)

适配器把环境原样传给 app-server 子进程,因此**第一部分 §1.3 里"自动压缩 /
图片预算 / 工具与出站"这几组变量在这里同样有效**。适配器自己消费的
`NUWAX_BASE_URL`、`NUWAX_WIRE_API`、`NUWAX_API_PROTOCOL`、`NUWAX_API_KEY`、
`NUWAX_BRIDGE`、`NUWAX_MAX_OUTPUT_TOKENS`,以及**全部思考相关变量**
(`NUWAX_THINKING_CONFIG`、`NUWAX_REASONING_EFFORT_LEVELS`、`NUWAX_MODEL_REASONING_EFFORT`、
`NUWAX_DISABLE_THINKING`、`NUWAX_THINKING_OFF_STYLE` / `NUWAX_THINKING_OFF`,以及
`CODEX_MODEL_REASONING_EFFORT` / `CODEX_DISABLE_THINKING` 别名)都会从子进程环境剥离,因此不会触发引擎"启动组不完整/孤立设置"的报错,也不会给
引擎留下第二份默认值(`NUWAX_MODEL` 例外地留在子进程环境里,单独设置它本来就合法:只换
模型不换端点)。思考相关的意图与 provider 字段由适配器经会话和网关定义传给引擎。

对 ACP 宿主最常需要显式设置的变量:

| 变量 | 什么时候要设 |
| --- | --- |
| `NUWAX_UPDATE_PLAN` | 需要 `update_plan` 待办清单时设 `true`(上游已改为 opt-in,默认关闭);显式 `false` 可压过 `config.toml` 的开启配置 |
| `NUWAX_TOOL_SEARCH` | 自托管/第三方网关不认识 `tool_search` 线格式,或需要确定性工具表:设 `false` |
| `NUWAX_FREEFORM_TOOLS` | 第三方 Responses 线的网关确实支持 custom/freeform 工具时设 `1`;默认改写成 function 包装 |
| `NUWAX_BYPASS_HOOK_TRUST` | 没有 TUI 审阅步骤的宿主要让**未审阅项目**的 hook 也执行时设 `true`(宽闸,放开命令执行);受信项目的 hook 本就自动注册,无需设置 |
| `NUWAX_REQUEST_IMAGE_MAX_BYTES` | 宿主常把整屏截图塞进上下文,网关 32 MiB 限制被撞:默认 20 MiB,可下调 |
| `NUWAX_OPENAI_EGRESS` | 默认关闭;确需 OpenAI 第一方插件/远程控制出站时才设 `1` |
| `NUWAX_MODEL_CONTEXT_WINDOW` | 模型真实上下文窗口(token,正整数)。本地预算与自动压缩都由它派生;不设则依赖模型目录或平台声明 |
| `NUWAX_AUTO_COMPACT_TOKEN_LIMIT` / `NUWAX_AUTO_COMPACT_RATIO` | 自动压缩触发点:绝对 token 阈值 / 窗口比例。都不设时按窗口 **80%** 触发;显式阈值直接生效不封顶 |
| `NUWAX_IMAGE_MAX_BYTES` | 单张图片入历史的编码体积上限(默认按线路 2 MiB 或不限);宿主常塞大截图时按需上调 |
| `NUWAX_IMAGE_ENTRY_MAX_TOTAL_BYTES` / `NUWAX_IMAGE_ENTRY_MAX_BYTES` / `NUWAX_IMAGE_MAX_COUNT` | 工具输出图片入口限额(默认 24 MiB / 16 MiB / 8 张);宿主或 MCP 返回大截图、日志出现 `[omitted N image(s): …]` 时按需上调 |

> 这些变量适配器不消费、**原样透传给引擎**,在 ACP 接入下同样生效(取值与校验
> 规则见第一部分 §1.3 对应行)。

## 2.6 平台配置示例

> 把 `<YOUR_API_KEY>` 换成你自己的 Key。以下基址与模型名来自各平台公开文档。

#### MiMo(小米)

```bash
# Chat Completions
export NUWAX_BASE_URL='https://token-plan-cn.xiaomimimo.com/v1'
export NUWAX_API_PROTOCOL='openai'
export NUWAX_WIRE_API='chat'

# 或 Responses(同一基址)
# export NUWAX_WIRE_API='responses'

# 或 Anthropic Messages
# export NUWAX_BASE_URL='https://token-plan-cn.xiaomimimo.com/anthropic'
# export NUWAX_API_PROTOCOL='anthropic'
# unset NUWAX_WIRE_API

export NUWAX_API_KEY='<YOUR_API_KEY>'
export NUWAX_MODEL='mimo-v2.6-flash'          # 或 mimo-v2.5
export NUWAX_MODEL_CONTEXT_WINDOW='128000'    # 按平台实际规格填写

# 思考行为(一个 JSON;Chat 线实测 none 与模板开关都能关,Anthropic 线档位要和 adaptive 一起发):
# export NUWAX_THINKING_CONFIG='{"default_effort":"high","reasoning_effort_levels":["low","high"],"thinking_effort_style":"adaptive"}'   # Anthropic 线
# export NUWAX_THINKING_CONFIG='{"default_effort":"none","thinking_off":{"mimo-v2.6-flash":"none"}}'                                       # Chat 线:默认关
```

#### GLM(智谱)

注意三条协议使用**不同基址**:

```bash
# Chat Completions
export NUWAX_BASE_URL='https://open.bigmodel.cn/api/coding/paas/v4'
export NUWAX_API_PROTOCOL='openai'
export NUWAX_WIRE_API='chat'

# 或 Responses(独立基址)
# export NUWAX_BASE_URL='https://open.bigmodel.cn/api/v1'
# export NUWAX_WIRE_API='responses'

# 或 Anthropic Messages
# export NUWAX_BASE_URL='https://open.bigmodel.cn/api/anthropic'
# export NUWAX_API_PROTOCOL='anthropic'
# unset NUWAX_WIRE_API

export NUWAX_API_KEY='<YOUR_API_KEY>'
export NUWAX_MODEL='GLM-5.3-Flash'
export NUWAX_MODEL_CONTEXT_WINDOW='1000000'    # GLM-5.3-Flash 实测 ~1M(非 128k)
# 声明真实档位(GLM-5.3 系列只有 low/high/max),选表外档位会在请求前报错:
# export NUWAX_THINKING_CONFIG='{"default_effort":"high","reasoning_effort_levels":["low","high","max"]}'
# GLM-5.3-Flash 不可关思考(Coding Plan 网关拒绝;实测):要本地拒绝而不是被网关 400,加
#   "reasoning_can_disable": false
# Anthropic 线正档位用 output_config.effort 单发(实测),即不设 thinking_effort_style
```

#### Step(阶跃)

```bash
# Chat Completions
export NUWAX_BASE_URL='https://api.stepfun.com/step_plan/v1'
export NUWAX_API_PROTOCOL='openai'
export NUWAX_WIRE_API='chat'

# 或 Anthropic Messages
# export NUWAX_BASE_URL='https://api.stepfun.com/step_plan'
# export NUWAX_API_PROTOCOL='anthropic'
# unset NUWAX_WIRE_API

export NUWAX_API_KEY='<YOUR_API_KEY>'
export NUWAX_MODEL='step-5-preview'           # 或 step-3.7-flash
export NUWAX_MODEL_CONTEXT_WINDOW='128000'
```

#### 自定义 / 私有部署模型(vLLM / Ollama / 公司网关聚合层)

目录里没有条目,**`NUWAX_MODEL_CONTEXT_WINDOW` 必填**——不配会用 272k 合成占位,
自动压缩与上下文预算失真(引擎启动日志有 `placeholder_context_window` warn)。

最小可用(以 vLLM 起的 Qwen 为例,OpenAI 兼容端点):

```bash
export NUWAX_BASE_URL='http://10.0.0.5:8000/v1'
export NUWAX_API_PROTOCOL='openai'
export NUWAX_WIRE_API='chat'
export NUWAX_API_KEY='empty'                 # vLLM 未开鉴权时随意非空
export NUWAX_MODEL='Qwen3-235B-A22B'
export NUWAX_MODEL_CONTEXT_WINDOW='131072'   # ★ 必填:按部署参数(max-model-len)填
export NUWAX_MAX_OUTPUT_TOKENS='8192'        # 建议显式,别吃满窗口

# 思考行为按部署声明(不按模型名推断;vLLM/SGLang 的"关"写法取决于模板与启动参数):
# 探测方法:对 /tokenize 看预填(裸 <think> = 默认开),或分别试 reasoning_effort:"none" 与
# chat_template_kwargs.enable_thinking=false,对比响应里的 reasoning_tokens 是否为 0。
# export NUWAX_THINKING_CONFIG='{"default_effort":"none","thinking_off":{"Qwen3-235B-A22B":"chat_template_kwargs"}}'
# export NUWAX_THINKING_CONFIG='{"default_effort":"none","thinking_off":{"Qwen3-235B-A22B":"none"}}'   # 另一种写法

# 以 m10092 部署的 qwen4-35b-a3b 为例(2026-12-14 经 ACP 适配器实测,两条都生效):该部署模板层只认
# low/high/xhigh(none 会 400),默认关闭思考(预填 <think></think>),未开 reasoning parser——开思考时
# 思考走普通 content、靠 </think> 分隔。
# 开启思考(默认 low;思考从首个响应起拆进 thinking 块):
# export NUWAX_THINKING_CONFIG='{"default_effort":"low","reasoning_effort_levels":["low","high","xhigh"],"thinking_inline":true}'
# 关闭思考(发 chat_template_kwargs.enable_thinking=false,不发 reasoning_effort;不要写 thinking_inline:true):
# export NUWAX_THINKING_CONFIG='{"default_effort":"none","reasoning_effort_levels":["low","high","xhigh"],"thinking_off":{"qwen4-35b-a3b":"chat_template_kwargs"}}'

# 按需微调(都可不设):
# export NUWAX_AUTO_COMPACT_RATIO='0.7'      # 窗口 70% 就压缩(默认 80%)
# export NUWAX_IMAGE_MAX_BYTES='4194304'     # 多模态部署放宽单图到 4 MiB
# export NUWAX_TOOL_SEARCH='false'           # 网关不认识 tool_search 线格式时
```

对接检查清单:

- [ ] `NUWAX_MODEL_CONTEXT_WINDOW` == 部署的真实窗口(max-model-len / 平台规格)
- [ ] 协议对齐:OpenAI 兼容端点用 `chat`;暴露了 `/v1/responses` 才用 `responses`;
      Anthropic 端点用 `API_PROTOCOL=anthropic`
- [ ] 思考行为:用 `NUWAX_THINKING_CONFIG` 声明允许档位 / 默认档位 / 关的写法(按部署探测后
      声明,见 §1.3);模型不可关时加 `"reasoning_can_disable": false` 让它在请求前拒绝
- [ ] 开思考:模板预填 `<think>` 且未开 reasoning parser 的部署加 `"thinking_inline": true`
      (否则每个会话首个响应的思考在正文里);关思考时不要写它。`default_effort` 与
      `reasoning_effort_levels` 一起声明,否则宿主选模型后档位会被清掉
- [ ] 图片:宿主会塞整屏截图时确认 `NUWAX_REQUEST_IMAGE_MAX_BYTES`(默认 20 MiB)
  不超过网关请求体上限

## 2.7 在 ACP 宿主里接入

ACP 是 stdio 协议:由宿主负责启动适配器进程。**环境变量必须配进宿主的 agent 环境**,
只在终端 `export` 对已运行的宿主无效(§2.2 的最小配置即宿主 `env` 块的完整内容)。

切换平台 = 换一组 `NUWAX_BASE_URL` / `NUWAX_API_PROTOCOL` / `NUWAX_WIRE_API` /
`NUWAX_API_KEY` / `NUWAX_MODEL` / `NUWAX_THINKING_CONFIG`,重启适配器即可。

**对接步骤**(平台把模型服务接进宿主):

1. **按部署准备一组 env**:`NUWAX_BASE_URL` / `NUWAX_API_PROTOCOL` / `NUWAX_WIRE_API`(Anthropic
   时省略)/ `NUWAX_API_KEY` / `NUWAX_MODEL` / `NUWAX_MODEL_CONTEXT_WINDOW`,以及
   `NUWAX_THINKING_CONFIG`(§1.3)。同一个模型 ID 在不同部署可以是不同的 JSON。
2. **写进宿主的 agent env**(§2.2 的 JSON 块),不是终端 `export`——宿主拉起适配器时只读自己的 env。
3. **启动并验证**:新建会话发「请只回复:OK」。看三件事:① 回复正常;② `session/new` 返回的
   `reasoning_effort` 选项里是 `reasoning_effort_levels` 声明的档位、当前值是 `default_effort`;
   ③ 需要时抓包核对线上 body(关思考:Chat 线是模板开关或 `reasoning_effort:"none"`,Anthropic
   线是 `thinking:disabled`;正档位:Chat 线 `reasoning_effort`,Anthropic 线按
   `thinking_effort_style`)。
4. **用户在宿主里选档**:用户选择优先于 `default_effort`;选表外档位在请求前报错;
   `force_off=true` 时改选被拒。
5. **切部署**:换 env 重启适配器。另一个地址 = 另一个部署,不继承上一个部署的 thinking 字段。

**写法怎么确定**(`thinking_off` / `thinking_effort_style` 按部署探测,不按模型名猜):

- Chat 线关思考:对端点分别试 `reasoning_effort:"none"` 与
  `chat_template_kwargs.enable_thinking=false`,看响应的 `reasoning_tokens`(或 `reasoning_content`)
  是否为 0;vLLM 还可用 `/tokenize` 看预填(裸 `<think>` = 默认开,闭合 `<think></think>` = 关)。
  都能关就选一个写进 `thinking_off`;都不行就不声明,引擎会省略并提示。
- Anthropic 线正档位:分别试 `output_config.effort` 单发与 `thinking:adaptive + output_config.effort`,
  对比不同档位下的思考长度;哪种有差异就声明哪种(`output_config` / `adaptive`)。
- 不可关的模型(网关明确拒绝关):声明 `reasoning_can_disable:false`(须同时给档位表),
  让它在请求前拒绝而不是被网关 400。

**已实测的部署**(仅供对照;换部署请重新探测):

| 部署 | 线 | 关思考 | 正档位 |
| --- | --- | --- | --- |
| Qwen4-35B-A3B(m10092 vLLM,模板默认关) | Chat | `thinking_off` = `chat_template_kwargs` | `reasoning_effort` |
| Qwen3.8-27B(nuwao link vLLM,模板默认开) | Chat | `thinking_off` = `none`(或模板开关);省略会继续思考 | `low`(该端点拒绝 `high`) |
| MiMo Token Plan flash/pro | Chat / Anthropic | Chat:`none`;Anthropic:`thinking:disabled` | Anthropic 必须 `thinking_effort_style:adaptive` |
| GLM-5.3-Flash Coding Plan | Chat / Anthropic | 不可关 → `reasoning_can_disable:false` | Anthropic:`output_config`(默认) |
| MiniMax M3 / M3.1-Flash | Chat / Anthropic | Chat 省略即无 reasoning;Anthropic M3 `disabled`,M3.1-Flash 不可关 | Anthropic `thinking_effort_style:adaptive` |
| Kimi k3 | Chat / Anthropic | Chat 未取证(省略 + 提示);Anthropic `disabled` | Chat `low`;Anthropic 四种写法均无效 |

## 2.8 排查

| 现象 | 原因与处理 |
| --- | --- |
| `session/new` 返回 Authentication required | base URL 变量没有进入适配器进程的环境;检查宿主的 env 配置 |
| 提示 binary is not installed | 已设 `NUWAX_HARNESS_CACHE_DIR` 时,用**同一个值**运行一次 `nuwax-harness --version` 触发下载;未设时运行一次 `nuwax-harness --version`,或设 `NUWAX_PATH` 指向已有二进制,或设 `NUWAX_HARNESS_CACHE_DIR` 指向安装期与运行期共享的缓存根目录 |
| 平台报 effort 取值不支持 / 不支持关闭思考 | 什么都不设时请求不带 effort 字段(由模型侧走自身默认)。要固定档位或声明档位,用 `NUWAX_THINKING_CONFIG`(`default_effort` / `reasoning_effort_levels`,见 §1.3):选了表外档位在**请求发出前**报错(点名缺哪个档位),不再被网关静默映射(直连官方端点也可能不校验,实测对 `medium`/`minimal`/`ultra` 一律 200,所以 200 不代表档位被采纳)。显式给的 `default_effort` 不在档位表里,JSON 本身在启动期报错,不代为替换——静默改写比报错更糟 |
| 宿主的档位选项是空的 / 选档位报 Invalid params | 适配器 ≥1.2.73 起,环境网关的模型也会出现在模型列表里并带上 `reasoning_effort_levels` 声明的档位;旧版本对不在引擎目录里的网关模型不宣传档位。升级适配器,或在 JSON 里声明 `reasoning_effort_levels` |
| 普通消息里看到了 thinking 内容,而不是在 thinking 块里 | 部署的模板把思考以普通 content 发出(预填裸 `<think>`,直到 `</think>`)。**每个会话的首个响应是这样是正常的**——引擎在观察这个流,同一部署+模型+思考设置的后续响应会自动把思考放进 thinking 块。若之后仍然如此:① 让部署方开 reasoning parser(vLLM/SGLang `--reasoning-parser`),线上直接是 `reasoning_content`,根治;② 或在 `NUWAX_THINKING_CONFIG` 里加 `"thinking_inline":true` 强制从首个响应起拆分。反过来,若某部署被误拆(回答整段进了 thinking),加 `"thinking_inline":false` 全部关闭 |
| 宿主里看不到工具调用 | ① 子代理(spawnAgent)内部的工具调用默认不转发给宿主:宿主声明 subagent 能力(v2 或 `session.subagents`)才会收到子会话的工具调用;不声明时只看到根线程上的 `spawnAgent` 这一个工具调用。② `update_plan` / `request_user_input` 不走 tool_call:分别是 plan 更新与 elicitation。③ `reasoning` 块不是工具 |
| 选了"关思考"但模型仍在思考 / 收到"本轮使用厂商默认"提示 | 当前路由没声明关的写法,引擎省略了开关(不猜),由部署默认决定。Chat 线在 `thinking_off` 里按精确模型 ID 声明写法;Anthropic 线固定发 `thinking:{type:"disabled"}`,网关拒绝的模型用 `reasoning_can_disable:false` 让它请求前拒绝 |
| 宿主 `providers/set` 到另一个地址后,档位/写法变了 | 这是设计:另一个地址 = 另一个部署,目标部署没下发就不继承任何旧 thinking 字段或默认值。同一地址的 `providers/set` 会保留 provider 已声明的 thinking 字段 |
| 改档位报 "This deployment pins thinking off" | 部署下发了 `force_off=true`,会话被钉在关思考;要改档位需改部署配置 |
| 401 / 鉴权失败 | Key 与基址不属于同一平台或套餐;只设一把 Key,避免串用 |
| unknown model / 模型不存在 | 模型变量拼写与平台不一致(注意大小写) |
| 网关返回 413 / 宿主对话越聊越慢 | 图片占请求体:设 `NUWAX_REQUEST_IMAGE_MAX_BYTES`(默认 20 MiB)、必要时 `NUWAX_IMAGE_MAX_BYTES`;长会话另见下面两行 |
| 工具截图被省略(`[omitted N image(s): …]`) | 命中工具输出图片入口限额:调 `NUWAX_IMAGE_ENTRY_MAX_TOTAL_BYTES` / `NUWAX_IMAGE_ENTRY_MAX_BYTES` / `NUWAX_IMAGE_MAX_COUNT`(见 §1.3;适配器不消费,原样透传) |
| 模型不认识 `tool_search` 线格式 / MCP 工具行为异常 | 设 `NUWAX_TOOL_SEARCH=false` 让 MCP 工具全量直出;非法值会让引擎拒绝启动 |
| 上下文窗口耗尽报错 "ran out of room in the model's context window" | 1.2.25 起(内置引擎 0.18.25)该场景会**自动压缩后重试**,正常使用不应再见到该错误;若仍出现,见第一部分 §1.7 同名行 |
| 大窗口会话切到小窗口模型后卡住 / 报超窗 | 内置引擎 0.18.30 起由**迁移压缩**自动处理(宿主侧无需任何配置);若仍出现,见第一部分 §1.7 同名行 |
| 上下文裁剪异常 | 上下文窗口变量未设或与实际不符;输出、文本和图片都占窗口 |
| bridge 相关报错 | `native` 只能配 Responses;已移除的 `genai` 值报 `Invalid ...; expected "rig" or "native"`;单独设 bridge 不设 base URL 会报错 |
| 宿主发送了 `providers/set` 或显式 `authenticate` | 路由与凭据按优先级**替换**环境网关;thinking 字段按部署处理:"同一部署"= 同一地址 + 同一 wire + 同一**有效**桥(省略 = rig),同部署保留 provider 已声明的,否则不继承;`_meta.bridge` 可显式指定桥。想继续用部署环境,不要让宿主主动改登录方式 |
| 日志排查 | 设 `APP_SERVER_LOGS=<目录>`(或 `NUWAX_LOG_DIR=<目录>`)后重试,查 `engine.<日期>.log`(引擎行为,含 tracing 文本)与 `app-server.<日期>.log`(适配器收发字节数)。引擎日志不由 `RUST_LOG` 以外的开关控制;不想要可设 `NUWAX_LOG_ENGINE_STDERR=0`。发出去前先过一遍内容,引擎日志含工作区信息 |

---

# 附录

## A. CLI ↔ ACP 变量换算

| 语义 | CLI(第一部分) | ACP(第二部分) |
| --- | --- | --- |
| 协议 + wire | 单变量 `NUWAX_WIRE_API`(`chat` / `responses` / `anthropic`) | 拆成两变量:`NUWAX_API_PROTOCOL`(`openai`/`anthropic`)+ `NUWAX_WIRE_API`(`chat`/`responses`,anthropic 时不设) |
| 基址 / Key / 模型 / 桥 | `NUWAX_BASE_URL` / `NUWAX_API_KEY` / `NUWAX_MODEL` / `NUWAX_BRIDGE` | 同名同义 |
| 输出上限 | `NUWAX_MAX_OUTPUT_TOKENS` | 同名同义,一处配置两侧通用 |
| 重试与流空闲超时 | `NUWAX_REQUEST_MAX_RETRIES` / `NUWAX_STREAM_MAX_RETRIES` / `NUWAX_STREAM_IDLE_TIMEOUT_MS` | **CLI 启动组专用**;适配器不读,ACP 侧用引擎默认值 |
| 思考行为(推荐) | `NUWAX_THINKING_CONFIG`(同一 JSON) | 同名同义;意图进会话、provider 字段进网关定义,不转发给引擎 |
| 推理力度 / 关思考 | `NUWAX_MODEL_REASONING_EFFORT`(取 `none` 即关思考) | 档位同上;关思考另有 `NUWAX_DISABLE_THINKING=true`(= JSON 的 `force_off`)。两者都在适配器消费,不转发 |
| 档位表 | `NUWAX_REASONING_EFFORT_LEVELS` | 同名同义(= JSON 的 `reasoning_effort_levels`);适配器写进网关 provider,**只校验不选** |
| 关的写法 / 正档位写法 | config.toml 的 `thinking_off` / `thinking_effort_style`(或 JSON 同名字段) | 同上,经 JSON 或 `providers/set` 的 `_meta.thinking` |
| 上下文窗口 / 自动压缩 | `NUWAX_MODEL_CONTEXT_WINDOW` / `NUWAX_AUTO_COMPACT_TOKEN_LIMIT` / `NUWAX_AUTO_COMPACT_RATIO` | 同名同义(引擎侧生效) |
| 图片预算 | `NUWAX_IMAGE_MAX_BYTES` / `NUWAX_REQUEST_IMAGE_MAX_BYTES` / `NUWAX_IMAGE_ENTRY_MAX_*` / `NUWAX_IMAGE_MAX_COUNT` | 同名同义(引擎侧生效);入口限额的含义、范围与默认值见 §1.3「工具输出图片入口」 |
| 工具表 / 出站 | `NUWAX_TOOL_SEARCH` / `NUWAX_OPENAI_EGRESS` | 同名同义(引擎侧生效) |
| 状态目录 | `NUWAX_HOME` | 同名同义 |

## B. 配置优先级

同一进程内只选一套入口,从高到低:

1. 显式 CLI 模型/provider 选择(如 `-m`、`-c model_provider=<id>`)
2. 显式 `-c` 配置键(如 `-c model_context_window=131072`)
3. 环境变量(`NUWAX_*`,本次运行)
4. 配置文件(config.toml,长期生效)

注意:环境变量与 config.toml 同时表达了同一件事且互相矛盾时,以高优先级一方为准;
接入方建议只选"环境变量"或"config.toml"其中一种方式,不要两边都写。

## C. 变量总索引

| 变量 | 生效层 | 一句话 | 默认 |
| --- | --- | --- | --- |
| `NUWAX_BASE_URL` | 两侧(网关) | 平台协议基址 | 必填 |
| `NUWAX_WIRE_API` | 两侧(网关) | `chat`/`responses`/`anthropic`(ACP 拆协议族另设) | 必填 / ACP `chat`(`native` 桥 `responses`) |
| `NUWAX_API_KEY` | 两侧(网关) | 端点 Key | 必填 |
| `NUWAX_MODEL` | 两侧(网关) | 平台模型 ID | 必填 |
| `NUWAX_BRIDGE` | 两侧(网关) | `rig`/`native` | `rig` |
| `NUWAX_API_PROTOCOL` | ACP | `openai`/`anthropic` | `openai` |
| `NUWAX_PROVIDER_ID` / `NUWAX_PROVIDER_NAME` | ACP | 网关 provider 的 ID / 展示名 | `custom-gateway` / 回退模型名 |
| `NUWAX_MAX_OUTPUT_TOKENS` | 两侧 | 单次输出上限 | 不设 |
| `NUWAX_REQUEST_MAX_RETRIES` / `NUWAX_STREAM_MAX_RETRIES` | CLI 启动组 | 请求 / 流重试 | 4 / 5 |
| `NUWAX_STREAM_IDLE_TIMEOUT_MS` | CLI 启动组 | 流空闲超时(毫秒) | 300000 |
| `NUWAX_MODEL_CONTEXT_WINDOW` | 两侧 | 模型真实上下文窗口 | 按模型目录 |
| `NUWAX_THINKING_CONFIG` | 两侧 | **推荐**:一个 JSON 描述部署的思考行为(默认档位 / 强制关 / 允许档位 / 能否关 / 关与正档位的写法 / 内联思考拆分) | 不设 |
| `NUWAX_MODEL_REASONING_EFFORT` | 两侧 | 推理力度(= JSON `default_effort`) | 不发档位 |
| `NUWAX_REASONING_EFFORT_LEVELS` | 两侧 | 网关真实档位表(= JSON `reasoning_effort_levels`;选了非法档位请求前报错) | 宽松 |
| `NUWAX_DISABLE_THINKING` | ACP | 关闭思考(= JSON `force_off`) | 不启用 |
| `NUWAX_THINKING_OFF_STYLE` / `NUWAX_THINKING_OFF` | 两侧 | Chat 线关的写法(= JSON `thinking_off`);后者为旧名别名 | 不设 |
| `NUWAX_AUTO_COMPACT_TOKEN_LIMIT` / `NUWAX_AUTO_COMPACT_RATIO` | 引擎 | 自动压缩阈值 / 窗口比例 | 80% 窗口 |
| `NUWAX_IMAGE_MAX_BYTES` | 引擎 | 单图编码预算 | 按线路(2 MiB 或不限) |
| `NUWAX_REQUEST_IMAGE_MAX_BYTES` | 引擎 | 整请求内联图片预算 | 20 MiB |
| `NUWAX_IMAGE_MAX_COUNT` | 引擎 | 工具输出单次保留图片数 | 8 |
| `NUWAX_IMAGE_ENTRY_MAX_BYTES` | 引擎 | 工具输出单图入口字节上限 | 16 MiB |
| `NUWAX_IMAGE_ENTRY_MAX_TOTAL_BYTES` | 引擎 | 工具输出图片合计字节上限 | 24 MiB |
| `NUWAX_TOOL_SEARCH` | 引擎 | `false` = 工具首轮全量直出 | 官方默认 |
| `NUWAX_OPENAI_EGRESS` | 引擎 | `=1` 才允许 OpenAI 第一方出站 | 关闭 |
| `NUWAX_HOME` | 引擎 | 会话与状态目录 | `~/.nuwax-harness` |
| `NUWAX_PATH` | ACP | 指定 harness 可执行文件 | 包内依赖 |
| `NUWAX_HARNESS_CACHE_DIR` | ACP + npm 包 | harness 二进制缓存根目录(绝对路径);安装期与运行期须同值 | `~/.nuwax-harness-cache` |
| `NUWAX_CONFIG` | ACP | 额外会话配置(JSON) | 无 |
| `NUWAX_LOG_DIR` | ACP | 适配器日志目录 | 关闭 |
| `NUWAX_HARNESS_LOG_DIR` | ACP | 引擎日志目录(绝对路径,经 `-c log_dir=` 传给引擎) | `$CODEX_HOME` |
| `NUWAX_UPDATE_PLAN` | 引擎 | `update_plan` 待办清单开关(`true`/`false`) | 关闭 |
| `NUWAX_FREEFORM_TOOLS` | 引擎 | 第三方 Responses 线 custom/freeform 工具逐字透传(`1`);默认改写为 function | 改写 |
| `NUWAX_BYPASS_HOOK_TRUST` | 引擎 | 未受信 hook 显式放行(`true`/`false`,宽闸) | 关闭 |
| `NUWAX_ACP_APP_SERVER_CRASH_LIMIT` / `NUWAX_ACP_APP_SERVER_CRASH_WINDOW_MS` | ACP | 引擎 app-server 崩溃重启上限 / 窗口 | 5 / 300000 |
| `NUWAX_LOG_ENGINE_STDERR` | ACP | `0`/`false`/`no`/`off` 关闭引擎 stderr 落盘(`engine.<日期>.log`) | 开启 |
| `MODEL_PROVIDER` / `INITIAL_AGENT_MODE` / `NO_BROWSER` / `APP_SERVER_LOGS` | ACP | 无网关时的 provider、初始模式、隐藏登录、日志目录 | — |
| `DISABLE_MCP_CONFIG_FILTERING` / `DEFAULT_AUTH_REQUEST` | ACP | 关闭 MCP 配置冲突过滤(`true`)/ 默认鉴权请求(JSON) | 不设 |
