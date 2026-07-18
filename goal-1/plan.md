# Goal 1 开发计划

## 目标

基于 `docs/` 中已经确认的需求、架构、接口、数据模型和决策，将当前纯前端 GPT-Images 改造成可与 QuantumNous/new-api `v1.0.0-rc.20` 集成的完整文生图平台，并通过需求级验收。

## 当前上下文

- 当前应用是 SvelteKit 纯前端，使用 Cloudflare adapter、浏览器 API Key 和 IndexedDB。
- 视频能力仍存在，必须完全删除。
- New API 基线固定为 tag `v1.0.0-rc.20`、commit `6ce7305cd36f16506fb6a2c3c524a5a318539ba7`。
- New API 参考源码位于临时只读工作目录，最终仓库使用可复现的固定版本 overlay/patch 构建，不嵌套另一个 Git 仓库。
- `docs/` 和根 README 文档入口已经创建，但尚未提交。
- 首期不包含 1Panel 专属配置和异地备份实现。
- 仓库只有 `bun.lock`，包管理器固定为 Bun；`package.json` 目标版本为 Bun 1.3.13。
- 本机 Bun 1.1.38、Node 22.4.1 低于项目目标工具链，依赖更新和正式发布验证使用固定版本容器；本机构建只作为迁移前基线证据。
- 独立部署规格只保存在 `.scratch/standalone-image-platform-integration/spec.md`，明确禁止创建或更新任何上游 Issue。
- 当前部署基线已改为：平台先独立启动并生成初始化令牌/隔离服务密钥；New API 通过 durable candidate offer 与 `prepare -> commit -> ack` 配对。此前外部共享网络、bootstrap URL 和宿主机密钥文件仅是历史实现证据，不是目标契约。

## 开发团队

| 角色 | 责任 |
| --- | --- |
| 主代理 / 技术负责人 | Goal 纪律、架构一致性、依赖、集成、提交、最终验收 |
| Svelte 后端负责人 | PostgreSQL、Redis/BullMQ、会话、配额、文件、Worker 和服务端测试 |
| New API 集成负责人 | rc.20 Go/React overlay、SSO、Token 内部接口、侧边栏和契约测试 |
| 前端与质量负责人 | 视频移除、用户工作流、管理界面、Playwright、响应式和可访问性 |

团队成员在共享工作树中按明确目录边界工作。每个根任务只有一个进行中状态；需要并行研究时允许只读分析，需要并行实现时必须由主代理指定互不重叠的文件所有权，并在该根任务结束前统一验证。

## 必须满足的需求

1. 删除全部视频能力和浏览器真实 Key 输入。
2. SvelteKit 使用 Node 后端，拥有独立 PostgreSQL、Redis、文件卷和 Worker。
3. New API 与文生图系统不共享数据库、Redis、session 或文件卷。
4. 完成 60 秒一次性 SSO、8 小时滑动会话、5 分钟用户状态复验和角色降权。
5. 浏览器只接触 Token 元数据和 `token_id`；真实 Key 只短暂存在 Worker 内存。
6. 完成 generations、edits、多参考图、PNG 蒙版和现有图片高级参数。
7. 提交返回 `202 + job_id`，支持完整状态机、受控重试、`uncertain` 和恢复。
8. 完成默认 5 GiB 配额、用户覆盖/无限制、预留/结算、超额阻断和使用量展示。
9. 完成历史、鉴权图片、单图/任务删除、取消、24 小时输入清理和保留时间。
10. 完成 USER/ADMIN/SUPER_ADMIN 字段级授权、管理设置和图片排障审计。
11. 完成 New API rc.20 侧边栏、Svelte URL、SSO 和内部 Token/日志接口改造。
12. 提供通用 Docker/Compose、迁移、运行手册和可复现 New API 自定义镜像。
13. 完成单元、集成、契约、故障注入、浏览器 E2E、视觉和安全验收。

## 执行方案

### 基础层

- 固定 Bun 锁文件，切换 adapter-node，建立服务器配置、错误、日志、健康检查和测试框架。
- 删除视频与浏览器 OpenAI 调用，保留图片参数和交互能力。
- 创建 PostgreSQL 迁移、数据访问层、Redis/BullMQ 和安全文件存储。

### 身份与 New API 集成

- 在 Svelte 中建立独立 session、CSRF、角色授权、HMAC 客户端和 URL 安全校验。
- 在 New API overlay 中实现 sidebar option、authorize、ticket exchange、用户校验、Token 元数据/模型/Key 和扣费日志接口。
- 使用两把服务密钥区分 Web 与 Worker 权限。

### 任务与存储

- 在提交事务中完成参数/上传/Token/模型校验、幂等、队列限制和配额预留。
- Worker 执行上游请求、分类失败、持久化结果、结算配额和关联扣费。
- PostgreSQL 为权威状态，Redis 丢失后由协调器恢复 queued，不自动重试 uncertain。

### 产品界面与管理

- 用户界面覆盖 Key 选择、动态模型、生成/编辑、轮询、历史、配额、取消和删除。
- 管理界面覆盖模型能力、全局/用户配额、保留时间、并发和任务元数据。
- New API 公网/内网地址只对 SUPER_ADMIN 显示和生效。

### 交付与验收

- 提供标准 Docker Compose，不写入 1Panel 专属步骤。
- 用真实 PostgreSQL/Redis 集成测试和 mock New API 覆盖状态、并发和故障。
- 用 Playwright 检查桌面/移动端布局、关键用户流程和 canvas/image 非空结果。
- 最终逐条映射 `docs/requirements.md` 的 12 个验收场景和本计划的 13 项要求。

## 主要风险

| 风险 | 控制方式 |
| --- | --- |
| API Key 泄漏 | 接口分权、no-store、日志脱敏、bundle/DB/Redis 扫描 |
| 重复计费 | 幂等键、请求发送边界、uncertain 状态、禁止危险自动重试 |
| 并发超额 | PostgreSQL 行锁、条件状态更新、真实集成测试 |
| Redis 丢失任务 | PostgreSQL 权威状态和协调器重投 |
| 文件/数据库不一致 | 临时写入、原子重命名、pending delete 和对账 |
| SSRF | URL schema、DNS/IP 校验、禁重定向、精确 origin |
| New API 版本漂移 | 固定 commit，构建前校验，overlay 契约测试 |
| 共享工作树冲突 | 目录所有权、一次一个根任务、每轮集成检查 |
| SSO 首次配置闭环 | 独立初始化令牌、候选 offer、版本化 `prepare -> commit -> ack`、受限 setup/recovery 会话和崩溃对账 |
| New API Redis 缺失 | 集成路由 fail closed，不降级到进程内票据或 nonce |
| 多次 attempt 计费不清 | attempt 独立 request_id，consume/refund 按 LOG_DB 汇总净值 |

## 验证方式

- `bun run check`、`bun run lint`、`bun run test`、`bun run build`。
- PostgreSQL/Redis 集成测试和迁移往返验证。
- New API Go 测试、前端 typecheck/build 和 overlay commit 校验。
- Docker Compose config、镜像构建、健康检查和服务隔离检查。
- `bun run test:acceptance` 从空卷构建固定 rc.20、两套独立数据库/Redis、确定性上游/计费和 Playwright 全流程。
- Playwright 桌面/移动端截图和关键用户流程。
- 关键安全扫描：Key、Authorization、内部路径、越权、CSRF、SSRF 和上传恶意样本。

## 回滚方案

- 每个实现任务独立提交，出现回归时按提交回退，不重写历史。
- 数据库只使用向前迁移；应用回滚不删除表、列或用户文件。
- 队列 payload 带版本，避免新旧 Worker 误读。
- New API 自定义镜像固定版本并保留上一可运行构建。
- 计费风险优先暂停生成服务，保留历史和管理功能。
- 不执行 `git reset --hard`、`git clean` 或未经确认的文件清理。
