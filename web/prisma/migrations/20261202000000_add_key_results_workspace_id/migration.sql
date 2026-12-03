-- ADR-010 收编：key_results 由 P 类豁免转入引擎层 RLS 保护。
--
-- 背景（2026-12-02 评估复核）：key_results 此前无 workspaceId 列，也不在
-- db/rls-activate.sql 的保护集合内（ADR-010 的 P 类豁免），只有"同事务内父表
-- objectives 的策略拒绝会整体回滚"这一层兜底。生产 RLS 未通电时该兜底不成立，
-- 叠加 objectives/[oid]/key-results/[krid] 路由缺租户归属校验 ⇒ 跨租户改/删
-- 他人关键结果可达。
--
-- 本迁移补齐租户键，使 key_results 成为可被 check_rls_coverage.py 判为
-- "含 workspaceId 的租户表"，从而必须 ENABLE + FORCE + 策略齐备（策略见
-- db/rls-activate.sql 的 p_key_results_*）。豁免基线同步收缩（18 → 17）。

ALTER TABLE "public"."key_results" ADD COLUMN "workspace_id" UUID;

-- 回填：从父表 objectives 取租户归属。key_results.objective_id → objectives.id
-- 有外键，故正常情况下每一行都能反查到唯一租户。
UPDATE "public"."key_results" AS kr
SET "workspace_id" = o."workspace_id"
FROM "public"."objectives" AS o
WHERE kr."objective_id" = o."id";

-- 反查不到父行的孤儿行不得静默落 NULL：NULL 在策略里不匹配任何 GUC，
-- 那会让这些行变成"谁也看不见、谁也改不了"的暗数据，且应用层无从发现。
-- 与其静默吞掉，不如让迁移失败并把问题暴露在部署这一步。
DO $$
DECLARE orphan_count integer;
BEGIN
  SELECT count(*) INTO orphan_count
  FROM "public"."key_results"
  WHERE "workspace_id" IS NULL;
  IF orphan_count > 0 THEN
    RAISE EXCEPTION
      'key_results 存在 % 行无法从 objectives 反查 workspace_id（孤儿行），迁移中止。请先清理孤儿行或人工补齐租户归属。',
      orphan_count;
  END IF;
END $$;

ALTER TABLE "public"."key_results"
  ALTER COLUMN "workspace_id" SET NOT NULL;

CREATE INDEX "key_results_workspace_id_idx" ON "public"."key_results"("workspace_id");

ALTER TABLE "public"."key_results"
  ADD CONSTRAINT "key_results_workspace_id_fkey"
  FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id")
  ON DELETE CASCADE ON UPDATE CASCADE;
