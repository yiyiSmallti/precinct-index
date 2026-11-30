# Index · Alcove 内置自研运行时

Precinct 系列组件之一，总览与跨项目协议见 [precinct-charter](https://github.com/yiyiSmallti/precinct-charter)（[ADR 0005](https://github.com/yiyiSmallti/precinct-charter/blob/main/docs/adr/0005-a-second-runtime-beside-dsh.md)、[ADR 0006](https://github.com/yiyiSmallti/precinct-charter/blob/main/docs/adr/0006-the-agent-is-index.md)、[ADR 0007](https://github.com/yiyiSmallti/precinct-charter/blob/main/docs/adr/0007-plugin-runtimes-pi-and-codex.md)）。

`Index` 跑在 Alcove 随包的 Node 与 `@earendil-works/pi-ai` 上，对外实现 Alcove 运行时 JSON-RPC 子集（stdio）与宿主回连协议 `alcove-bridge/1`，将持久事件日志与发往模型的消息上下文解耦，原生支持 `SOUL.md` 身份、个人上下文、`workspace-write + ask` 审批语义，以及第一方 `Oriel` 浏览器（`oriel/2`）和 `precinct-cli` 托管命令。

许可：MIT。
