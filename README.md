# Index · Alcove 内置自研运行时

Precinct 系列组件之一，总览与跨项目协议见 [precinct-charter](https://github.com/yiyiSmallti/precinct-charter)（[ADR 0005](https://github.com/yiyiSmallti/precinct-charter/blob/main/docs/adr/0005-a-second-runtime-beside-dsh.md)、[ADR 0006](https://github.com/yiyiSmallti/precinct-charter/blob/main/docs/adr/0006-the-agent-is-index.md)、[ADR 0007](https://github.com/yiyiSmallti/precinct-charter/blob/main/docs/adr/0007-plugin-runtimes-pi-and-codex.md)）。

`Index` 跑在 Alcove 随包的 Node 与 `@earendil-works/pi-ai` 上，对外实现 Alcove 运行时 JSON-RPC 子集（stdio）与宿主回连协议 `alcove-bridge/1`，将持久事件日志与发往模型的消息上下文解耦，原生支持 `SOUL.md` 身份、个人上下文、`workspace-write + ask` 审批语义，以及第一方 `Oriel` 浏览器（`oriel/2`）和 `precinct-cli` 托管命令。

许可：MIT。

Index 提供同步 `subagent({prompt})`：独立上下文，共用内置工具与审批路径（不暴露插件 MCP 工具），完成后才把答案交回父模型。子代理使用 `ALCOVE_DEFAULT_MODEL` 的 `{provider, model, reasoningEffort?}`；未设置时继承会话路由。`session/wait` 等待整棵代理树，宿主 `session.cancel` 会取消子孙代理及待决审批。

设置 `ALCOVE_WEB_SEARCH={"provider":"alcove-exa"|"alcove-tavily","baseURL":"…"}` 和 `ALCOVE_WEB_SEARCH_KEY` 后提供 `web_search({queries:[…]})`、`web_fetch({url})`。key 在启动时从环境删除，不传给 shell 子进程；`baseURL` 可指向本地假 provider。未配置或缺 key 时不注册这两个工具。`ALCOVE_TOOL_MODEL` 留待后续。

设置 `ALCOVE_MCP_CONFIG=/absolute/path/mcp.json` 接入插件 MCP stdio 服务器（ADR 0009 第 3 期）。文件格式为 `{"mcpServers":{"<key>":{"command":"/absolute/path/node","args":["/plugin/server.mjs"],"cwd":"/workspace","env":{...}}}}`。启动时读取一次并从 `process.env` 删除该变量，配置变更需要重启 Index。服务器在首个主会话使用时启动，在 Index 进程内共享；单个服务器启动或初始化失败只记录 stderr，其它工具照常使用。服务器继承 Index 环境中除 `*_API_KEY`、`ALCOVE_CUSTOM_*` 外的变量，再合并配置中的 `env`，包括宿主通道和工作区信息。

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
