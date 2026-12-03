-- ===========================================================================
-- rls-deactivate.sql — 回滚 RLS 加固（把库退回"未激活"状态）
--
-- 何时用（运维决策，不自动执行）：
--   · 生产激活后发现业务面大面积静默返空（FORCE RLS 后未注入 app.* GUC 的查询
--     会返回空集而不是全集——历史缺陷形态见 docs/DEPLOY-VERCEL.md），需要先止血；
--   · 灰度期间发现某张表的策略写错，需要整体退回再修。
--
-- 执行方式（需表属主/超级用户连接）：
--   psql "$DATABASE_OWNER_URL" -v ON_ERROR_STOP=1 -f db/rls-deactivate.sql
--
-- 幂等：可重复执行（已关的表再关一次无副作用）。
--
-- 影响面（执行前必须知道）：
--   1. **会关闭本库所有已启用 RLS 的表**，含临时_grants —— 它的 RLS 来自
--      迁移 20260912000002（表级策略写在迁移里），本脚本一并处理。
--      回滚后若要恢复，需重跑 db/rls-activate.sql 并重新执行该迁移的策略段。
--   2. **回滚后引擎层隔离即失效**，租户隔离只剩应用层 workspaceId 过滤。
--      这是"回到未激活"，不是"回到安全"——回滚期间不得对外声称 RLS 已通电
--      （对外口径唯一事实源：docs/security/COMPLIANCE-MAPPING-v0.md）。
--   3. 已写入的数据不做任何改动（本脚本只动策略与 RLS 开关，不动数据行）。
--
-- 脚本不维护"表清单"：直接按 pg_class.relrowsecurity 发现已启用的表，
-- 因此不存在与 db/rls-activate.sql 的清单漂移问题。
-- ===========================================================================

-- ① 先关 RLS（含 FORCE），让策略即便仍在也不再生效
DO $$
DECLARE r record;
BEGIN
  FOR r IN
    SELECT c.relname
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE c.relrowsecurity AND n.nspname = 'public'
  LOOP
    EXECUTE format('ALTER TABLE %I NO FORCE ROW LEVEL SECURITY', r.relname);
    EXECUTE format('ALTER TABLE %I DISABLE ROW LEVEL SECURITY', r.relname);
    RAISE NOTICE 'RLS 已关闭: %', r.relname;
  END LOOP;
END $$;

-- ② 再清理本仓创建的工作区级策略（命名约定 p_<table>_<verb>）。
--    只在已关闭 RLS 的表上删，避免出现"RLS 仍开但策略被删"= 全表拒绝的更坏形态。
DO $$
DECLARE r record;
BEGIN
  FOR r IN
    SELECT schemaname, tablename, policyname
    FROM pg_policies
    WHERE schemaname = 'public'
      AND policyname LIKE 'p\_%'
      AND EXISTS (
        SELECT 1 FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relname = pg_policies.tablename
          AND NOT c.relrowsecurity
      )
  LOOP
    EXECUTE format('DROP POLICY IF EXISTS %I ON %I.%I', r.policyname, r.schemaname, r.tablename);
    RAISE NOTICE '策略已删除: %.%', r.tablename, r.policyname;
  END LOOP;
END $$;

-- ③ 验收读数（执行后应全部为 0 / f）
--    SELECT count(*) FILTER (WHERE relrowsecurity) AS rls_on,
--           count(*) FILTER (WHERE relforcerowsecurity) AS rls_forced
--    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
--    WHERE n.nspname = 'public' AND c.relkind = 'r';
