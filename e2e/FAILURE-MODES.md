# precinct-index 可能失败的方式清单（编码前列出）

1. **组织工作区启动控制错位**：自 ADR 0008 决定 8 起组织工作区是合法场景——只有 `PRECINCT_ORG_BLOCKED` 非空时才必须在 `initialize` 拒绝（并带上原因）；反过来，只读期间（`ALCOVE_READ_ONLY=1`）`write`/`edit`/`bash` 必须拒绝而不是放行。其余组织变量（网关、凭据文件、owner）不再构成拒绝理由，组织路由经 `ALCOVE_CUSTOM_*`（含 `ALCOVE_CUSTOM_API_KEY_FILE` 按请求重读、`ALCOVE_CUSTOM_HEADERS`）到达。e2e：`node e2e/org.test.mjs`。
2. **宿主回连令牌泄露或失联放行**：连接 `ALCOVE_BRIDGE_HOST` 后未从 `process.env` 删除 `ALCOVE_BRIDGE_HOST_TOKEN`，让工具子进程读到令牌；或桥接未连上、握手失败时对越界写入/提权命令静默放行而非拒绝。
3. **软链接逃逸工作区写检查**：`write`/`edit` 目标路径或其父目录指向工作区外的软链接，仅做字符串前缀检查未做 `realpath` 解析，绕过 `approval.ask`。
4. **shell 命令在默认 `workspace-write` 下改写工作区外文件**：macOS 未启用 `sandbox-exec` 限制写入范围，或 Windows/其他平台对引用工作区外路径/提权参数的命令未拦截审批。
5. **空写入破坏已有文件**：模型发出 `content: ""` 的 `write` 调用覆盖文件，未返回明确错误提示模型补全内容。
6. **事件序号与流式块定稿错位**：`assistant/live-chunk` 使用整数 `seq` 污染宿主去重进度，或 `assistant/message` 未带对应的 `turn`/`step` 导致流式气泡残留重复。
7. **新会话调用 `session/resume` 崩溃退出**：Alcove 每次首次发消息前都会先调 `session/resume` 并忽略错误；若会话不存在时抛未捕获异常退出进程而非返回 JSON-RPC 错误，会导致整个运行时断连。
8. **会话恢复丢失上下文或重复重放**：进程重启后 `session/resume` 未从 `events.jsonl` 恢复历史消息与最大整数 `seq`，导致续跑失去上文或 `seq` 从 1 重新开始被宿主当作旧事件丢弃。
9. **取消回合时未撤回悬挂的审批/提问**：宿主通过 `alcove-bridge/1` 调 `session.cancel` 中止正在等待用户点击的审批或提问时，未向宿主发 `request.cancel` 通知关闭卡片。
10. **`SOUL.md`、`AGENTS.md` 与第一方插件上下文缺失**：未读取 `ALCOVE_SOUL_FILE`、未拼装 `alcove:baseline`、未按需读取 `ALCOVE_PERSONAL_HOME/AGENTS.md` 及 `skills/`，或存在 `ORIEL_HOST(_TOKEN)` / `PRECINCT_*_CLI` 时漏挂工具与技能或泄露 `ORIEL_HOST_TOKEN`。
11. **插件技能目录漏读或越权**：未读取 `ALCOVE_PLUGIN_SKILL_DIRS`（按系统路径分隔符拆分）里的技能；把 `disable-model-invocation: true` 的技能列进系统提示；同名时插件技能盖过项目或个人技能；用户输入 `/name` 时没把该技能正文和所在目录放进本轮消息，或会话恢复后丢了这段展开。跨运行时验收在 Alcove 的 `e2e/multiruntime_test.go`。
