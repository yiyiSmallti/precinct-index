# Index 原地打转：真实模型实测

模型 auto/deepseek-v4.1-flash（本机 Magpie 网关），主会话 style assistant，budgetTokens 12000（故意压小，读 30 份记录必须多次压缩）；2026-12-18T04:20:41.941Z；用时 153s。
复现：`node e2e/live-spin.mjs <输出目录> [budgetTokens]`（要本机 Magpie 网关，或设 LIVE_MODEL_URL、LIVE_MODEL）。

## 逐步经过

**第 1 回合 主人**：notes/ 文件夹里有 30 份周会记录（<临时目录>/notes）。每一份都要用 read 读全文（不要用 grep 搜），读完后给我一张表：文件名、日期、结论。

- 第 1 步：没说话；调用 glob *
- 第 2 步：没说话；调用 read note-01.md、read note-02.md、read note-03.md、read note-04.md、read note-05.md
  - 压缩（budget）
- 第 3 步：没说话；调用 read note-06.md、read note-07.md、read note-08.md、read note-09.md、read note-10.md
  - 压缩（budget）
- 第 4 步：没说话；调用 read note-11.md、read note-12.md、read note-13.md、read note-14.md、read note-15.md
  - 压缩（budget）
- 第 5 步：没说话；调用 read note-16.md、read note-17.md、read note-18.md、read note-19.md、read note-20.md
  - 压缩（budget）
- 第 6 步：没说话；调用 read note-21.md、read note-01.md
  - 压缩（budget）
- 第 7 步：没说话；调用 read note-02.md、read note-03.md、read note-04.md、read note-05.md、read note-06.md
  - 压缩（budget）
- 第 8 步：没说话；调用 read note-07.md、read note-08.md、read note-09.md、read note-10.md、read note-22.md
- 回合结束：`{"kind":"error","message":"这一回合在原地打转：上下文满了 6 次，每次整理完又接着翻找，既没有回话，也没有动手做事。先停在这里，免得一直耗着。再发一条消息（最好说清先做哪一步）会从整理后的上下文接着做。"}`

**第 2 回合 主人**：先只汇总 note-01 到 note-05 这五份，一份一份读，读一份说一句进度。

  - 压缩（budget）
- 第 1 步：没说话；调用 read note-01.md
- 第 2 步：说「note-01 已读完：日期是 2026-11-01，结论是「加两个人（第 1 号决议）」。接下来读 note-02。」；调用 read note-02.md
- 第 3 步：说「note-02 已读完：日期是 2026-11-02，结论是「砍掉报表模块（第 2 号决议）」。接下来读 note-03。」；调用 read note-03.md
- 第 4 步：说「note-03 已读完：日期是 2026-11-03，结论是「先做移动端（第 3 号决议）」。接下来读 note-04。」；调用 read note-04.md
  - 压缩（budget）
- 第 5 步：说「note-04 已读完：日期是 2026-11-04，结论是「换供应商（第 4 号决议）」。现在读 note-05，它是本批最后一份。」；调用 read note-05.md
  - 压缩（budget）
- 第 6 步：没说话；调用 read note-01.md
- 第 7 步：说「note-01 至 note-05 这五份周会记录我已逐份读完（每份都用 `read` 读取了全文），下面汇总：  | 文件名 | 日期 | 结论 | |---|---|---| | note-01.md | 2026-11-01 | 加两个人（第 1 号决议） | | note-02.md | 2026-11-02 」；调用 无
- 回合结束：`{"kind":"completed"}`
