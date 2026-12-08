# ADR 0010 I4 · 运行时上下文与「忘掉这一天」端到端验收（Index 运行时）

`node --test e2e/memory.test.mjs` · darwin/arm64 · node v24.22.1 · 2026-12-08

假模型（`e2e/model-fixture.mjs`）；运行时、RPC、工具和会话日志都是真的。「昨天」的对话由测试在首次 prompt 前写进日志（引擎接手历史的同一条路），「今天」的对话真实发生。

## agent.context：每步注入常记与「今天」

- PASS 一个回合两步，两次请求
- PASS 每一步的最后一条是运行时上下文（system-reminder），里面有常记和「今天」
- PASS 运行时上下文在历史之后，不进历史本身
- PASS session/agent 事件不记 context（日志里没有这段文字）
- PASS 不是字符串的 context 被拒

## 忘掉保留区里的一天

- PASS 忘掉之前：请求里有昨天和今天的原文
- PASS /forget 不发模型请求
- PASS 日志追加 context/forget {day, fromSeq, toSeq}，覆盖今天全部消息事件（5–10）
- PASS 原始日志不删（审计记录还在）
- PASS 下一次请求：没有今天的任何原文，换成一行占位，昨天的还在（user:OLD-DAY 昨天说的事 | assistant:好的 OLD-DAY | user:（这段已按主人要求忘掉） | user:AFTER-FORGET）
- PASS 工具调用与结果没有被拆开
- PASS 重启恢复的上下文同样没有那一天，昨天和忘掉之后的话还在（user:OLD-DAY 昨天说的事 | assistant:好的 OLD-DAY | user:（这段已按主人要求忘掉） | user:AFTER-FORGET | assistant:done | user:AFTER-RESTART）

## 忘掉已压进摘要的一天

- PASS 预算压缩写出了检查点，摘要有今天一节
- PASS 写摘要的模型被要求去掉那一天
- PASS 写出 reason forget 的新检查点，摘要里没有那一天
- PASS 下一次请求：以摘要开头，摘要和原文里都没有那一天（user:[之前对话的摘要：更早的原文已压缩，需要时用 history_search / history_read 找]

## 在办
- 无
## 已定
- 周报格式 OLD-DAY
## 经过
### 12-07
- 昨天聊了 OLD-DAY
## 去哪找原文
- history_search | user:（这段已按主人要求忘掉） | user:AFTER-FORGET）
- PASS 重启后同样没有

## 忘掉时中途强杀

- PASS 日志里有遗忘标记，最后一个检查点仍带那一天
- PASS 恢复出的上下文：摘要里那一天的整节和提到那天的条目都去掉了，原文也没有（user:[之前对话的摘要：更早的原文已压缩，需要时用 history_search / history_read 找]

## 在办
- 无
## 已定
- 周报格式 OLD-DAY
## 经过
### 12-07
- 昨天聊了 OLD-DAY
## 去哪找原文
- history_search）

## 忘掉时重写摘要失败

- PASS 重写只试 2 次，新检查点的摘要机械去掉了那一天，compaction/end 记 stripped 和原因
- PASS 之后的请求里没有那一天
