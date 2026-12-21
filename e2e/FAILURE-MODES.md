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
10. **`SOUL.md`、`AGENTS.md` 与第一方插件上下文缺失**。[受管理 CLI 回归](./managed-cli.test.mjs) 按 precinct-cli `providers.json` 的变量名配好六个 CLI，要求系统提示里六个技能都在。其余仍需核对：未读取 `ALCOVE_SOUL_FILE`、未拼装 `alcove:baseline`、未按需读取 `ALCOVE_PERSONAL_HOME/AGENTS.md` 及 `skills/`，或存在 `ORIEL_HOST(_TOKEN)` / `PRECINCT_*_CLI` 时漏挂工具与技能或泄露 `ORIEL_HOST_TOKEN`。
11. **插件技能目录漏读或越权**：未读取 `ALCOVE_PLUGIN_SKILL_DIRS`（按系统路径分隔符拆分）里的技能；把 `disable-model-invocation: true` 的技能列进系统提示；同名时插件技能盖过项目或个人技能；用户输入 `/name` 时没把该技能正文和所在目录放进本轮消息，或会话恢复后丢了这段展开。跨运行时验收在 Alcove 的 `e2e/multiruntime_test.go`。
12. **子代理上下文、路由或权限串线**：子代理误带父会话历史，忽略 `ALCOVE_DEFAULT_MODEL` 的 `{provider, model, reasoningEffort?}`，未设置时未继承当前会话路由，或绕过现有工具、只读守卫和宿主审批。无效路由须明确报错，不能偷偷回退。`ALCOVE_TOOL_MODEL` 本期尚不使用。
13. **同步子代理的生命周期错序**：父模型提前续跑、`session/wait` 在子代理结束前返回、取消父会话后子代理继续调用模型/工具，子代理缺工具时无限转派下一层，或悬挂审批使取消无法收尾。子代理失败必须回传，不能伪装成成功。
14. **Alcove 无法关联子代理**：`subagent.started/finished` 的 parent/child session id 不一致、finished 缺最终答案或状态、通知重复/错序，或工具结果在 `started subagent <id>` 后追加答案令 `startedAgent` 解析失败。UI 标记与模型答案需分开保存，恢复会话后仍能取回答案。
15. **搜索工具注册或请求错误**：未配置搜索仍暴露工具；Exa/Tavily 的路径、认证头、参数、结果映射与 bridge 不一致；`web_fetch` 遗漏；请求失败/非 JSON 响应被吞掉；取消不能中断网络请求。
16. **搜索凭据泄漏**：读取后未删除 `ALCOVE_WEB_SEARCH_KEY`，导致 shell 子进程继承；HTTP 错误回显 key 到模型、事件或 stderr；抓取网页时误发搜索 key。使用本地假 provider 与假 key 验证，沿用 `ALCOVE_WEB_SEARCH.baseURL`，不调用真实服务。
17. **`web_fetch` 越出公网或转换失真**：主机名解析到回环、私网、链路本地（云元数据）或映射 IPv6 仍被请求；校验后连接时二次解析换成私网地址；重定向跳进私网或无限跳转；HTML 未转 Markdown，或把 script、hidden、`display:none` 的文字带给模型；深层嵌套 HTML 卡住事件循环。e2e 只为假页面放行回环（`INDEX_E2E_FETCH_LOOPBACK=1`，启动即从环境删除，Alcove 不设）。
18. **代理路径错位**：设了 `HTTP(S)_PROXY` 仍在本机解析主机名（fake-IP 下全部被拒），或绕过代理直连；私网 IP 字面量经代理放行；`NO_PROXY` 不生效；隧道 TLS 握手失败变成未捕获的 socket 错误；`createConnection` 被 `agent: false` 忽略而直接拨号源站。
19. **压缩活不过重启或拆坏上下文**（ADR 0010 I2，[`compaction.test.mjs`](./compaction.test.mjs)，报告 [`report/compaction.md`](./report/compaction.md)）：恢复不认检查点、把被压掉的原文带回来；回合中途压缩把工具调用和结果拆开、丢掉这一回合主人的原话；写摘要失败时卡死对话或悄悄丢内容；写检查点前被杀留下压了一半的上下文，或半行检查点吞掉下一条事件；模型回超窗错误时直接结束回合；`/compact` 被当成普通消息发给模型；给模型设了远小于窗口的上下文上限（Alcove 按「上限 / 窗口」折算 `ALCOVE_COMPACTION`）时，保留量仍按窗口算、几乎占满预算，于是每回合都压、压完仍贴着预算，`/compact` 也压不下去；真实用量远高于字节 ÷ 3 的估算（截图、回传的推理）时，长回合按估算「还放得下」、压缩悄悄什么也不做，真实用量涨到窗口后模型只出推理被截断，回合却以空回答 `completed` 结束。一个回合只读不说、每读一点就压缩一次，压掉刚读的内容又从头翻找，几十次压缩也不停（12-17 Loom 一回合压 21 次、35 分钟没回话）；反过来，一直在说话或做事的长回合被误停；回合中途写摘要时写摘要的模型看不到钉住的本回合原话，摘要写成「找不到主人的原话」，把模型支去翻记录。主会话不管模型窗口多大都在固定的 128K 处压缩（模型有 1M 窗口也只用到十分之一）；反过来，去掉这道上限后又不认主人在 Alcove 给模型设的上下文上限。

20. **权限模式失守、错切或卡住**（Index 对话里像 Claude Code 的五种模式，[`permission-modes.test.mjs`](./permission-modes.test.mjs)）：
    - 模式不生效：「确认每一步」下工作区内的写入、命令不弹确认；「自动接受编辑」下编辑仍弹或命令不弹；「完全放行」下仍弹，或命令仍在沙盒里；不带模式时行为和以前不一样。
    - 计划模式漏写：`write`／`edit` 改得了文件；macOS 上 `bash` 写得进工作区；非只读的插件 MCP 工具仍出现在工具表里；`exit_plan_mode` 在别的模式或子代理里也出现；插件 MCP 工具也叫 `exit_plan_mode` 时占了这个名字，调用跑的是插件、计划没交给人。
    - 计划审批错位：批准后模式没切，同一回合里的写入仍被拒；用户在「其他」里写了意见却被当成批准；没批准却改了模式；切换不发持久事件，Alcove 下一条消息又把模式改回计划。
    - 模式没记下：人在宿主里选的模式（`session/prompt` 带的、`session/permission-mode/set` 切的）只在内存里，进程重启后会话回到进程默认，下一条不带模式的 prompt 就按更宽的跑；或者每条 prompt 都记一条、没变也记。
    - 上限失守：`ALCOVE_PERMISSION_MAX` 比所选模式严时仍按所选的放行（包括计划批准后切去的模式）；`ALCOVE_READ_ONLY=1` 被任何模式放宽。
    - 和 ADR 0018 的进程档位打架：按 `ALCOVE_PERMISSION` 启动的进程里，没给模式的会话不按这一档；或者这一档盖过了会话自己的模式。
    - 子代理越权：子代理不跟父会话的模式，或父会话中途切了模式，子代理还按旧的。
    - 中途切换：回合进行中 `session/permission-mode/set` 没在下一次工具调用时生效；非法模式被接受；给本进程没加载的会话切模式时凭空造出一个会话。
    - 双重确认：「确认每一步」下越出工作区的写入、要提权的命令弹两次卡。
    - 浏览器越权：计划、只读模式下仍提供 `browser_click`／`browser_type`／`browser_press`，或回合中切进计划模式后它们照样执行；只读的 `browser_open` 等反倒被拿掉。
    - 没有沙盒的平台（Linux、Windows）上只读命令判错（[`readonly-commands.test.mjs`](./readonly-commands.test.mjs) 单独核对这一判断）。放行的命令必须一个字节都写不了，下面任何一种都要照问：
      - 重定向写文件：`>`、`>>`、`2>`、`&>`、`>|`；PowerShell 的 `>`、`*>`。
      - 藏在别处的命令：`$(…)`、反引号、`<(…)`／`>(…)`；PowerShell 的 `$(…)`、`{ … }` 脚本块、`&` 调用符。
      - 读命令后面接写命令：`;`、`&&`、`||`、`|`、后台 `&`、换行；任何一段不在白名单就整条照问。
      - 白名单命令带写参数或会跑别的程序：`find -exec/-execdir/-ok/-okdir/-delete/-fprint/-fprint0/-fprintf/-fls`、`sort -o/--output/--compress-program`、`rg --pre`/`--hostname-bin`、`tree -o`；`RIPGREP_CONFIG_PATH` 指向的配置文件里也可能有 `--pre`，设了它而命令没带 `--no-config` 的 rg 照问。
      - 绕开白名单的写法：带路径的程序（`./ls`、`/bin/rm`）、前置变量赋值（`X=1 cmd`）、大小写变体（只有 PowerShell 不分大小写）。
      - 换了写法的写参数：引号、反斜杠拼出来的（`-del''ete`、`-de\lete`、`"-delete"`、`$'-delete'`），展开出来的（`$VAR`、`-{delete,}`、`-[d]elete` 通配到同名文件），长选项缩写（`sort --outp`、`--compress-prog`），读写方式打开（`<>`）；PowerShell 里引起来的 `'--pre'`、`"--pre=x"`，变量 `$x`。拿不准的写法一律照问。
      - 会按仓库配置跑外部程序的命令（`git` 的 fsmonitor、textconv、外部 diff）不算只读。
      - 反过来，`ls`、`cat`、`grep -r`、`rg`、`find -name`、`wc`、`head` 及只由它们组成的管道不该再问，引号里的 `|`、`;`（`rg "a|b"`、`grep 'x;y'`）、引起来的通配（`find . -name '*.js'`）也不算写法可疑；PowerShell 的 `Get-ChildItem`、`Get-Content`、`Select-String` 同理。

21. **命令收不了尾，整个回合跟着卡死**（[`stuck-command.test.mjs`](./stuck-command.test.mjs)，报告 `e2e/report/stuck-command.json`）：命令启动的进程自立会话（测试里开的终端、守护进程），杀进程组杀不到它，它又占着输出管道。
    - 到了 `timeout_ms` 命令已被杀掉，`bash` 仍等管道关闭，回合停在这一步（12-21 一条 10 分钟封顶的命令显示跑了 27 分钟），中途插入的消息一直送不进去。
    - 用户点停止，回合也不结束。
    - 命令自己早已跑完，只因留了个后台进程就一直等到超时，还把成功报成超时。
    - 反过来，改成进程一退出就收尾，会丢掉还在管道里的最后一段输出；或者关掉管道，让留下的后台进程一写日志就死。

搜索工具（`glob`、`grep`）的失败方式列在 `e2e/search-tools.test.mjs` 开头：漏掉符号链接、列不出目录、把提前停下或目录不存在说成没有匹配、不能取消；报告为 `e2e/report/search-tools.json`。

12–18 的端到端验证：`node e2e/subagents.test.mjs`、`node e2e/web.test.mjs`；假模型、假搜索及宿主回连服务驱动真实 Index 子进程，保留可复查的 JSON 通知和断言报告。
