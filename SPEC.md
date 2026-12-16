# Index phase 1：子代理与网页工具

以 Alcove 运行时协议（ADR 0005 §1–3）为准；本期不引入 dsh/cordis 依赖。

## 提示确认

`session/prompt` 返回 `messageId` 和布尔值 `running`。重复 ID 另带 `duplicate: true`，沿用原输入。两种应答中的 `running` 都是当前会话是否有执行中或排队回合的快照。为 true 时可调用 `session/wait` 等待空闲。

## 同步子代理

`subagent({prompt})` 创建独立会话，继承调用者的工作目录、内置工具（不含插件 MCP 工具和 `subagent` 本身）、组织只读策略和宿主审批路径。子代理不能再派子代理：缺工具的子代理会把任务原样转派给同样缺工具的下一层，没有尽头。`subagent` 的工具说明列出子代理实际拥有的工具；白名单会话的默认系统提示不提它没有的工具。子代理只获得自己的 prompt 与正常运行时上下文，不复制父会话历史。路由为启动环境 `ALCOVE_DEFAULT_MODEL` 的 `{provider, model, reasoningEffort?}`，缺省继承调用者路由；无效 JSON/字段在 initialize 报错，未知 provider 在实际调用时报错。压缩也使用该会话路由。插件角色的工具模型路由见 [README.md](README.md)。

通知与 dsh `0.2.1-rc.5` / Alcove 消费方一致：

- `subagent.started {parentSessionId, childSessionId}` 先于子会话事件。
- 子会话正常发送 `session.event` 与 `session.status`，使用自己的 session id 和 seq。
- `subagent.finished {parentSessionId, childSessionId, agentId, status, stopReason, lastAssistantMessage}` 在子会话完成后发送。成功为 `status:"ok", stopReason:"completed"`；模型失败为 `status:"error", stopReason:"error"`，取消为 `status:"error", stopReason:"aborted"`。`lastAssistantMessage` 为文本块数组，失败时另有 `error` 字段。
- 然后才发送父会话的 `tool/result`，并继续父模型。`message.content` 必须恰为 `[{type:"text",text:"started subagent <id>"}]`，`isError:false` 表示创建成功，使 Alcove `startedAgent` 能关联已完成的占位条目。运行结果的错误状态由 finished 通知承载。实际答案和错误位保存在同一 message 的 Index 扩展字段 `modelContent` / `modelIsError` 中，用于父模型的工具结果和磁盘恢复；Alcove 展示 finished 中的最终答案。

对应消费方：`internal/runtime/events/events.go` 的 tool/result 分支（373–393）、`startedAgent`（764–772）、`link`（774–790）和 `applySubagent`（793–824）。先 finished 再工具结果时，`link` 会接管占位条目保存的状态与答案。

父回合始终等待子代理运行完成，因此 `session/wait` 只能在它及子孙代理全部空闲后返回。`alcove-bridge/1` 的 `session.cancel` 递归取消回合及子孙代理，清空排队输入，中止模型/搜索请求并撤回审批；撤回后的本地等待不依赖宿主回复。

## 网页工具

`ALCOVE_WEB_SEARCH` 与 `ALCOVE_WEB_SEARCH_KEY` 同时非空时注册工具。provider 为搜索 API `alcove-exa` / `alcove-tavily`（`baseURL` 缺省分别是 `https://api.exa.ai` / `https://api.tavily.com`），或会联网搜索的模型 `deepseek-official`（Anthropic Messages）/ `alcove-model-responses`（OpenAI Responses），后两者必须给 `baseURL`（到 `/v1` 为止）和 `model`，缺了在 `initialize` 报错。key 读取后立即从 `process.env` 删除，即使未配置 provider 也会删除遗留 key。

`web_search({queries:string[]})` 接受 1–4 个非空查询，每次 POST `<baseURL>/search`，沿用 bridge 请求：

- Exa：`x-api-key`；`{query,numResults:8,contents:{highlights:{numSentences:3}}}`。
- Tavily：`Authorization: Bearer …`；`{query,max_results:8}`。

用模型搜索时，每个查询一次模型调用，几个查询同时发，请求与 Alcove 设置页「试一下」相同：

- `deepseek-official`：POST `<baseURL>/messages`，`x-api-key` 与 `Authorization: Bearer` 都带 key；`{model,max_tokens:4096,messages:[{role:"user",content:"Perform a web search for the query: …"}],tools:[{type:"web_search_20250305",name:"web_search",max_uses:3}],thinking:{type:"disabled"}}`。取 `web_search_tool_result` 里的结果、`text` 块及其 `web_search_result_location` 引用。
- `alcove-model-responses`：POST `<baseURL>/responses`，`Authorization: Bearer`；`{model,input:"Search the web for: …",tools:[{type:"web_search"}]}`。取 `web_search_call.action.sources`、`message` 的 `output_text` 及其 `url_citation`。

模型写的话作为 `content`（多个查询时每段以 `## <查询>` 开头），引用的网页排在前，再接搜索到的网页。回答里没有搜索（没有 `web_search_tool_result` / `web_search_call`）算工具错误，不把模型凭记忆的回答当成搜索结果。整次调用期限 120 秒，响应限制 4 MiB（搜索结果带加密的网页内容）。

结果映射成 `{sources:[{url,title?,snippet?,publishedAt?}],truncated,content?}`，按 URL 去重，总计最多 8 个来源，Tavily answer 作为 content。上限与 dsh tool-web 默认值一致。响应限制 1 MiB，HTTP/JSON 错误成为工具错误，不复制可能回显凭据的错误正文。

`web_fetch({url})` 读取 HTTP(S) 文本、HTML、JSON/XML，返回 `{url,statusCode,body:{kind,content},truncated}`，最多 64 KiB，不附搜索凭据，拒绝嵌入 URL 凭据。只连公网地址：先解析主机名，全部答案都是全局单播才放行，连接只用这组地址（不再二次解析）；回环、私网、链路本地（含云元数据 169.254.169.254）、CGNAT、保留段和映射到这些段的 IPv6 都拒绝。重定向最多跟 5 跳，每跳重新检查。HTML 用 turndown（GFM 表格）转成 Markdown（`kind: "markdown"`），去掉 script、style、`hidden`、`display:none` 等不可见内容；嵌套超过 512 层的页面原样返回（`kind: "html"`）。两个工具都把网页内容标为不可信数据，支持取消并设 30 秒请求期限。依赖 `turndown`、`@joplin/turndown-plugin-gfm`、`ipaddr.js`，从 `ALCOVE_RUNTIME_MODULES` 或本包 `node_modules` 加载。读 `HTTPS_PROXY`、`HTTP_PROXY`、`ALL_PROXY`（只支持 HTTP 代理）与 `NO_PROXY`：走代理时主机名交给代理解析（HTTPS 用 CONNECT 隧道，HTTP 用绝对 URI），本机不解析，所以 TUN 代理 fake-IP 模式（`198.18.0.0/15`）下也能用；直接写的 IP 字面量仍在本机按公网规则检查后才交给代理；`NO_PROXY` 命中的主机直连并照常检查。代理解析出的目的地由代理决定，这与 dsh 相同。

未设置搜索环境不启用 dsh 的隐式 DeepSeek 搜索；不认识的 provider 在 `initialize` 明确报错。ADR 0009 第 3 期的插件 MCP 配置、工具与 sampling 行为见 [README.md](README.md)。
