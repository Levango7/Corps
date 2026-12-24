/**
 * API 路由响应 message 双语常量（阶段 3 i18n 收口）
 *
 * 背景：UI 已全量双语（zh/en 683 键级对称），但 API 路由 JSON message 长期
 * 硬编码中文（审计时约百处/40+ 文件）——英文用户操作出错时拿到的提示
 * 仍是中文。本模块集中收口：
 *  - 全部 message 走键引用，禁止 route 内写裸中文文案
 *  - 语言协商与 next-intl 同源：NEXT_LOCALE cookie 优先，回退
 *    Accept-Language 头（与 lib/i18n-routing.ts 的 detection 策略一致；
 *    API 路径不走 intl middleware，故在此自行解析）
 *  - 纯函数 + 常量表，无 IO；测试直接断言键值对称
 *
 * 命名约定：短键（"taskNotFound" 而非 "api.taskNotFound"），与 labelKey
 * 短键约定一致（见 messages/ 约定）。
 */
import type { NextRequest } from "next/server";

export type ApiMsgKey = keyof typeof API_MESSAGES;

/** 各 key 的 { zh, en } 双语文案。新键必须双端同加。 */
export const API_MESSAGES = {
  /* ── 通用错误 ── */
  ok: { zh: "成功", en: "OK" },
  internalError: { zh: "服务器内部错误", en: "Internal server error" },
  invalidBody: { zh: "请求体无效", en: "Invalid request body" },
  invalidParams: { zh: "请求参数无效", en: "Invalid request parameters" },
  unauthorized: { zh: "未授权", en: "Unauthorized" },
  forbidden: { zh: "禁止访问", en: "Forbidden" },
  /**
   * CSRF / Origin 校验失败（middleware）。
   * 文案刻意不提 CSRF、跨域、Origin —— 用户不认识这些词，只会觉得被误伤；
   * 也不引导重新登录（登录解决不了 Origin 不匹配）。只说清"被拦了 + 怎么恢复
   * + 已填内容没丢"这三件用户真正需要知道的事。
   */
  blockedBySecurityPolicy: {
    zh: "这次操作被安全策略拦下了，刷新页面后重试，你填写的内容会保留。",
    en: "This action was blocked by our security check. Refresh and try again — what you entered is kept.",
  },
  validationFailed: { zh: "参数校验失败", en: "Validation failed" },
  validationError: { zh: "参数校验错误", en: "Validation error" },
  rateLimited: { zh: "请求过于频繁，请稍后再试", en: "Too many requests; please try again later" },

  /* ── 资源不存在 ── */
  taskNotFound: { zh: "任务不存在", en: "Task not found" },
  decisionNotFound: { zh: "决策不存在", en: "Decision not found" },
  actionItemNotFound: { zh: "行动项不存在", en: "Action item not found" },
  documentNotFound: { zh: "文档不存在", en: "Document not found" },
  whiteboardNotFound: { zh: "白板不存在", en: "Whiteboard not found" },
  memberNotFound: { zh: "成员不存在", en: "Member not found" },
  milestoneNotFound: { zh: "里程碑不存在", en: "Milestone not found" },
  labelNotFound: { zh: "标签不存在", en: "Label not found" },
  parentTaskNotFound: { zh: "父任务不存在", en: "Parent task not found" },
  workspaceNotFound: { zh: "工作区不存在", en: "Workspace not found" },
  spaceNotFound: { zh: "空间不存在", en: "Space not found" },
  attachmentNotFound: { zh: "附件不存在", en: "Attachment not found" },
  fileNotFound: { zh: "文件不存在", en: "File not found" },
  userNotFound: { zh: "用户不存在", en: "User not found" },
  commentNotFound: { zh: "评论不存在", en: "Comment not found" },
  widgetNotFound: { zh: "Widget 不存在", en: "Widget not found" },
  toolNotFound: { zh: "工具不存在", en: "Tool not found" },
  timeEntryNotFound: { zh: "工时记录不存在", en: "Time entry not found" },
  /** AI 执行方案（服务端持有的确认态）相关——2026-12-02 新增 */
  aiPlanNotFound: { zh: "AI 方案不存在", en: "AI plan not found" },
  aiPlanNotConfirmed: {
    zh: "必须引用服务端持有的方案（planId）才能执行；客户端直接提交的动作不被接受",
    en: "Execute a server-held plan (planId); client-supplied actions are not accepted",
  },
  aiPlanAlreadyExecuted: {
    zh: "方案已被执行或已失效，不能重复执行",
    en: "This plan was already executed or is no longer valid",
  },
  aiPlanExpired: { zh: "方案已过期，请重新生成", en: "Plan expired; please generate a new one" },
  aiPlanEmpty: { zh: "方案没有可执行的动作", en: "The plan has no executable actions" },
  aiPlanExecutionUnknown: {
    zh: "方案可能已执行完成，但结果登记失败；请勿直接重试，先刷新执行记录",
    en: "The plan may have executed, but recording the result failed. Do not retry; refresh the execution record first.",
  },
  aiWriteRequiresDecision: {
    zh: "AI 写操作必须绑定一条决策（缺少决策引用）",
    en: "AI writes must be bound to a decision",
  },
  aiDecisionInvalid: {
    zh: "决策不存在或不属于当前工作区",
    en: "Decision not found in this workspace",
  },
  aiExecutionNotFound: {
    zh: "AI 执行记录不存在",
    en: "AI execution not found",
  },
  aiCorrectionNotAllowed: {
    zh: "只有已完成的执行才能做人工纠偏",
    en: "Only completed executions can be corrected",
  },
  aiCorrectionTargetInvalid: {
    zh: "该任务不是本次执行创建的后续任务",
    en: "This task was not created by this execution",
  },
  aiCorrectionTaskClosed: {
    zh: "已完成的任务不能再纠偏",
    en: "Completed tasks cannot be corrected",
  },
  aiCorrectionReasonRequired: {
    zh: "请填写纠偏原因",
    en: "A correction reason is required",
  },
  rollbackNotReversible: {
    zh: "无法整笔撤销：本次执行当前状态不支持撤销（可能已撤销或尚未完成）。",
    en: "Cannot roll back: this execution is not in a reversible state (already rolled back or not finished).",
  },
  rollbackDocumentChanged: {
    zh: "无法整笔撤销：决策文档在本次执行后被修改或发布。请到决策文档手动处理，或刷新后重试。",
    en: "Cannot roll back: the decision document was edited or published after this execution. Please handle the document manually.",
  },
  rollbackTaskChanged: {
    zh: "无法整笔撤销：后续任务在本次执行后被修改（如改派、改期或更改状态）。请到任务中手动处理。",
    en: "Cannot roll back: a follow-up task was changed after this execution (e.g. reassigned, rescheduled, or status changed). Please handle the task manually.",
  },
  rollbackNotificationChanged: {
    zh: "无法整笔撤销：本次通知在发出后被修改或删除。",
    en: "Cannot roll back: a notification from this execution was changed or deleted.",
  },
  rollbackArtifactChanged: {
    zh: "无法整笔撤销：撤销过程中产物发生并发变更，请刷新后重试或手动处理。",
    en: "Cannot roll back: an artifact changed while rolling back. Refresh and retry, or handle it manually.",
  },
  timerAlreadyRunning: {
    zh: "已有正在进行的计时，请先停止",
    en: "A timer is already running; please stop it first",
  },
  timerNotRunning: { zh: "该计时已停止", en: "This timer is not running" },

  /* ── AI 推送（M2 闭环完善）── */
  pushScheduleNotFound: { zh: "推送计划不存在", en: "Push schedule not found" },
  /**
   * AI 服务未配置（DEEPSEEK_API_KEY / OPENAI_API_KEY 皆为空）。
   * lib/ai/shared.ts:41 此前硬编码英文，英文用户能看懂、中文用户拿到英文。
   */
  aiNotConfigured: {
    zh: "AI 功能尚未配置，请联系管理员开启后再使用",
    en: "AI features are not configured yet. Contact your admin to enable them first",
  },

  /* ── 任务 ── */
  assigneeNotMember: {
    zh: "被指派人必须是当前工作区成员",
    en: "Assignee must be a member of this workspace",
  },
  onlyAdminAssign: { zh: "仅管理员可指派任务", en: "Only admins can assign tasks" },
  onlyAdminBatchAssign: {
    zh: "仅管理员可批量指派任务",
    en: "Only admins can batch-assign tasks",
  },
  onlyCreatorOrAdminDelete: {
    zh: "仅任务创建者或管理员可删除任务",
    en: "Only the task creator or admins can delete tasks",
  },
  subtaskOneLevelOnly: {
    zh: "仅支持一层子任务（父级本身不能是子任务）",
    en: "Only one level of subtasks is supported (a subtask cannot have subtasks)",
  },

  /* ── 成员与权限 ── */
  noPermission: { zh: "无权限", en: "Permission denied" },
  onlyAdminOrOwnerChangeRole: {
    zh: "仅管理员或所有者可改成员角色",
    en: "Only admins or the owner can change member roles",
  },
  ownerRoleImmutable: {
    zh: "不能修改所有者的角色，请先转让所有权",
    en: "The owner's role cannot be changed; transfer ownership first",
  },
  cannotChangeOwnRole: { zh: "不能修改自己的角色", en: "You cannot change your own role" },
  onlyOwnerChangeAdmin: {
    zh: "仅所有者可变更管理员角色",
    en: "Only the owner can change admin roles",
  },
  onlyAdminOrOwnerRemoveMember: {
    zh: "仅管理员或所有者可移除成员",
    en: "Only admins or the owner can remove members",
  },
  cannotRemoveSelf: { zh: "不能移除自己", en: "You cannot remove yourself" },
  cannotRemoveOwner: { zh: "不能移除工作区拥有者", en: "The workspace owner cannot be removed" },
  onlyOwnerRemoveAdmin: {
    zh: "仅拥有者可移除管理员",
    en: "Only the owner can remove admins",
  },
  onlyOwnerOrAdminUpdateWorkspace: {
    zh: "仅所有者或管理员可修改工作区",
    en: "Only the owner or admins can update the workspace",
  },
  slugTaken: { zh: "该标识已被占用", en: "This identifier is already taken" },
  userAlreadyMember: { zh: "该用户已是成员", en: "This user is already a member" },
  onlyOwnerTransfer: { zh: "仅所有者可转让所有权", en: "Only the owner can transfer ownership" },
  alreadyOwner: { zh: "已经是所有者，无需转让", en: "Already the owner; no transfer needed" },
  transfereeNotMember: {
    zh: "被转让用户不是工作区成员",
    en: "The transferee is not a member of this workspace",
  },

  /* ── 邀请 ── */
  invitationInvalid: {
    zh: "该邀请已失效（已接受或已过期）",
    en: "This invitation is no longer valid (accepted or expired)",
  },
  invitationEmailMismatch: {
    zh: "请使用受邀邮箱注册/登录后再接受邀请",
    en: "Please sign up or sign in with the invited email before accepting",
  },
  invitationNotFound: { zh: "邀请不存在", en: "Invitation not found" },

  /* ── 席位门控 ── */
  seatsFullRenew: {
    zh: "席位已满，请增购或续费套餐后邀请更多成员",
    en: "Seats are full. Purchase more seats or renew your plan to invite more members",
  },
  seatsFullUpgrade: {
    zh: "席位已满，请升级套餐以邀请更多成员",
    en: "Seats are full. Upgrade your plan to invite more members",
  },
  seatsFullContactRenew: {
    zh: "席位已满，请联系工作区管理员增购或续费套餐",
    en: "Seats are full. Contact the workspace admin to purchase more seats or renew the plan",
  },
  seatsFullContactUpgrade: {
    zh: "席位已满，请联系工作区管理员升级套餐",
    en: "Seats are full. Contact the workspace admin to upgrade the plan",
  },

  /* ── 分享（任务/文档公开只读）── */
  shareLinkNotFound: {
    zh: "分享链接不存在",
    en: "Share link not found",
  },
  shareLinkInvalidUnpublished: {
    zh: "分享链接无效或文档尚未发布",
    en: "Invalid share link, or the document has not been published yet",
  },
  shareLinkInvalidRevoked: {
    zh: "分享链接无效或已被撤销",
    en: "Invalid share link, or sharing has been revoked",
  },
  /* ── 分享增强（F5：有效期+密码+访问日志）── */
  shareExpired: {
    zh: "分享链接已过期",
    en: "The share link has expired",
  },
  sharePasswordRequired: {
    zh: "此分享需要密码",
    en: "A password is required to access this share",
  },
  sharePasswordIncorrect: {
    zh: "分享密码错误",
    en: "Incorrect share password",
  },
  shareLocked: {
    zh: "密码错误次数过多，请 5 分钟后再试",
    en: "Too many incorrect attempts; please try again in 5 minutes",
  },

  /* ── 计费 ── */
  billingUnavailable: {
    zh: "计费服务暂时不可用，请稍后重试",
    en: "Billing is temporarily unavailable; please try again later",
  },
  billingNotConfigured: {
    zh: "支付通道未配置",
    en: "Payment provider is not configured",
  },
  noCustomerAccount: {
    zh: "未找到客户账户，请先完成支付",
    en: "No customer account found; please complete checkout first",
  },
  yearlyPriceNotConfigured: {
    zh: "年付价格未配置",
    en: "Yearly pricing is not configured",
  },
  portalNotSupported: {
    zh: "当前支付通道不支持自助管理",
    en: "Self-service billing management is not supported for this payment channel",
  },

  /* ── 通知 ── */
  notificationsNeedIdOrAll: {
    zh: "必须提供 id 或 all=true",
    en: "Either id or all=true must be provided",
  },

  /* ── 搜索 ── */
  searchQueryRequired: { zh: "参数 q 必填", en: "The q parameter is required" },
  searchQueryBlank: {
    zh: "参数 q 不能为空或纯空格",
    en: "The q parameter cannot be empty or whitespace",
  },

  /* ── 分析漏斗（analytics/overview 漏斗步骤标签）── */
  funnelLandingView: { zh: "落地曝光", en: "Landing view" },
  funnelClickSignup: { zh: "点击注册", en: "Sign-up click" },
  funnelRegisterSubmit: { zh: "提交注册", en: "Sign-up submit" },
  funnelRegisterSuccess: { zh: "注册成功", en: "Sign-up success" },
  funnelCreateTask: { zh: "创建任务", en: "Task created" },
  funnelDecisionExecutionDone: { zh: "首次决策执行完成", en: "First decision execution done" },
  funnelActivationCompleted: { zh: "激活完成", en: "Activation completed" },

  /* ── 标签 ── */
  labelNameExists: { zh: "标签名已存在", en: "A label with this name already exists" },

  /* ── 附件上传 ── */
  missingFile: { zh: "缺少文件", en: "Missing file" },
  unsupportedFileType: {
    zh: "不支持的文件类型",
    en: "Unsupported file type",
  },
  fileSizeExceededPro: {
    zh: "文件大小不能超过 50MB",
    en: "File size cannot exceed 50MB",
  },
  fileSizeExceededFree: {
    zh: "免费版附件单文件最大 10MB，升级 Pro 可到 50MB",
    en: "Free plan attachments are limited to 10MB; upgrade to Pro for up to 50MB",
  },

  /* ── 决策记录（v2 定价：免费版每工作区最近 10 条，超出转只读保留）── */
  decisionLimitFree: {
    zh: "免费版每工作区保留最近 10 条决策记录，超出部分转为只读保留（可导出，升级 Pro 后恢复可编辑）",
    en: "Free plan keeps the 10 most recent decisions per workspace; older ones become read-only (exportable, editable again after upgrading)",
  },

  /* ── AI 用量限额（2026-10-08 起为真拦截）── */
  aiQuotaExceeded: {
    zh: "已达本工作区 AI 用量限额（Token 或调用次数），请联系工作区管理员调整限额，或等待额度自然重置（每日/每月）",
    en: "This workspace's AI usage limit has been reached (tokens or calls). Ask a workspace admin to raise the limit, or wait for the daily/monthly reset.",
  },

  /* ── AI 输出格式异常（2026-11-22：解析失败不再伪装 500，语义=上游模型输出不可解析，可重试）── */
  aiOutputFormatError: {
    zh: "AI 本次输出的内容无法解析，请重试一次；若持续出现请联系管理员",
    en: "The AI response could not be parsed this time. Please try again; contact an admin if it keeps happening.",
  },
  /* ── AI 上游服务失败（2026-12-14：与「输出无法解析」分开，余额不足/限流不是格式问题）── */
  aiProviderError: {
    zh: "AI 服务暂时不可用（上游模型返回错误，例如额度不足、限流或网络异常）。请稍后重试；若持续出现请联系管理员检查 AI 服务配置",
    en: "The AI service is temporarily unavailable (the model provider returned an error, e.g. insufficient balance, rate limiting, or a network failure). Retry later; if it keeps happening, ask an admin to check the AI service configuration.",
  },
  delegationConflict: {
    zh: "该委托编号已被其他执行占用，请重新发起委托",
    en: "This delegation ID is already used by another execution. Start a new delegation.",
  },
  delegationInProgress: {
    zh: "该委托仍在处理中，请稍后重试",
    en: "This delegation is still being processed. Please retry later.",
  },
  executionSourceError: {
    zh: "所选材料不可用、无权访问，或决策文档未正确引用来源，请检查后重试",
    en: "The selected material is unavailable or not accessible, or the decision document did not cite its sources correctly. Check and retry.",
  },
  executionPrivateCopy: {
    zh: "任务或通知不能复制材料原文；请用自己的话概括，并在决策文档中引用来源",
    en: "Tasks and notifications must not copy source material verbatim. Summarize in your own words and cite the material in the decision document.",
  },

  /* ── AI 交付运行时（nexusloom sidecar；2026-11-22 接线）── */
  aiDeliveryUnavailable: {
    zh: "交付服务暂不可用（本地交付运行时未启动或繁忙），请稍后重试",
    en: "Delivery service is unavailable (the local delivery runtime is down or busy). Please try again later.",
  },
  aiDeliveryTaskNotFound: {
    zh: "交付任务不存在或已被清理",
    en: "Delivery task not found or already purged.",
  },
  aiDeliveryNoFile: {
    zh: "该任务没有可下载的交付文件（仅渲染流水线产出文件产物）",
    en: "No downloadable artifact for this task (only the render pipeline produces files).",
  },

  /* ── 交付后审批（2026-11-23 自含审批层）── */
  aiApprovalNoteRequired: {
    zh: "驳回时请填写原因",
    en: "Please provide a reason when rejecting.",
  },
  aiApprovalNotDone: {
    zh: "该任务尚未完成，暂不能审批",
    en: "This task has not finished yet and cannot be approved.",
  },
  aiApprovalAlready: {
    zh: "该任务已有审批结论，不能重复审批",
    en: "This task already has an approval decision and cannot be approved again.",
  },
  aiApprovalInEngine: {
    zh: "该任务已送入审批流，请在审批中心处理，不能绕过审批直接操作",
    en: "This task is already in the approvals workflow. Use the approvals page instead of bypassing it here.",
  },

  /* ── 邮箱验证 ── */
  emailNotVerified: {
    zh: "邮箱尚未验证：请先点击注册邮件中的验证链接，再登录",
    en: "Email not verified yet: please click the verification link in the sign-up email before signing in",
  },

  /* ── SSE ── */
  tooManySseConnections: {
    zh: "并发连接过多，请关闭其他标签页后重试",
    en: "Too many concurrent connections; close other tabs and retry",
  },

  /* ── 日历 OAuth ── */
  unsupportedCalendarProvider: {
    zh: "不支持的日历 provider",
    en: "Unsupported calendar provider",
  },
  calendarMissingParams: {
    zh: "缺少 code 或 state 参数",
    en: "Missing code or state parameter",
  },
  calendarStateInvalid: { zh: "state 验证失败", en: "State validation failed" },
  calendarCallbackFailed: { zh: "授权回调失败", en: "Authorization callback failed" },
  calendarConnectFailed: { zh: "授权发起失败", en: "Failed to initiate authorization" },
  calendarDisconnectFailed: { zh: "断开连接失败", en: "Failed to disconnect" },
  calendarSyncFailed: { zh: "同步失败", en: "Sync failed" },
  refreshTokenMissing: {
    zh: "未获取到 refresh_token，请重新授权",
    en: "Failed to obtain refresh_token; please re-authorize",
  },

  /* ── 账户删除 ── */
  accountEmailMismatch: {
    zh: "确认邮箱与账户邮箱不一致，已取消删除",
    en: "The confirmation email does not match the account email; deletion cancelled",
  },

  /* ── 认证 ── */
  invalidCredentials: { zh: "邮箱或密码错误", en: "Invalid credentials" },
  notMemberOfWorkspace: {
    zh: "不是该工作区成员",
    en: "Not a member of this workspace",
  },
  emailAlreadyRegistered: { zh: "该邮箱已注册", en: "Email already registered" },
  noActiveSession: { zh: "无活跃会话", en: "No active session" },
  noWorkspace: { zh: "无可用工作区", en: "No workspace" },
  authProviderNoUser: {
    zh: "认证服务未返回用户",
    en: "Auth provider returned no user",
  },
  registerFailed: { zh: "注册失败", en: "Registration failed" },

  /* ── 权限（细粒度 403）── */
  onlyOwnerAdminInvite: {
    zh: "仅所有者或管理员可邀请",
    en: "Only the owner or admins can invite",
  },
  onlyOwnerAdminCreateLabels: {
    zh: "仅所有者或管理员可创建标签",
    en: "Only the owner or admins can create labels",
  },
  onlyOwnerAdminCreateMilestones: {
    zh: "仅所有者或管理员可创建里程碑",
    en: "Only the owner or admins can create milestones",
  },
  onlyOwnerManageBilling: {
    zh: "仅所有者可管理计费",
    en: "Only the owner can manage billing",
  },
  forbiddenInProduction: {
    zh: "生产环境禁止此操作",
    en: "Forbidden in production",
  },

  /* ── 决策并发 ── */
  optimisticLockConflict: {
    zh: "决策已被他人更新，请刷新后重试",
    en: "The decision has been updated by someone else. Please refresh and retry",
  },
  taskOptimisticLockConflict: {
    zh: "任务已被他人更新，请刷新台账后重试",
    en: "The task has been updated by someone else. Refresh the runbook and retry",
  },

  /* ── 用户状态 ── */
  userDeactivated: { zh: "已注销用户", en: "Deactivated user" },

  /* ── Webhook 处理 ── */
  handlerError: { zh: "处理错误", en: "Handler error" },
  webhookSignatureError: { zh: "回调验签失败", en: "Webhook signature verification failed" },

  /* ── Prisma 统一错误处理（DL-14）── */
  prismaUniqueConstraint: {
    zh: "数据冲突，资源已存在或字段唯一性被破坏",
    en: "Data conflict; the resource already exists or a unique constraint was violated",
  },
  prismaRecordNotFound: {
    zh: "记录不存在",
    en: "Record not found",
  },
  prismaConnectionFailed: {
    zh: "数据库连接失败，请稍后重试",
    en: "Database connection failed; please try again later",
  },
  prismaForeignKeyViolation: {
    zh: "关联数据不存在或冲突",
    en: "Related data does not exist or conflicts",
  },
  prismaConstraintFailed: {
    zh: "数据约束校验失败",
    en: "Data constraint validation failed",
  },

  /* ── Cron / 运维 ── */
  cronSecretNotConfigured: {
    zh: "CRON_SECRET 未配置",
    en: "CRON_SECRET is not configured",
  },
  databaseUnreachable: {
    zh: "数据库不可达",
    en: "Database unreachable",
  },

  /* ── 独立 IM（会话/消息）── */
  conversationNotFound: { zh: "会话不存在", en: "Conversation not found" },
  notConversationMember: {
    zh: "不是该会话成员",
    en: "Not a member of this conversation",
  },
  onlyOwnerAdminManageConversation: {
    zh: "仅所有者或管理员可管理会话",
    en: "Only the owner or admins can manage the conversation",
  },
  onlyOwnerChangeConversationRole: {
    zh: "仅所有者可更改会话成员角色",
    en: "Only the owner can change conversation member roles",
  },
  directChatMembersInvalid: {
    zh: "单聊成员必须为两人（含自己）",
    en: "Direct chat must have exactly two members (including yourself)",
  },
  groupChatTitleRequired: {
    zh: "群聊标题必填",
    en: "Group chat title is required",
  },
  cannotRemoveConversationOwner: {
    zh: "不能移除会话所有者",
    en: "Cannot remove the conversation owner",
  },
  memberAlreadyInConversation: {
    zh: "该用户已是会话成员",
    en: "This user is already a member of the conversation",
  },
  messageNotFound: { zh: "消息不存在", en: "Message not found" },
  messageRevoked: { zh: "消息已被撤回", en: "Message has been revoked" },
  canOnlyEditOwnMessage: {
    zh: "只能编辑自己的消息",
    en: "You can only edit your own messages",
  },
  revokeTimeExceeded: {
    zh: "消息发送超过 5 分钟，无法撤回",
    en: "Messages can only be revoked within 5 minutes of sending",
  },
  usersNotWorkspaceMembers: {
    zh: "部分用户不是该工作区成员",
    en: "Some users are not members of this workspace",
  },
  userNotWorkspaceMember: {
    zh: "该用户不是工作区成员",
    en: "This user is not a member of the workspace",
  },

  /* ── 音视频会议（阶段 6 任务 218）── */
  meetingNotFound: { zh: "会议不存在", en: "Meeting not found" },
  meetingEnded: { zh: "会议已结束", en: "Meeting has ended" },
  meetingFull: { zh: "会议人数已满", en: "Meeting is full" },
  meetingPasswordRequired: {
    zh: "该会议需要密码",
    en: "A password is required to join this meeting",
  },
  meetingPasswordIncorrect: {
    zh: "会议密码错误",
    en: "Incorrect meeting password",
  },
  /* ── 会议录制（批次 B-2 任务 351）── */
  recordingStarted: { zh: "录制已启动", en: "Recording started" },
  recordingStopped: { zh: "录制已停止", en: "Recording stopped" },
  recordingNotEnabled: {
    zh: "该会议未开启录制",
    en: "Recording is not enabled for this meeting",
  },
  meetingNotActive: {
    zh: "会议不在进行中，无法录制",
    en: "The meeting is not active; cannot record",
  },
  recordingNotStarted: {
    zh: "录制尚未启动，无法停止",
    en: "Recording has not been started; cannot stop",
  },

  /* ── AI 会议会话（方向 G）── */
  sessionNotFound: { zh: "会议会话不存在", en: "Meeting session not found" },
  commandNotFound: { zh: "命令不存在", en: "Command not found" },

  /* ── 回收站（阶段 6）── */
  restored: { zh: "已恢复", en: "Restored" },
  notDeleted: { zh: "该项未被软删除", en: "This item is not soft-deleted" },
  itemNotFound: { zh: "回收站项不存在", en: "Recycle bin item not found" },
  permanentlyDeleted: { zh: "已永久删除", en: "Permanently deleted" },

  /* ── 文档级权限（阶段 6 · 任务 222）── */
  docPermissionNotFound: {
    zh: "权限记录不存在",
    en: "Permission not found",
  },
  noManagePermission: {
    zh: "需要管理权限",
    en: "Manage permission required",
  },
  granteeNotInWorkspace: {
    zh: "授权对象不在该工作区中",
    en: "Grantee is not a member of this workspace",
  },
  invalidGrantee: {
    zh: "授权对象 ID 无效",
    en: "Invalid grantee ID",
  },

  /* ── 文件夹级权限（任务 441）── */
  folderNotFound: {
    zh: "文件夹不存在",
    en: "Folder not found",
  },
  folderPermissionNotFound: {
    zh: "文件夹权限记录不存在",
    en: "Folder permission not found",
  },

  /* ── 临时权限授权（F2 任务 186）── */
  cannotGrantSelf: {
    zh: "不能为自己授予临时授权",
    en: "You cannot grant temporary permission to yourself",
  },
  tempRoleSameAsCurrent: {
    zh: "临时角色与当前角色相同，无需授权",
    en: "The temporary role is the same as the current role; no grant needed",
  },
  tempGrantNotFound: {
    zh: "临时授权不存在",
    en: "Temporary grant not found",
  },

  /* ── 工作流自动化（任务 225）── */
  workflowNotFound: { zh: "工作流不存在", en: "Workflow not found" },
  /* ── 工作流执行取消/重试（批次 C-4 任务 357）── */
  executionNotFound: { zh: "执行记录不存在", en: "Execution not found" },
  executionCancelled: { zh: "执行已取消", en: "Execution cancelled" },
  executionRetried: { zh: "执行已重试", en: "Execution retried" },
  executionCannotCancel: {
    zh: "仅运行中或待处理的执行可取消",
    en: "Only running or pending executions can be cancelled",
  },
  executionCannotRetry: {
    zh: "仅失败的执行可重试",
    en: "Only failed executions can be retried",
  },

  /* ── 审批流（任务 220）── */
  approvalNotFound: { zh: "审批不存在", en: "Approval not found" },
  approvalTemplateNotFound: {
    zh: "审批模板不存在",
    en: "Approval template not found",
  },
  approvalNotPending: { zh: "审批已处理", en: "Approval already processed" },
  notApplicant: {
    zh: "只有申请人可操作",
    en: "Only applicant can perform this action",
  },
  notApprover: {
    zh: "您不是当前节点的审批人",
    en: "You are not the approver of this node",
  },
  approvalTransferTargetNotFound: {
    zh: "转交目标用户不存在",
    en: "Transfer target user not found",
  },
  approvalAddSignTargetNotFound: {
    zh: "加签目标用户不存在",
    en: "Add-sign target user not found",
  },
  approvalDelegateTargetNotFound: {
    zh: "委托目标用户不存在",
    en: "Delegate target user not found",
  },
  approvalDelegateNotFound: {
    zh: "委托设置不存在",
    en: "Delegate setting not found",
  },
  approvalDelegateOverlap: {
    zh: "委托时间与已有委托重叠",
    en: "Delegate time overlaps with an existing delegate",
  },
  approvalCcTargetNotFound: {
    zh: "抄送目标用户不存在",
    en: "CC target user not found",
  },
  approvalConditionEvalFailed: {
    zh: "条件求值失败",
    en: "Condition evaluation failed",
  },

  /* ── OKR（目标与关键结果）── */
  objectiveNotFound: { zh: "目标不存在", en: "Objective not found" },
  keyResultNotFound: { zh: "关键结果不存在", en: "Key result not found" },

  /* ── 通讯录（任务 227）── */
  contactNotFound: { zh: "联系人不存在", en: "Contact not found" },
  contactGroupNotFound: { zh: "联系人分组不存在", en: "Contact group not found" },
  contactGroupNameExists: { zh: "分组名已存在", en: "A group with this name already exists" },

  /* ── 项目模板（任务 228）── */
  templateNotFound: { zh: "项目模板不存在", en: "Project template not found" },
  templateEmpty: { zh: "模板中没有任务", en: "The template has no tasks" },

  /* ── 表单（任务 230）── */
  formNotFound: { zh: "表单不存在", en: "Form not found" },

  /* ── 公告（任务 233）── */
  announcementNotFound: { zh: "公告不存在", en: "Announcement not found" },

  /* ── 公文（P1 公文 A1，任务 #83）── */
  govDocNotFound: { zh: "公文不存在", en: "Government document not found" },

  /* ── 会议纪要（任务 232）── */
  minutesNotFound: { zh: "会议纪要不存在", en: "Meeting minutes not found" },

  /* ── 知识库 Wiki（任务 235）── */
  wikiPageNotFound: { zh: "Wiki 页面不存在", en: "Wiki page not found" },
  wikiSlugConflict: { zh: "页面标识冲突", en: "Page slug conflict" },

  /* ── 日历事件（任务 236）── */
  calendarEventNotFound: { zh: "日历事件不存在", en: "Calendar event not found" },

  /* ── 收藏/书签 ── */
  favoriteNotFound: { zh: "收藏不存在", en: "Favorite not found" },
  favoriteAlreadyExists: {
    zh: "已收藏过该项",
    en: "This item has already been favorited",
  },

  /* ── 企业邮箱 ── */
  mailNotFound: { zh: "邮件不存在", en: "Mail not found" },
  mailAccountNotFound: { zh: "邮箱账户不存在", en: "Email account not found" },
  mailAccountAlreadyExists: {
    zh: "该邮箱账户已存在",
    en: "This email account already exists",
  },
  mailSendFailed: { zh: "邮件发送失败", en: "Failed to send mail" },
  mailSmtpError: { zh: "SMTP 服务连接失败", en: "SMTP service connection failed" },

  /* ── 远程控制（方向 K）── */
  remoteControlSessionNotFound: {
    zh: "远程控制会话不存在",
    en: "Remote control session not found",
  },
  remoteControlNotInitiator: {
    zh: "只有发起方可操作",
    en: "Only the initiator can perform this action",
  },
  remoteControlNotTarget: {
    zh: "只有目标方可操作",
    en: "Only the target can perform this action",
  },
  remoteControlNotParticipant: {
    zh: "不是该远程控制会话的参与方",
    en: "You are not a participant of this remote control session",
  },
  remoteControlAlreadyProcessed: {
    zh: "远程控制请求已处理",
    en: "Remote control request already processed",
  },
  remoteControlSessionExpired: {
    zh: "远程控制会话已过期",
    en: "Remote control session has expired",
  },
  remoteControlCannotSelf: {
    zh: "不能向自己发起远程控制",
    en: "You cannot initiate remote control on yourself",
  },
  remoteControlTargetOffline: {
    zh: "目标用户不在线",
    en: "Target user is offline",
  },
  remoteControlSignalInvalid: {
    zh: "信令消息无效",
    en: "Invalid signaling message",
  },
} as const;

/**
 * 解析请求应使用的语言（与 next-intl cookie/Accept-Language 协商同源）：
 * NEXT_LOCALE cookie 命中 zh/en 直接采用；否则 Accept-Language 含 zh* 用 zh，
 * 含 en* 用 en；再回退默认 zh（SPEC §1 主市场中国大陆）。
 */
export function apiLocale(req: NextRequest): "zh" | "en" {
  const cookie = req.cookies.get("NEXT_LOCALE")?.value;
  if (cookie === "zh" || cookie === "en") return cookie;
  const accept = req.headers.get("accept-language")?.toLowerCase() ?? "";
  if (accept.includes("zh")) return "zh";
  if (accept.includes("en")) return "en";
  return "zh";
}

/** 取指定 key 在请求语言下的 message 文案。 */
export function apiMsg(req: NextRequest, key: ApiMsgKey): string {
  return API_MESSAGES[key][apiLocale(req)];
}

/**
 * 撤销失败原因（`ExecutionRollbackError.reason`）→ 用户可读文案键。
 *
 * 只映射「用户能理解并自行处理」的业务冲突（409）；内部错误/未识别原因返回 null，
 * 由路由回退到原始 error.message，避免把未知原因包装成误导性提示。
 */
const ROLLBACK_REASON_KEYS: Record<string, ApiMsgKey> = {
  not_reversible: "rollbackNotReversible",
  document_changed: "rollbackDocumentChanged",
  task_changed: "rollbackTaskChanged",
  notification_changed: "rollbackNotificationChanged",
  artifact_changed: "rollbackArtifactChanged",
};

/** 撤销失败原因 → API 文案键；未知原因返回 null。 */
export function rollbackReasonMsgKey(reason?: string): ApiMsgKey | null {
  return reason && Object.hasOwn(ROLLBACK_REASON_KEYS, reason)
    ? ROLLBACK_REASON_KEYS[reason]
    : null;
}
