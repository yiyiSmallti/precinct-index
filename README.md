# Index · Alcove 内置自研运行时

Precinct 系列组件之一，总览与跨项目协议见 [precinct-charter](https://github.com/yiyiSmallti/precinct-charter)（[ADR 0005](https://github.com/yiyiSmallti/precinct-charter/blob/main/docs/adr/0005-a-second-runtime-beside-dsh.md)、[ADR 0006](https://github.com/yiyiSmallti/precinct-charter/blob/main/docs/adr/0006-the-agent-is-index.md)、[ADR 0007](https://github.com/yiyiSmallti/precinct-charter/blob/main/docs/adr/0007-plugin-runtimes-pi-and-codex.md)）。

`Index` 跑在 Alcove 随包的 Node 与 `@earendil-works/pi-ai` 上，对外实现 Alcove 运行时 JSON-RPC 子集（stdio）与宿主回连协议 `alcove-bridge/1`，将持久事件日志与发往模型的消息上下文解耦，原生支持 `SOUL.md` 身份、个人上下文、`workspace-write + ask` 审批语义，以及第一方 `Oriel` 浏览器（`oriel/2`）和 `precinct-cli` 托管命令。

许可：MIT。

在 Alcove 启动的 `--isolated-task` 中，使用 `render_html` 以真实浏览器离线打开任务内的 HTML，执行一组操作并保存 PNG。每次调用从新浏览器环境开始，页面、静态资源和截图都限定在当前工作区。宽高默认 1440 × 900，各为 1 到 4096 像素。可以用 `read` 查看截图。只读和计划模式禁止保存，确认模式沿用文件写入审批。

```json
{
  "page": "demo/index.html",
  "output": "截图/详情.png",
  "width": 1280,
  "height": 720,
  "steps": [
    {"action": "click", "value": "#menu"},
    {"action": "click_text", "value": "订单详情"},
    {"action": "wait_for", "value": "dialog[open]"}
  ]
}
```

点击会打开新窗口时，在这一步加入 `"popup": true`。等待异步内容优先用 `wait_for` 指定 CSS 选择器，也可用 `{"action":"wait_ms","value":"300"}` 等待指定毫秒数。

Index 提供同步 `subagent({prompt})`：独立上下文，共用内置工具与审批路径（不暴露插件 MCP 工具，也不能再派子代理），完成后才把答案交回父模型。子代理使用 `ALCOVE_DEFAULT_MODEL` 的 `{provider, model, reasoningEffort?}`；未设置时继承会话路由。`session/wait` 等待子代理结束，宿主 `session.cancel` 会取消子代理及待决审批。

设置 `ALCOVE_WEB_SEARCH={"provider":"alcove-exa"|"alcove-tavily","baseURL":"…"}`（搜索 API）或 `{"provider":"deepseek-official"|"alcove-model-responses","baseURL":"…/v1","model":"…"}`（用会联网搜索的模型：Anthropic Messages 的 web_search 工具或 OpenAI Responses 的 web_search 工具）和 `ALCOVE_WEB_SEARCH_KEY` 后提供 `web_search({queries:[…]})`、`web_fetch({url})`。key 在启动时从环境删除，不传给 shell 子进程；`baseURL` 可指向本地假 provider。未配置或缺 key 时不注册这两个工具。

## 插件会话

Index 的 stdio 方法 `session/prompt` 使用 `sessionId`、`contentBlocks`，支持以下可选字段。Alcove 通过 `runtimeId` 寻址插件会话时由宿主选择 Index。

| 字段 | 行为 |
| --- | --- |
| `messageId` | 客户端指定的非空字符串，缺省由 Index 生成。首次接受返回 `{messageId, running}`。同一会话已排队、待并入回合或已写入历史的 ID 再次提交时返回 `{messageId, duplicate:true, running}`，跳过整条请求。running 表示应答时该会话仍在执行或有待执行输入，与 session/wait 的等待条件相同。 |
| `mode` | 默认 `queue`，依次开新回合。`steer` 在运行中并入同一回合的下一模型步，空闲时开新回合。`inject` 在空闲时只追加历史和日志，下一回合可见，运行中与 `steer` 相同。 |
| `source` | 原样写入 `user/message.data.source`，默认 `{"kind":"user"}`。插件使用 `{"kind":"plugin","plugin":"<插件名>"}`。 |
| `agent` | 本条消息并入历史时，先将角色配置整对象写入 `session/agent.data`。后续省略 `agent` 会沿用最近配置，包括重启后。 |
| `permissionMode` | 会话的权限模式，见下节。省略时沿用会话当前模式。 |

`agent.systemPrompt` 整段替换默认系统提示。每一步模型可见和可执行的工具都受 `agent.tools` 限制，数组中的名字是内置工具和 MCP 工具对模型公开的最终名称。省略时使用该会话原有工具集，空数组禁用全部工具。`agent.model` 可选 `"default"`（默认）或 `"tool"`。后者使用环境变量 `ALCOVE_TOOL_MODEL` 指定的 JSON 路由，例如 `{"provider":"custom","model":"small","reasoningEffort":"low"}`。`reasoningEffort` 可省略；未配置工具模型时沿用会话默认路由。

## 权限模式

每个会话有一个权限模式，决定 Index 自己改文件、跑命令时问不问人。由松到严：

| 模式 | 行为 |
| --- | --- |
| `full` 完全放行 | 都不问，命令不进沙盒。 |
| `workspace` 工作区内放行（默认） | 工作区和临时目录内直接写，命令在 macOS 写沙盒里跑；越界、提权和 `.git/hooks`、`.git/config` 才问。 |
| `accept-edits` 自动接受编辑 | 改文件同 `workspace`，每条命令先问；浏览器点击、输入和会改东西的插件工具也先问。 |
| `ask` 确认每一步 | 改文件、跑命令、上网（`web_search`、`web_fetch`、`browser_open` 等）、浏览器操作、会改东西的插件工具都先问。 |
| `plan` 计划模式 | 只读调研：`write`、`edit` 拒绝；命令在 macOS 只读沙盒里跑（工作区即使在临时目录下也写不了，别的平台逐条问）；不暴露没有 `readOnlyHint` 的插件工具；每一步的运行时上下文加一段计划模式说明。另有 `exit_plan_mode({plan})`：经宿主 `questions.ask` 把 Markdown 计划交给人，选「开始做，自动接受编辑」或「开始做，每步都问」就切到对应模式、同一回合接着做，并写持久事件 `session/permission-mode`（`{mode, reason:"plan-approved"}`）让宿主跟着改；选「接着规划」或写了意见则留在计划模式，模型拿到意见。 |
| `read-only` 只读 | 同计划模式，但没有 `exit_plan_mode`。 |

没给过模式的会话按进程启动时的 `ALCOVE_PERMISSION`（ADR 0018 的档位：`read-only`、`ask`、`workspace`、`full`，Alcove 以外的宿主仍按档位启动 Index），没有就是 `workspace`。设置方式：`session/prompt` 的 `permissionMode` 在本条消息入队前生效；`session/permission-mode/set {sessionId, mode}` 随时切换，从下一个工具调用起生效（运行中的回合也是），返回 `{mode}`。未知模式以 `Unknown permission mode` 拒绝。环境变量 `ALCOVE_PERMISSION_MAX`（组织上限）把所有会话夹在它以内；`ALCOVE_READ_ONLY=1` 仍然优先。子代理随父会话的当前模式，但没有 `exit_plan_mode`。人选的模式（`permissionMode`、`session/permission-mode/set`）变了就写一条持久事件 `session/permission-mode/set`（`{mode}`，宿主不必显示），重启后从日志里的这两种事件恢复，不带模式的 prompt 沿用；宿主下一条 prompt 带的模式为准。插件 MCP 工具也叫 `exit_plan_mode` 时改用别名。

Alcove 通过 `ALCOVE_DENY_DIRS` 和 `ALCOVE_READONLY_DIRS` 下发其他 bot 的记忆目录，分别对应「强制隔离」和「互通（只读）」。目录为按系统路径分隔符分开的绝对路径。`ALCOVE_BOT_MEMORY_HOME` 指定当前 bot 自己的记忆目录，空值表示执行者没有自己的记忆目录。它随进程固定，其中单独列出的组织 bot 子目录仍按名单保护。内置文件工具检查权限，搜索会跳过禁止读取的目录。macOS 的命令和本地 MCP 子进程也受沙盒限制。其他平台在记忆隔离生效时仅提供受控文件工具，命令和本地 MCP 子进程需要系统级沙盒支持。

bot 的大脑另有 `ALCOVE_SEALED_DIRS`（Alcove 自己的数据文件夹：各处对话、设置、控制套接字的令牌）和 `ALCOVE_READ_DIRS`（其中仍可读、不可写的文件夹：这次启动启用的插件包和插件技能）。两种记忆模式下封住的文件夹都不能读；判断一个路径时以包含它的最内层名单文件夹为准，所以封住的文件夹里列为可读的插件包、互通时其他 bot 的记忆能读，自己的文件夹照旧可读写，可读文件夹里再列出的 bot 记忆仍按名单保护。文件工具、搜索、技能加载和 macOS 上的命令、本地 MCP 子进程都按这条走。

## daily 引擎的会话日志文件契约

路径为 `<home>/sessions/<encoded id>/events.jsonl`，其中 `home` 是 Index 的 `--home`。目录名保留 ASCII 字母、数字及 `._-`，其余每个 UTF-16 码元转为 `%` 加至少两位大写十六进制数，最后截取编码结果的前 140 个字符。例如 `daily:main` 对应 `daily%3Amain`。

日志为只追加的 UTF-8 JSON Lines。每个持久事件单独一行，以换行符结束。字段为 `type`、递增整数 `seq`、ISO 8601 字符串 `time` 和事件数据 `data`。实时输出块只通过通知发送。daily 引擎可以在首次 prompt 前预写该会话的日志。Index 在处理该 ID 的首次 prompt 时读回文件，此后从已读的最大序号继续追加。以下两行可作为初始历史：

```jsonl
{"type":"session/agent","seq":1,"time":"2026-12-01T00:00:00Z","data":{"systemPrompt":"整理工作区记录。","tools":[],"model":"tool"}}
{"type":"user/message","seq":2,"time":"2026-12-01T00:00:01Z","data":{"id":"notice-1","role":"user","source":{"kind":"plugin","plugin":"@precinct/daily"},"content":[{"type":"text","text":"本轮需要整理昨日记录。"}]}}
```

恢复时，`user/message.data.id` 用于去重，用户与插件消息、助手消息及工具结果重建模型历史，最后一条 `session/agent` 决定角色配置。

## 上下文压缩（ADR 0010 I2）

压缩的判断、执行和持久化都在 Index（`lib/compaction.js` 决定保留什么，`lib/server.js` 写事件、调模型）。

**策略来源。** `agent.compaction`（可选）由插件经 `session/prompt` 给出：`{budgetTokens?, retainTokens?, style?: "assistant"|"task", always?, model?: "default"|"tool"}`。`style:"assistant"` 是长期主会话：缺省 `always:true`（不受 Alcove「自动压缩」开关影响），预算缺省 = 模型窗口 × `ALCOVE_COMPACTION.thresholdRatio`（没有时 0.8），和任务一样跟着模型窗口走、不另设上限；主人在 Alcove 给模型设的上下文上限照样生效（Alcove 把阈值按「上限 / 窗口」折算），保留缺省预算的 20%。没有这个字段的会话（工作区任务、子代理）照旧按 `ALCOVE_COMPACTION` 的 `auto/thresholdRatio/retainRatio` 算，`style` 为 `task`：预算 = 模型窗口 × `thresholdRatio`，保留 = 预算 × `retainRatio / thresholdRatio`（夹在预算的 5%–50%，缺省 20%）。Alcove 给凭据设了上下文上限时，两个比例都按「上限 / 窗口」折算，所以保留量跟着上限缩小，不按窗口算。写摘要缺省用会话模型，`model:"tool"` 改用 `ALCOVE_TOOL_MODEL`。`retainTokens` 必须小于 `budgetTokens`，否则整条 prompt 以 `Invalid session agent` 拒绝。

**何时压。** 每一步发请求之前估算上下文：有上一步的真实 usage 时为 usage 加之后新增内容，否则（刚恢复、刚压完、模型没报 usage）把系统提示、工具说明、运行时上下文和全部历史按 UTF-8 字节 ÷ 3 向上取整。超过预算就压，回合中途也一样。有真实 usage 时，再按「上一步真实 usage ÷ 同一份上下文的估算」（至少为 1）把估算折成真实 token：截图、服务商回传的推理和分词器会让真实用量是估算的两三倍，不折算时一个长回合按估算「还放得下」，切点落在回合开头，什么也压不掉，真实用量一路涨到窗口。保留量、「当前回合能否整个留在摘要旁边」的上限、瘦身后还超不超和上一步之后新增的内容都按这个倍数折算。模型回超窗错误（context length 一类）时，按一半预算、且最多保留当前内容的四分之一紧急压缩，再重试这一步一次，step 编号不变。超预算的一步没有工具调用、没有文字、因长度上限截断（上下文没给模型留回答空间，DeepSeek 在窗口边上就这样）时，同样按超窗紧急压缩后再试一次；压缩不了或再试仍这样，回合以 `error` 结束并说明上下文满了。在预算内因长度上限截断、续写两次仍没有文字时，回合也以 `error` 结束，不当成空回答的 `completed`。一个回合在第一步之后已经压缩了 6 次（`SPIN_LIMIT`），其间模型既没写出文字、也没调用只看不改之外的工具（`read`、`glob`、`grep`、网页和浏览器的只读工具、插件里标了 `readOnlyHint` 的工具都只算「看」；写文件、跑命令、提问、派子代理、不是只读的插件工具算进展；回合中途主人又发来的话也算），又要压第 7 次时，回合以 `error` 结束并说明在原地打转：每次压缩都把刚读到的内容瘦身或写进摘要，模型又从头翻找，不停下就一直耗着（12-17 造 bot 的 Loom 一个回合压了 21 次、35 分钟没回话）。`/compact [要求]` 作为一条 prompt 在回合队列里手动压缩（同一条 prompt 带的 `agent` 先生效），不调对话模型，后面的文字作为特别要求交给写摘要的模型；它记为 `user/message.data.command:"compact"`，不进模型上下文。

**保留什么。** 最后 `retainTokens` 的内容原样保留，边界落在回合开头；一次工具调用连同它的全部结果是不可拆的一步。当前回合超过保留量、但连同摘要仍放得进预算时整回合保留；放不下时边界落进当前回合的步骤之间，这一回合主人的原话钉住（放在摘要之后，合计上限 2K token），最近一步（最后一条 assistant 消息连同它的结果）总在保留区。回合开头是回合结束后的第一条消息；回合里插进来的 `steer`/`inject` 不算回合开头。

**怎么压。** 先瘦身（不调模型）：保留区之外超过 4000 字的工具结果只留头尾各 800 字和一行「已省略 N 字，见 history_read seq:<n>」，思考内容去掉；瘦身后在预算内就到此为止（只改内存，重启后需要时再瘦一次）；「还超不超」用触发这次压缩的同一个估算减去瘦身省下的量来判断。超窗时保留区也一起瘦身，并记进检查点的 `slimmed`，恢复时照样瘦。否则把保留区之前的部分连同上一份摘要写成新的滚动摘要（回合中途时，这一回合钉住的主人原话也一起给写摘要的模型看，注明会原样留在摘要后面，免得摘要写成「找不到主人的原话」、把模型支去翻记录）：主会话固定「在办 / 已定 / 经过（按天）/ 去哪找原文」几节，回合中途多一节「本回合进展」；任务会话为「目标 / 改过的文件 / 做过的决定 / 试过不行的 / 剩下的事」。超过写摘要模型半个窗口时分段滚动写。摘要必须非空、不超过预算的 15%、主会话含三节标题，否则算失败。写摘要最多试 2 次（模型层不再重试）；仍失败而且已超预算或超窗时机械截断：摘要 = 上一份摘要 + 「MM-DD 到 MM-DD 的对话没能总结，可以用 history_search 找」，丢掉保留区之前的部分（上一份摘要按上限截短，不会越叠越长），这一回合最后的回答末尾加一句「刚才整理记忆没成功，更早的细节我得翻记录才想得起来。」手动压缩失败且未超预算时只报错，不动上下文。

**日志。** 一次压缩依次写：

| 事件 | `data` |
| --- | --- |
| `compaction/start` | `{compactionId, turn, throughSeq, keepFromSeq, reason}`，`reason` 为 `budget`、`overflow`、`manual`、`forget`、`first-run`；首次整理另带 `backfill` |
| `context/checkpoint` | `{compactionId, throughSeq, keepFromSeq, summary, pinned:[seq], slimmed:[seq], model, usage, reason, style, degraded?, version:1}`，追加一行后 `fsync` |
| `compaction/summary` | `{compactionId, turn, summary:[{type:"text",text}]}`，与检查点同一份摘要，供 Alcove 现有的压缩条目显示 |
| `compaction/end` | `{compactionId, turn, error, outcome}`，`outcome` 为 `summarized`、`slimmed`、`truncated`、`failed`、`nothing`（忘掉一天时还有 `stripped`）；降级时 `error` 带写摘要失败的原因 |

**恢复。** `restoreFromLog` 以最后一个字段完整的 `context/checkpoint` 为准：上下文 = 摘要消息 + `pinned` 里 `seq < keepFromSeq` 的消息（原顺序）+ `seq ≥ keepFromSeq` 的全部消息事件。没有检查点时重放全部历史。只有 `compaction/start` 没有检查点（写检查点前被杀）、检查点那一行写了一半，都等同于没压，下次照预算重新压；读回时若最后一行没有换行，先补一个，免得下一条事件接在半行后面一起坏掉。旧版写下的 `compaction/summary` 没有边界，恢复时不看。

**首次整理（ADR 0010 I5，`lib/backfill.js`）。** 恢复后的第一个 `session/prompt` 里，主会话（`style: assistant`、自动压缩没有关掉，看已恢复的 `session/agent`，旧日志没有时看这次 prompt 的 `agent`）的上下文超过预算，并且保留区之前的部分没有检查点、或跨两天以上时，按本机日历把这部分分成天，在后台从最早一天起逐天写进滚动摘要：

- 每天一次 `compaction/start`（`reason: "first-run"`，`backfill: {day, index, total}`）、一个检查点（`backfill: {day, done, total}`，`pinned` 是检查点原先钉住的消息（整理期间一直原样留在上下文里、不进摘要），`slimmed` 为空，`keepFromSeq` 是下一天的第一条，最后一天是保留区的第一条）和 `compaction/end`（带同样的 `backfill`）。写摘要的请求说明这一段是哪一天，摘要必须有那一天的「### MM-DD」节（Dovetail 的日记从这里取）；三次都没有就给那一天写一行「这天的对话没能总结，可以用 history_search 找」，检查点带 `degraded`（不触发回答末尾的说明）。
- 整理期间模型看到的是摘要（已整理的天）加一节「## 还在整理」（已整理几天、哪几天还没进摘要、用 history_search 找）加保留区和之后的新消息，即机械截断；回合照常回答。回合超出预算时只在内存里丢掉最早的部分，不写检查点；超窗时保留的部分也缩短长工具结果后重试；截掉的消息在整理完时按顺序放回，由之后的压缩写进摘要。期间的 `/compact` 不做事。
- `/forget` 在整理期间照常写遗忘标记；正在写摘要的那一天如果含被忘掉的消息，丢掉结果重写；遗忘按单元算，跨午夜的调用和结果一起不发；调用和结果跨了午夜时，忘掉其中一天就连另一天的那部分一起忘（遗忘标记带 `reach: {fromSeq, toSeq, days}`，恢复和整理都按它过滤；另一天已进摘要时由 `reason: forget` 的检查点改写，改写失败时机械去掉这些天的节）；已进摘要的照常由 `reason: forget` 的检查点去掉。写检查点的两者排队进行。
- 写摘要的模型出错（重试 3 次，间隔 2 秒、10 秒）时整理暂停，下一个 `session/prompt` 接着做。进程退出后，恢复从最后一个检查点开始，没整理完的天下一个 prompt 接着整理（即使只剩一天、或已不超预算），`done`/`total` 接着上次数；剩下的已都在保留区里时写一个 `done = total` 的检查点（`compaction/end` 的 outcome 为 `nothing`）收尾。
- 忘掉的天仍算一天（不调模型、摘要不变）。整理完后回到普通的预算压缩。

## 插件 MCP

设置 `ALCOVE_MCP_CONFIG=/absolute/path/mcp.json` 接入插件 MCP stdio 服务器（ADR 0009 第 3 期）。文件格式为 `{"mcpServers":{"<key>":{"command":"/absolute/path/node","args":["/plugin/server.mjs"],"cwd":"/workspace","env":{...}}}}`。启动时读取一次并从 `process.env` 删除该变量，配置变更需要重启 Index。服务器在首个主会话使用时启动，在 Index 进程内共享；单个服务器启动或初始化失败只记录 stderr，其它工具照常使用。服务器继承 Index 环境中除 `*_API_KEY`、`ALCOVE_CUSTOM_*` 外的变量，再合并配置中的 `env`，包括宿主通道和工作区信息。

每次 `tools/call` 的 `params._meta["alcove/sessionId"]` 携带发起调用的会话 ID，插件可用它关联自己的会话。服务器在初始化响应中声明 `capabilities.experimental["alcove/turnEnded"] = {}` 后，Index 会在每个实际调用该服务的回合结束时发送 `notifications/alcove/turnEnded`，参数为 `sessionId` 和 `reason`（`completed`、`aborted` 或 `error`），便于释放该会话的临时授权。

MCP 使用换行分隔 JSON-RPC 2.0，协议版本 `2025-06-18`。工具默认使用原名，冲突时使用 `<key>__<tool>`（最多 64 字符；截断后仍冲突则加数字后缀）。支持分页和 `notifications/tools/list_changed`，下一次模型调用前刷新。`ALCOVE_READ_ONLY=1` 时只暴露 `annotations.readOnlyHint === true` 的工具；子代理不暴露插件工具。文本、图片和 `isError` 会进入模型工具结果及持久日志。会话取消会通知服务器并中止 sampling；shutdown、stdin EOF、SIGTERM/SIGINT 会清理服务器进程树。

服务器只能在自己的 `tools/call` 期间请求 `sampling/createMessage`。sampling 沿用调用会话的模型和路由，关闭思考，不带工具，转发 `systemPrompt`、用户/助手文本消息及 `maxTokens`，忽略 `modelPreferences`；未关联调用时返回 `-32600`。同一服务器的工具调用串行执行，确保并发会话的 sampling 归属明确。Index 不读取 MCP prompts。

协议细节见 [SPEC.md](SPEC.md)。验收使用随包的 pi-ai（必要时设置 `ALCOVE_RUNTIME_MODULES` 指向其 `node_modules`），无需真实凭据：

```sh
ALCOVE_RUNTIME_MODULES=/private/tmp/alcove-proxy-deps/node_modules node e2e/mcp.test.mjs
# 运行全部本地 E2E：
ALCOVE_RUNTIME_MODULES=/private/tmp/alcove-proxy-deps/node_modules npm test
```

若当前沙箱不允许默认临时目录，可在命令前加 `TMPDIR=/private/tmp`。

新增 e2e 使用临时工作区和本地假服务，打印 `PASS`/`FAIL`，退出前清理临时目录；通知及断言保存在 `e2e/report/subagents.json`、`e2e/report/web.json` 和 `e2e/report/mcp.json`。
