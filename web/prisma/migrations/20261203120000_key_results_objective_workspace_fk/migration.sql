-- key_results 租户一致性：objective 必须属于同一工作区（2026-12-03）
--
-- 背景：20261202000000 给 key_results 补了 workspace_id 并启用 RLS，但库层只有两条
-- 独立外键：objective_id → objectives(id)、workspace_id → workspaces(id)。任何写错
-- workspace_id 的路径都能造出「A 工作区可见、却指向 B 工作区 objective」的行，
-- RLS 只按 workspace_id 判定，发现不了这种错配。
--
-- 修法：给 objectives 建 (id, workspace_id) 唯一索引，key_results 增加
-- (objective_id, workspace_id) → objectives(id, workspace_id) 复合外键。
-- 原 objective_id 外键保留（同一目标的单列完整性仍然成立）。

CREATE UNIQUE INDEX IF NOT EXISTS objectives_id_workspace_id_key
  ON public.objectives(id, workspace_id);

ALTER TABLE public.key_results
  DROP CONSTRAINT IF EXISTS key_results_objective_workspace_id_fkey;

ALTER TABLE public.key_results
  ADD CONSTRAINT key_results_objective_workspace_id_fkey
  FOREIGN KEY (objective_id, workspace_id)
  REFERENCES public.objectives(id, workspace_id)
  ON UPDATE CASCADE ON DELETE CASCADE;
