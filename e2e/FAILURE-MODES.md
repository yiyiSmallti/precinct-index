# precinct-index 可能失败的方式清单（编码前列出）

1. **组织工作区启动控制错位**。[`org.test.mjs`](./org.test.mjs) 验证组织变量允许启动、显式 `PRECINCT_ORG_BLOCKED` 拒绝并返回原因，以及 `ALCOVE_READ_ONLY=1` 时三个变更工具均拒绝。路由仍需核对 `ALCOVE_CUSTOM_*`，尤其是 `ALCOVE_CUSTOM_API_KEY_FILE` 按请求重读和 `ALCOVE_CUSTOM_HEADERS` 到达网关。
2. **宿主回连令牌泄露或失联放行**：连接 `ALCOVE_BRIDGE_HOST` 后未从 `process.env` 删除 `ALCOVE_BRIDGE_HOST_TOKEN`，让工具子进程读到令牌；或桥接未连上、握手失败时对越界写入/提权命令静默放行而非拒绝。
3. **软链接逃逸工作区写检查**：`write`/`edit` 目标路径或其父目录指向工作区外的软链接，仅做字符串前缀检查未做 `realpath` 解析，绕过 `approval.ask`。
4. **shell 命令在默认 `workspace-write` 下改写工作区外文件**：macOS 未启用 `sandbox-exec` 限制写入范围，或 Windows/其他平台对引用工作区外路径/提权参数的命令未拦截审批。
5. **空写入破坏已有文件**。[空写入回归](./org.test.mjs) 要求 `write` 明确报错且保留已有内容。
6. **事件序号与流式块定稿错位**。[事件回归](./session.test.mjs) 检查实时块的小数 `seq`、定稿的整数 `seq` 和对应的 `turn`／`step`。
7. **新会话调用 `session/resume` 崩溃退出**。[首轮回归](./session.test.mjs) 模拟 Alcove 首发前调用 `session/resume`，要求返回 JSON-RPC `-32004` 后同一进程仍能完成首轮。
8. **会话恢复丢失上下文或重复重放**。[重启回归](./session.test.mjs) 检查文本历史、最大整数 `seq` 及标题去重。诊断工具续跑时还需检查 `events.jsonl` 的 `tool-call` 和 `tool/result` 是否配对，并确认下一轮请求携带它们。
9. **取消回合时未撤回悬挂的审批/提问**：宿主通过 `alcove-bridge/1` 调 `session.cancel` 中止正在等待用户点击的审批或提问时，未向宿主发 `request.cancel` 通知关闭卡片。
10. **`SOUL.md`、`AGENTS.md` 与第一方插件上下文缺失**：未读取 `ALCOVE_SOUL_FILE`、未拼装 `alcove:baseline`、未按需读取 `ALCOVE_PERSONAL_HOME/AGENTS.md` 及 `skills/`，或存在 `ORIEL_HOST(_TOKEN)` / `PRECINCT_*_CLI` 时漏挂工具与技能或泄露 `ORIEL_HOST_TOKEN`。
11. **插件技能目录漏读或越权**：未读取 `ALCOVE_PLUGIN_SKILL_DIRS`（按系统路径分隔符拆分）里的技能；把 `disable-model-invocation: true` 的技能列进系统提示；同名时插件技能盖过项目或个人技能；用户输入 `/name` 时没把该技能正文和所在目录放进本轮消息，或会话恢复后丢了这段展开。跨运行时验收在 Alcove 的 `e2e/multiruntime_test.go`。
