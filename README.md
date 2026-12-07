# Index · Alcove 内置自研运行时

Precinct 系列组件之一，总览与跨项目协议见 [precinct-charter](https://github.com/yiyiSmallti/precinct-charter)（[ADR 0005](https://github.com/yiyiSmallti/precinct-charter/blob/main/docs/adr/0005-a-second-runtime-beside-dsh.md)、[ADR 0006](https://github.com/yiyiSmallti/precinct-charter/blob/main/docs/adr/0006-the-agent-is-index.md)、[ADR 0007](https://github.com/yiyiSmallti/precinct-charter/blob/main/docs/adr/0007-plugin-runtimes-pi-and-codex.md)）。

`Index` 跑在 Alcove 随包的 Node 与 `@earendil-works/pi-ai` 上，对外实现 Alcove 运行时 JSON-RPC 子集（stdio）与宿主回连协议 `alcove-bridge/1`，将持久事件日志与发往模型的消息上下文解耦，原生支持 `SOUL.md` 身份、个人上下文、`workspace-write + ask` 审批语义，以及第一方 `Oriel` 浏览器（`oriel/2`）和 `precinct-cli` 托管命令。

许可：MIT。

Index 提供同步 `subagent({prompt})`：独立上下文，共用内置工具与审批路径（不暴露插件 MCP 工具），完成后才把答案交回父模型。子代理使用 `ALCOVE_DEFAULT_MODEL` 的 `{provider, model, reasoningEffort?}`；未设置时继承会话路由。`session/wait` 等待整棵代理树，宿主 `session.cancel` 会取消子孙代理及待决审批。

设置 `ALCOVE_WEB_SEARCH={"provider":"alcove-exa"|"alcove-tavily","baseURL":"…"}`（搜索 API）或 `{"provider":"deepseek-official"|"alcove-model-responses","baseURL":"…/v1","model":"…"}`（用会联网搜索的模型：Anthropic Messages 的 web_search 工具或 OpenAI Responses 的 web_search 工具）和 `ALCOVE_WEB_SEARCH_KEY` 后提供 `web_search({queries:[…]})`、`web_fetch({url})`。key 在启动时从环境删除，不传给 shell 子进程；`baseURL` 可指向本地假 provider。未配置或缺 key 时不注册这两个工具。

## 插件会话

Index 的 stdio 方法 `session/prompt` 使用 `sessionId`、`contentBlocks`，支持以下可选字段。Alcove 通过 `runtimeId` 寻址插件会话时由宿主选择 Index。

| 字段 | 行为 |
| --- | --- |
| `messageId` | 客户端指定的非空字符串，缺省由 Index 生成。首次接受返回 `{messageId, running}`。同一会话已排队、待并入回合或已写入历史的 ID 再次提交时返回 `{messageId, duplicate:true, running}`，跳过整条请求。running 表示应答时该会话仍在执行或有待执行输入，与 session/wait 的等待条件相同。 |
| `mode` | 默认 `queue`，依次开新回合。`steer` 在运行中并入同一回合的下一模型步，空闲时开新回合。`inject` 在空闲时只追加历史和日志，下一回合可见，运行中与 `steer` 相同。 |
| `source` | 原样写入 `user/message.data.source`，默认 `{"kind":"user"}`。插件使用 `{"kind":"plugin","plugin":"<插件名>"}`。 |
| `agent` | 本条消息并入历史时，先将角色配置整对象写入 `session/agent.data`。后续省略 `agent` 会沿用最近配置，包括重启后。 |

`agent.systemPrompt` 整段替换默认系统提示。每一步模型可见和可执行的工具都受 `agent.tools` 限制，数组中的名字是内置工具和 MCP 工具对模型公开的最终名称。省略时使用该会话原有工具集，空数组禁用全部工具。`agent.model` 可选 `"default"`（默认）或 `"tool"`。后者使用环境变量 `ALCOVE_TOOL_MODEL` 指定的 JSON 路由，例如 `{"provider":"custom","model":"small","reasoningEffort":"low"}`。`reasoningEffort` 可省略；未配置工具模型时沿用会话默认路由。

## daily 引擎的会话日志文件契约

路径为 `<home>/sessions/<encoded id>/events.jsonl`，其中 `home` 是 Index 的 `--home`。目录名保留 ASCII 字母、数字及 `._-`，其余每个 UTF-16 码元转为 `%` 加至少两位大写十六进制数，最后截取编码结果的前 140 个字符。例如 `daily:main` 对应 `daily%3Amain`。

日志为只追加的 UTF-8 JSON Lines。每个持久事件单独一行，以换行符结束。字段为 `type`、递增整数 `seq`、ISO 8601 字符串 `time` 和事件数据 `data`。实时输出块只通过通知发送。daily 引擎可以在首次 prompt 前预写该会话的日志。Index 在处理该 ID 的首次 prompt 时读回文件，此后从已读的最大序号继续追加。以下两行可作为初始历史：

```jsonl
{"type":"session/agent","seq":1,"time":"2026-12-01T00:00:00Z","data":{"systemPrompt":"整理工作区记录。","tools":[],"model":"tool"}}
{"type":"user/message","seq":2,"time":"2026-12-01T00:00:01Z","data":{"id":"notice-1","role":"user","source":{"kind":"plugin","plugin":"@precinct/daily"},"content":[{"type":"text","text":"本轮需要整理昨日记录。"}]}}
```

恢复时，`user/message.data.id` 用于去重，用户与插件消息、助手消息及工具结果重建模型历史，最后一条 `session/agent` 决定角色配置。

## 插件 MCP

设置 `ALCOVE_MCP_CONFIG=/absolute/path/mcp.json` 接入插件 MCP stdio 服务器（ADR 0009 第 3 期）。文件格式为 `{"mcpServers":{"<key>":{"command":"/absolute/path/node","args":["/plugin/server.mjs"],"cwd":"/workspace","env":{...}}}}`。启动时读取一次并从 `process.env` 删除该变量，配置变更需要重启 Index。服务器在首个主会话使用时启动，在 Index 进程内共享；单个服务器启动或初始化失败只记录 stderr，其它工具照常使用。服务器继承 Index 环境中除 `*_API_KEY`、`ALCOVE_CUSTOM_*` 外的变量，再合并配置中的 `env`，包括宿主通道和工作区信息。

每次 `tools/call` 的 `params._meta["alcove/sessionId"]` 携带发起调用的会话 ID，插件可用它关联自己的会话。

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
