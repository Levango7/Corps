# Deliverable Fullchain CI 检查

- 检查名称：`Deliverable Fullchain`
- 触发：`main` 推送与面向 `main` 的 PR，与其余 CI 腿同时运行。
- 入口：`scripts/deliverable-integration.sh`。
- 依赖：
  - 临时 PostgreSQL 18 容器。
  - 临时 Corps `next dev`。
  - 临时 Nexusloom Admin API 与 worker 容器。
  - 本地确定性 mock LLM（`scripts/deliverable-mock-llm.py`），不依赖外网、真实模型或付费密钥。
  - Nexusloom 源码固定提交 `dc2c20f3c0e731f14aceb3d415f8d54c260f58d7`，由 CI checkout 后构建 `nexusloom:staging`。
- 禁止静默跳过：脚本在缺少本地镜像或 Docker 引擎时直接失败，不返回 skip。
- 失败取证：`.deliverable-it-logs/` 下保留脱敏后的 Corps、mock LLM、Nexusloom Admin、Nexusloom worker 与 PostgreSQL 日志，由 `Upload full-chain failure logs` 上传为 artifact。
- 分支保护：`Deliverable Fullchain` 已加入 `main` 的 required status checks（与既有 15 条必检并列，strict 保持开启）。
- 红绿实证：
  - 本地正样本：`scripts/deliverable-integration.sh` 退出 0，`Test Files 1 passed (1)`，`Tests 5 passed (5)`。
  - 本地负样本：临时把下载接口响应状态从 200 改为 500 后，脚本退出 1，失败用例为「下载接口返回 200、非空内容和正确附件头」（`expected 500 to be 200`）；还原后重跑恢复 5/5 绿。
  - PR #425 上的红绿实证以 CI 运行结论为准。
