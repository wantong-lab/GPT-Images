# 文生图平台实施与验收计划

本文档给出开发顺序。实际执行和验证记录保存在 `goal-1/`，业务代码只能在对应任务进入进行中后修改。

## 先固定仓库和版本边界

推荐保持 GPT-Images 为主仓库，并增加受控的 New API 集成目录。该目录纳入官方源码的 subtree 快照和本地二开内容，同时保留固定上游元数据、补丁序列和可复现构建文件；不嵌套提交 New API 的 `.git` 目录。

推荐结构：

```text
GPT-Images/
├── src/                         SvelteKit 页面、API 和服务端模块
├── worker/                      独立 Worker 入口
├── migrations/                  文生图 PostgreSQL 迁移
├── integrations/new-api/        官方源码 subtree、二开、构建和契约测试
├── tests/                       单元、集成和端到端测试
├── docs/                        本文档集
└── compose.yaml                 通用本地/标准 Docker 环境
```

New API rc.20 overlay 重放必须校验上游提交为
`6ce7305cd36f16506fb6a2c3c524a5a318539ba7`。官方后续更新通过
`integrations/new-api/update-source.sh` 使用 git subtree 合并，提交不匹配或
冲突时停在本地，不能静默覆盖二开。

## 阶段一：移除视频并建立 Node 服务端基础

交付内容：

- 删除视频页面、组件、store、数据库和价格代码。
- 删除导航中的视频入口和视频文案。
- 从 Cloudflare adapter 切换到 SvelteKit Node adapter。
- 移除浏览器直连 OpenAI 和本地保存 API Key。
- 建立统一 API 错误、请求 ID、日志清洗和环境配置模块。
- 增加服务健康检查和 readiness 检查。
- 移除旧站第三方分析脚本，避免认证应用产生额外数据面。

完成标准：

- 全仓库没有可达的视频生成入口。
- 浏览器 bundle 不包含 OpenAI Key 输入和 `dangerouslyAllowBrowser`。
- 应用在没有 PostgreSQL/Redis 时 readiness 失败，但进程错误可诊断。

## 阶段二：建立独立 PostgreSQL、Redis 和文件存储

交付内容：

- 创建[数据模型](./data-model.md)中的首批迁移。
- 增加数据库连接、迁移命令和事务帮助层。
- 增加 BullMQ 连接、队列名称和协调器。
- 增加安全文件存储接口、原子写入和文件类型检测。
- 建立配额、删除状态和任务状态的数据库约束，为后续业务事务提供基础。

完成标准：

- Redis 数据清空后，PostgreSQL 中的 `queued` 可以重新入队。
- 文件名、路径穿越、伪造 MIME 和超大像素测试全部被拒绝。

## 阶段三：改造 New API 侧边栏和 SSO

New API 后端交付：

- `ImageGenerationPublicUrl` 选项。
- 文生图模块开关读取和状态输出。
- SSO authorize、exchange 和 user verify 接口。
- HMAC 服务认证、nonce 防重放和接口级权限。
- session-only authorize 鉴权、两阶段 state 握手和 Redis fail-closed。
- 文生图模块开关与 Svelte URL 的专用 Root 原子设置接口。
- 独立于浏览器 API 的内部接口限流。
- 首次配对只写服务密钥、候选 probe allowlist、`prepare/commit/status/ack` 持久化协议，以及配对后 `SERVICE_KEY_ROTATION_UNSUPPORTED` 拒绝。
- New API candidate-offer outbox、Svelte 端 HMAC manifest 接收、平台地址变更的 current-manifest 固定和双方候选摘要握手。

New API 前端交付：

- 系统设置中的“文生图”开关。
- 开启后出现的 Svelte 公网地址输入框。
- 侧边栏文生图入口。
- 只对 SUPER_ADMIN 显示和提交相关配置。
- 登出时联动 Svelte 会话清理。

Svelte 交付：

- SSO callback。
- 独立 session、CSRF 和角色授权。
- 5 分钟用户状态重验。
- 独立启动初始化令牌、三个地址候选、五维集成状态、Worker 持久化探测和 promotion 崩溃恢复。
- setup/recovery 的一次令牌交换、短期 Cookie/CSRF、fragment recovery URL、commit 后 setup 410 和严格字段范围。

完成标准：

- 票据只能兑换一次，过期后不可使用。
- 攻击者账户的票据不能注入其他浏览器建立会话。
- URL 被篡改、签名重放、跨服务密钥混用均失败。
- 用户禁用和降权在要求时间内生效。
- `prepare/commit/ack` 任一响应丢失或容器重启后都收敛到同一 revision；配对后密钥写入稳定返回 409。
- New API candidate offer 投递失败后可恢复，且 Svelte 只接受精确 origin、指纹和 manifest 摘要匹配的 offer。

## 阶段四：接入 Token 元数据和动态模型

交付内容：

- New API Token 列表、模型列表和 Worker Key 读取内部接口。
- Svelte Key 下拉框和最后 `token_id` 偏好。
- 管理员模型能力目录。
- Token 模型与能力目录交集逻辑。
- 删除前端硬编码价格。

完成标准：

- 浏览器、Svelte PostgreSQL、Svelte Redis 和日志扫描不到真实 Key。
- 用户不能读取其他用户 Token 元数据或 Key。
- Token 在排队期间被禁用后不会执行上游请求。
- 内部 models 与 New API `/v1/models` 在 fixed/auto group、模型限制和启用渠道上保持一致。

## 阶段五：实现异步生成和编辑

交付内容：

- multipart 任务提交和幂等键。
- 在提交事务中锁定账户并完成并发安全的配额预留。
- generations 与 edits 参数映射。
- 多参考图和 PNG 蒙版。
- Worker 领取、重试、30 分钟超时和 `uncertain`。
- attempt 级请求记录和仅“未转发”标记可重试规则。
- base64/临时 URL 输出处理。
- 状态轮询和任务详情。
- `request_id` 与实际扣费日志关联。
- 从 New API `LOG_DB` 按 consume/refund 汇总 attempt 净扣费。

完成标准：

- 提交接口不等待图片生成。
- 相同幂等请求不会产生两个上游调用。
- 请求发出后的断线不会自动再次计费。
- Worker 重启不会把遗留 `processing` 当成全新任务自动执行。
- Token IP 白名单拒绝不会被 Svelte 绕过。

## 阶段六：实现历史、配额、删除和清理

交付内容：

- 用户历史分页、图片鉴权查看和下载。
- 成功/失败/取消的配额结算与文件删除重试。
- 使用量、临时量、预留量和剩余额度展示。
- 单图删除、整任务删除和取消。
- 输入文件 24 小时清理。
- 管理员保留天数清理。
- 删除失败重试和配额对账任务。

完成标准：

- 任何用户都不能通过改 ID 读取他人任务或图片。
- 文件实际删除前不会释放配额。
- 超额用户保留已有内容，但不能提交新任务。
- `retention_days = 0` 不会触发自动删除。

## 阶段七：实现管理界面和审计

交付内容：

- ADMIN 可用的模型、并发、保留时间和配额界面。
- SUPER_ADMIN 专属的三个 New API 地址及连接测试。
- 单用户配额继承、固定和无限制切换。
- 全站任务元数据查询。
- 管理员图片排障二次确认和审计。
- 所有设置字段的服务端角色校验。

完成标准：

- ADMIN 直接调用接口也不能修改 SUPER_ADMIN 字段。
- 设置修改保留旧值、新值、操作者和请求 ID。
- 管理员访问用户图片时必然产生包含原因的审计记录。

## 阶段八：补齐容器、测试和运行手册

交付内容：

- `image-web`、`image-worker` 和迁移任务镜像。
- 独立 PostgreSQL、Redis 和文件卷的通用 Compose。
- New API rc.20 自定义镜像构建。
- 平台首次启动自动生成隔离服务密钥，不要求宿主机 Secret 文件；保留非敏感环境变量示例。
- 启动、升级、回滚、配额对账和故障恢复说明。
- `recovery` profile 下 `restart: "no"` 的显式 one-shot 恢复服务。
- 唯一 `bun run test:acceptance` profile/harness、确定性图片/计费上游和角色/Token/模型种子。
- 不包含 1Panel 面板点击步骤。

完成标准：

- 一条标准 Compose 流程可以从空卷独立启动文生图平台，且不要求 New API、地址、共享网络或宿主机服务密钥文件。
- New API 数据库/Redis 与文生图数据库/Redis 使用不同凭据和网络。
- 文生图平台和 New API 保留各自 Compose 网络；Web/Worker 通过配置的 IP/端口访问 New API，并执行地址安全与 HMAC 探测。Docker IP 变化时通过集成配置草稿或 `image-recovery` 手动更新。
- 普通 Compose 启动不会创建恢复容器或令牌；显式 recovery profile 只执行一次。
- `bun run test:acceptance` 从空卷构建固定 rc.20 并通过完整浏览器工作流。

## 按风险建立自动化测试

### 单元测试

- URL 规范化和 SSRF 阻止。
- HMAC 规范化、时间窗口和 nonce 重放。
- promotion revision/digest/TTL、幂等 receipt 和密钥替换拒绝。
- 图片参数 schema 和模型能力交集。
- 文件签名、尺寸和像素限制。
- 错误分类和日志脱敏。
- 配额计算和保留时间计算。

### PostgreSQL/Redis 集成测试

- 并发任务预留和用户队列限制。
- 幂等键竞争。
- Worker 原子领取和状态条件更新。
- availability epoch、claim/transport 竞态、非预算 `not_forwarded` 和 queue-wakeup outbox。
- 过期 `processing` 按 dispatch fence 回队或进入 `uncertain`，不得一律把未发送任务标为不确定。
- Redis 丢失后的重新投递。
- 删除重试和配额结算。
- session 滑动续期和撤销。

### New API 契约测试

- rc.20 补丁可以构建。
- SSO 票据一次性和 60 秒过期。
- 服务密钥权限隔离。
- Token 所有权和 Key 不泄露。
- 角色值与 New API 常量一致。
- 侧边栏选项保存后可以正确读取。
- 候选身份不能访问正常接口，`prepare/commit/ack` 可恢复且 revision mismatch fail closed。
- candidate offer、key freeze/high-water、setup/recovery token/session/CSRF/replay 和 model readiness TTL 的负向契约。

### 浏览器端到端测试

- New API 到 Svelte 的完整 SSO。
- 公网入口探测不冒充完整 SSO；真实 state/一次性 ticket/fresh verify 由浏览器覆盖。
- 初始化、候选 offer、key bundle 一次 view、recovery fragment token、模型 preview/apply/readiness 各自的授权和错误状态。
- Key 选择、模型刷新、提交和轮询。
- 文生图、参考图编辑和蒙版编辑。
- 配额不足、队列已满、Key 失效和上游拒绝。
- 用户历史、下载、删除和取消。
- ADMIN/SUPER_ADMIN 页面和接口权限。
- 桌面和移动端没有遮挡、溢出或文本截断。

### 故障注入测试

- Worker 在请求前、请求后和文件提交阶段退出。
- New API 响应 429、502、503、超时和断线。
- PostgreSQL 暂时不可用。
- Redis 清空或重启。
- 文件卷只读、空间不足和删除失败。
- promotion 各阶段和 availability claim/dispatch 各阶段退出后可恢复。

## 在发布前执行安全审查

发布门槛：

- 对浏览器 bundle、日志、数据库和 Redis 做 Key 泄漏扫描。
- 对所有对象级接口执行越权测试。
- 对管理员字段执行服务端角色测试。
- 对 URL 配置执行 DNS rebinding、重定向和元数据地址测试。
- 对上传执行路径穿越、伪造 MIME、解压炸弹和超大请求测试。
- 对任务提交执行重放、重复点击和并发竞争测试。
- 验证 Cookie、CSRF、CSP、Referrer-Policy 和下载响应头。

## 使用可回滚但不破坏数据的发布方式

- 发布前运行只向前的数据库迁移。
- 新旧 Worker 不能同时处理不兼容的 payload；队列 payload 必须版本化。
- 应用回滚不自动删除新表或新列。
- New API 自定义镜像保留上一个可运行版本。
- 出现计费风险时优先设置 `generation_service_paused = true`，保留历史和管理功能。
- 回滚后仍能查看任务和图片，不能因版本切换清理用户文件。

## 延后而不是伪实现部署和备份

首期不创建无实际执行能力的备份设置页面，也不把 1Panel 特定路径写进应用。后续确定备份提供方或 1Panel 编排时，应在不改变本架构隔离、密钥和网络边界的前提下增加独立文档。
