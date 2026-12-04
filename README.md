# Index · Alcove 内置自研运行时

Precinct 系列组件之一，总览与跨项目协议见 [precinct-charter](https://github.com/yiyiSmallti/precinct-charter)（[ADR 0005](https://github.com/yiyiSmallti/precinct-charter/blob/main/docs/adr/0005-a-second-runtime-beside-dsh.md)、[ADR 0006](https://github.com/yiyiSmallti/precinct-charter/blob/main/docs/adr/0006-the-agent-is-index.md)、[ADR 0007](https://github.com/yiyiSmallti/precinct-charter/blob/main/docs/adr/0007-plugin-runtimes-pi-and-codex.md)）。

`Index` 跑在 Alcove 随包的 Node 与 `@earendil-works/pi-ai` 上，对外实现 Alcove 运行时 JSON-RPC 子集（stdio）与宿主回连协议 `alcove-bridge/1`，将持久事件日志与发往模型的消息上下文解耦，原生支持 `SOUL.md` 身份、个人上下文、`workspace-write + ask` 审批语义，以及第一方 `Oriel` 浏览器（`oriel/2`）和 `precinct-cli` 托管命令。

许可：MIT。

Index 提供同步 `subagent({prompt})`：独立上下文，共用现有工具与审批路径，完成后才把答案交回父模型。子代理使用 `ALCOVE_DEFAULT_MODEL` 的 `{provider, model, reasoningEffort?}`；未设置时继承会话路由。`session/wait` 等待整棵代理树，宿主 `session.cancel` 会取消子孙代理及待决审批。

设置 `ALCOVE_WEB_SEARCH={"provider":"alcove-exa"|"alcove-tavily","baseURL":"…"}` 和 `ALCOVE_WEB_SEARCH_KEY` 后提供 `web_search({queries:[…]})`、`web_fetch({url})`。key 在启动时从环境删除，不传给 shell 子进程；`baseURL` 可指向本地假 provider。未配置或缺 key 时不注册这两个工具。`ALCOVE_TOOL_MODEL` 留待后续。

协议细节见 [SPEC.md](SPEC.md)。验收使用随包的 pi-ai（必要时设置 `ALCOVE_RUNTIME_MODULES` 指向其 `node_modules`），无需真实凭据：

```sh
node e2e/org.test.mjs
node e2e/subagents.test.mjs
node e2e/web.test.mjs
```

新增 e2e 使用临时工作区和本地假服务，打印 `PASS`/`FAIL`，退出前清理临时目录；通知及断言保存在 `e2e/report/subagents.json` 和 `e2e/report/web.json`。
