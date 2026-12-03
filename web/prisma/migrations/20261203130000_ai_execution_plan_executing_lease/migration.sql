-- ai_execution_plans 执行租约（2026-12-03）
--
-- 背景：PATCH 在事务 A 里条件 UPDATE 认领 proposed→executing，然后在事务 B 执行业务动作，
-- 最后事务 C 回写终态。进程若在 B/C 之间崩溃，方案会永久停在 executing：后续 PATCH 只能
-- 得到 409，运维也无法区分「没执行」「执行了但没登记」。
--
-- 这里加一个显式执行租约。它**不用于自动重试**（业务可能已提交，重试会重复写入），
-- 只用于把"卡死的 executing"变成可判定的终态 unknown：
--   · 认领时写 executing_until = now + 10 分钟；
--   · 后续 PATCH 发现 executing 且租约过期 ⇒ 条件更新为 unknown（终态，不再自动执行）；
--   · 正常终态（executed/rejected）与回退 proposed 时清空该列。
-- 这样至少有确定的审计状态，人工可据此核对已产生的任务/文档/通知。

ALTER TABLE "ai_execution_plans"
  ADD COLUMN IF NOT EXISTS "executing_until" TIMESTAMPTZ;
