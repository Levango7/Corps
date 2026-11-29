-- 决策执行的绑定材料审计：只存来源元数据与内容哈希，不复制材料正文。
-- 使用 JSONB 而非外键，保证来源材料后续被编辑/删除时审计记录仍然可读。
ALTER TABLE "agent_executions"
  ADD COLUMN "sources" JSONB NOT NULL DEFAULT '[]';
