# ADR 0010 I2 · 主会话压缩端到端验收

`node --test e2e/compaction.test.mjs` · darwin/arm64 · node v24.22.1 · 2026-12-18

假模型（`e2e/model-fixture.mjs`，写摘要的请求单独排队）、小预算（`agent.compaction`，⑥ 用 Alcove 按上限折算的 `ALCOVE_COMPACTION`）；运行时、RPC、工具和会话日志都是真的。

## ① 压缩后杀掉运行时再恢复

- PASS 预算内放不下时写出 context/checkpoint（throughSeq 20，keepFromSeq 23）
- PASS 检查点带 version 1、摘要三节、reason budget
- PASS 恢复后发给模型的请求以摘要开头（user:[之前对话的摘要：更早的原文已压缩，需要时用 history_sear）
- PASS 请求里不含被压掉的原文（压掉 TURN-1/2/3/4）
- PASS 恢复出的上下文与杀掉前最后一次请求一致（加上它的回答和新的一句）
- PASS 恢复后这一回合不再重复压缩

## ② 回合中途压缩

- PASS 一个回合里发生了压缩（3 次写摘要）
- PASS 回合中途的摘要要求写「本回合进展」
- PASS 回合照常结束，最后回答送达
- PASS 每个发给模型的请求里，工具调用都紧跟它的结果、没有孤立的结果（9 个请求）
- PASS 压缩后的请求：摘要之后紧接这一回合主人的原话（钉住）
- PASS 检查点的 pinned 记着这句原话的 seq
- PASS 压缩后的请求都不超过预算的估算（字节 ÷ 3）
- PASS 重启恢复：摘要、钉住的原话、按回合对齐的尾部

## ② 瘦身

- PASS 没有写摘要的请求
- PASS 较早的结果被瘦身：头尾各 800 字加一行说明（1635 字）
- PASS 最近一步的结果原样保留
- PASS compaction/end 记 outcome slimmed

## ③ 写摘要失败降级

- PASS 每一回合都正常结束（completed,completed,completed,completed,completed）
- PASS 回合中途写摘要只试 2 次，失败后降级（压缩结果 truncated、summarized；共 3 次写摘要请求）
- PASS 写了带 degraded 的检查点，摘要里说明哪几天没能总结、可以 history_search
- PASS compaction/end 带失败原因
- PASS 这一回合的回答末尾带一句说明（done
刚才整理记忆没成功，更早的细节我得翻记录才想得起来。）
- PASS 截断后的请求不含丢掉的原文
- PASS 说明只出现一次

## ④ 写检查点前强杀

- PASS 压缩开始后卡在写摘要的请求上
- PASS 日志里只有孤立的 compaction/start，没有检查点
- PASS 恢复后的上下文 = 压缩前的上下文（加被杀的那句和新的一句）（6 条）
- PASS 恢复后没有摘要
- PASS 半行检查点被跳过，之后的事件照常写成完整的行
- PASS 下次照预算重新压，写出检查点
- PASS 重新压之后的请求以摘要开头

## ⑤ 超窗紧急压缩

- PASS 回合照常完成
- PASS 紧急压缩的 reason 是 overflow
- PASS 写出检查点
- PASS 重试的请求以摘要开头，比失败的那次短
- PASS 重试成功的回答送达，step 编号不因重试增加
- PASS 没有错误的 turn/end

## ⑥ 小上限 · 自动压缩（1M 窗口的模型设 64K 上限，工作区任务）

- PASS 上下文超过预算时自动压缩，写出 reason budget 的检查点（ALCOVE_COMPACTION={"auto":true,"thresholdRatio":0.0512,"retainRatio":0.01024}，第 13、24 回合压缩）
- PASS 压缩后的第一次请求不到预算的一半（压缩前最大 48324 → 压缩后 8274 token，预算 51200）
- PASS 不会每回合都压：两次压缩之间至少隔 5 个回合（24 回合里压了 2 次）
- PASS 每个发给模型的请求都在预算内（最大 48324 token）
- PASS 和窗口本来就是 64K 的模型压缩时机、压缩后大小相同（64K 窗口：第 13、24 回合压缩，压缩后 8274 token）

## ⑥ 小上限 · /compact（1M 窗口的模型设 16K 上限，工作区任务）

- PASS 上下文在预算（0.8 × 16000 = 12800）内，/compact 之前没有自动压缩（6225 token）
- PASS /compact 写出 reason manual 的检查点，摘要写成（compaction/end：summarized）
- PASS 之后的请求以摘要开头，不含较早回合的原文
- PASS 之后的上下文不到 /compact 前的一半（6225 → 2281 token）

## /compact 与 agent.compaction

- PASS /compact 只发了写摘要的请求
- PASS /compact 后面的话作为特别要求交给写摘要的模型
- PASS reason manual，且 /compact 不进模型上下文
- PASS 之后的请求：摘要 + 最后一个回合 + 新的一句，不含 /compact
- PASS retainTokens ≥ budgetTokens 的 agent.compaction 被拒

## 复审 · 瘦身跨检查点保留、/compact 不受模式影响

- PASS 第一次压缩把 call-a 的结果瘦身（1636 字）
- PASS inject 模式的 /compact 走手动压缩，没发给对话模型
- PASS 新检查点的 slimmed 仍记着上次瘦身的结果（slimmed [10]，call-a 结果 seq 10）
- PASS 重启后 call-a 的结果仍是瘦身后的，没有变回原文（1636 字）
- PASS 请求里没有 /compact

## 复审 · 分段摘要逐段校验

- PASS 摘要分了多段（4 次写摘要请求）
- PASS 第一段回空后没接着写第二段，而是从第一段重来
- PASS 重试后摘要写成

## 复审 · 未送出的降级说明跨重启保留

- PASS 写了降级检查点后、回答送出前被杀
- PASS 重启后的回答末尾带说明（done
刚才整理记忆没成功，更早的细节我得翻记录才想得起来。）
- PASS 说明只给一次

## 复审 · 过大的上一版摘要分段并入

- PASS 上一版摘要约超过写摘要模型窗口的一半（2186 token）
- PASS 每个写摘要的请求都在 2000 token 窗口内（769、802、803、1047、1140）
- PASS 上一版摘要的内容分段进了请求
- PASS 压缩写成

## ⑥ 主会话（style assistant）的预算跟着模型窗口和主人设的上限

- PASS 没设上限：上下文过了 128K 也不压缩，整段发给模型（各次请求 40200,80205,120210,160215,200220 token，预算 0.8 × 1000000）
- PASS 设了 128K 上限：超过 0.8 × 128000 就压缩，每次请求都在预算内（ALCOVE_COMPACTION={"auto":true,"thresholdRatio":0.1024,"retainRatio":0.02048}，各次请求 40200,80205,40269,80274,40269 token）

## ⑦ 真实用量是估算的 2.5 倍，一个回合 20 步

- PASS 回合中真实用量超预算后写了摘要（compaction/end summarized）（summarized、summarized）
- PASS 每次 compaction/start 都有对应的 compaction/end
- PASS 没有一步顶到窗口（没有只有推理、被截断的一步）（最大 17750）
- PASS 超预算最多一步就被压回预算内（超预算的步 无）
- PASS 回合照常完成，最后回答送达

## ⑧ 截断且没有回答空间

- PASS 截断的那一步之后强制压缩（reason overflow），写的是摘要
- PASS 重试的请求以摘要开头
- PASS 回合完成，回答送达

## ⑨ 截断后仍无回答

- PASS 压缩一次后仍被截断：turn/end 是 error，说明上下文满了（上下文满了：输入约 23990 token，超过预算 19200，整理上下文后模型仍没有空间回答，这一回合先停在这里。再发一条消息会从整理后的上下文接着做。）
- PASS 预算内连续被截断、续写两次仍没有回答：turn/end 是 error，不当成空回答完成（模型的输出到了长度上限，还没有给出回答（输入约 100 token），这一回合先停在这里。再发一条消息会接着做。）

## ⑩ 回合原地打转

- PASS turn/end 是 error，说明在原地打转、怎么接着做（这一回合在原地打转：上下文满了 6 次，每次整理完又接着翻找，既没有回话，也没有动手做事。先停在这里，免得一直耗着。再发一条消息（最好说清先做哪一步）会从整理后的上下文接着做。）
- PASS 停下前这一回合压缩了 6 次（上限），没有无限转下去（6 次：summarized、summarized、summarized、summarized、summarized、summarized）
- PASS 停下后没再调模型：40 步的脚本只用了一部分（15 步）
- PASS 下一条消息（重启后）开新回合，照常完成并回答
- PASS 停下的那一回合主人的原话没丢：留在新请求里，或交给了写摘要的模型

## ⑩ 有进展的长回合不停

- PASS 压缩次数超过上限（11 次）
- PASS 回合照常完成，最后回答送达

## ⑪ 摘要看得到本回合原话

- PASS 回合中途写了摘要（3 次）
- PASS 每个回合中途的写摘要请求都带着这一回合主人的原话，并说明它会原样保留
