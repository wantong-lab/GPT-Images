# Goal 1 任务清单

状态值：`pending`、`in_progress`、`completed`。

## 执行纪律

- 每次只有一个根任务处于 `in_progress`。
- 每个任务完成前必须验证其完成标准，并检查是否有遗漏或回归。
- 每个实现任务完成后创建独立 Git commit，并在“执行记录”中写入摘要和验证结果。
- 每三个实现任务后执行一次大型 debug 循环。
- 不回滚用户或其他团队成员的无关改动。

## 任务

| ID | 状态 | 任务 | 独立验证 | 执行记录 |
| --- | --- | --- | --- | --- |
| T01 | completed | 固化文档基线、Goal 文件、开发分支、团队边界和工具链 | 文档链接/格式检查；工作树范围确认；基线 commit | 创建 `codex/new-api-image-platform`；组建后端、New API、前端/QA 三名负责人并完成只读审计；修正 SSO state/bootstrap、Redis fail-closed、attempt/净扣费、全局并发等契约；`bun run check` 0 错误，基线 build 成功；文档链接、围栏和空白检查通过。 |
| T02 | completed | 删除视频与浏览器 Key，切换 SvelteKit Node，并建立应用壳、错误和健康检查 | `rg` 无视频/API Key 可达代码；check/build；健康接口测试 | 删除视频、浏览器 OpenAI/Key、IndexedDB/OPFS 可达实现和 Cloudflare adapter；切换 adapter-node，建立明确禁用的工作台壳、request ID、安全头、结构化错误、递归日志脱敏及 live/ready 探针；用 Bun 1.3.13 重建锁文件并通过 frozen install、`svelte-check` 0 错误/0 警告、13 个单测、Node 生产构建；实际运行验证 live=200、ready=503、首页=200 且安全头/request ID 正确；残留和凭据扫描通过。 |
| T03 | completed | 建立 PostgreSQL 迁移、数据访问层、Redis/BullMQ 和安全文件存储 | 迁移测试；Redis/DB 连接测试；文件安全单测 | 建立 PostgreSQL 17 forward-only checksum/advisory-lock 迁移、事务/健康/queued 查询层和严格业务约束；建立最小 BullMQ payload、脱敏错误处理、终态保留与 PostgreSQL keyset 全量恢复协调器；建立 `0700` 预置卷、安全相对键、原子 no-clobber 写入、鉴权流读取、完整像素解码和输入/输出资源上限；readiness 接入 DB/Redis/文件卷并对漏挂 fail-closed。Bun 1.3.13 下 `svelte-check` 0/0、79 个单元测试、fresh PostgreSQL 17 + Redis 7.4 集成测试 14/14、裸 Node 生产构建和运行时探针通过；DB/Redis/日志/client build 凭据扫描无泄漏，依赖暂停时 ready=503、恢复后=200。 |
| T04 | completed | 大型 Debug 循环 1：基础层、依赖、构建和安全扫描 | 全量 check/test/build；依赖审计；代码审查 | 完成三路只读审计并修复依赖漏洞与缺失 lint、公开 client sourcemap、缺失 CSP、探针配置分裂、空 schema/空迁移误报成功、存储根失败后不可恢复及目录 fsync 吞真实 I/O 错误；校准 README/.env。Bun 1.3.13 frozen install、ESLint、全量 audit `{}`、0 个未信任脚本、`svelte-check` 0/0、91 个单测、fresh PostgreSQL 17 + Redis 7.4 集成 15/15、生产 build 均通过；Node 22.12 实测 ready 200，依赖暂停 503、恢复 200、漏挂卷 503，严格 hash CSP 生效且 client map 404，凭据与危险 sink 扫描无泄漏。 |
| T05 | completed | 实现 Svelte session、CSRF、角色授权、HMAC 客户端和 URL 安全校验 | 会话/降权/CSRF/HMAC/SSRF 单元与集成测试 | 建立随机 opaque Session、PostgreSQL SHA-256 摘要、8 小时滑动续期、5 分钟 New API 复验、禁用撤销、降权同步和暂时故障 503 保留会话；实现精确 Origin + CSRF、USER/ADMIN/SUPER_ADMIN 守卫、两阶段 SSO/独立退出/`me` 路由和 health 身份旁路；实现双 Secret endpoint 白名单、canonical HMAC、每请求安全文件读取、严格 URL、全量私网 DNS 校验、连接 IP 固定、Host/SNI 保留、禁重定向、超时与响应上限。Bun 1.3.13 下 ESLint、`svelte-check` 0/0、163 个单元测试、fresh PostgreSQL 17 + Redis 7.4 integration 22/22、生产 build、audit `{}`/untrusted 0 均通过；Node 22.12 实测 live=200、匿名 me=401、身份未配置 me=503，client bundle/Session DB/日志凭据扫描无泄漏。 |
| T06 | completed | 实现 New API rc.20 后端 overlay：选项、SSO、用户、Token、模型、Key 和日志接口 | Go 测试；HMAC/票据/权限契约测试；固定 commit 校验 | 基于固定 `v1.0.0-rc.20` commit `6ce7305cd36f16506fb6a2c3c524a5a318539ba7` 建立可复现 overlay：SUPER_ADMIN=100 选项和 HTTPS Svelte URL、Redis 一次性 SSO、双 HMAC 服务密钥、Redis nonce/独立限流、web/worker 路径隔离、用户复验、Token 脱敏元数据/Worker Key、模型能力交集、LOG_DB 净扣费查询、直接 RemoteAddr IP 白名单和跨平台密钥文件权限检查；同步 Svelte `prepare` state 契约，并修复错误 state 不得销毁有效 SSO ticket 的原子消费边界；权限契约明确 ADMIN 返回 `success:false` 且不泄漏配置。`gofmt`、普通 Go 测试、`-race` TestImage、`go vet` 均通过；Svelte 单测 163/163 通过；洁净 rc.20 clone 的 `apply.sh` 通过固定 commit、白名单、`git apply --check --index` 和 result tree `b9a87369ec84cac9979b82588c7639422bb00500` 校验；`verify.sh` 在缺少 `IMAGE_TEST_REDIS_ADDR` 时按设计以退出码 2 拒绝跳过 Redis 契约测试。 |
| T07 | completed | 实现 New API rc.20 前端 overlay：侧边栏、系统设置、SUPER_ADMIN 可见性和登出联动 | typecheck/build；选项序列化测试；角色 UI 测试 | default/classic 两套前端新增固定 `/api/image-sso/authorize` 文生图入口、顶层外链导航、SUPER_ADMIN 专属原子设置、启用后 URL 输入、通用侧边栏隐藏专用开关、command palette 同步过滤，以及退出/删号联动 Svelte logout；补齐通用 option 对专用 URL/开关的服务端隔离与并发保护，恶意 logout 查询也先清 session 再返回 400。独立审查发现并修复损坏字符串 `"false"` 导致 classic/default fail-open，角色仅接受 `1/10/100`、配置精确 `100`；新增可复用 payload/缓存序列化策略和标准 `bun run test` 入口。固定 Bun 容器中 default `build:check`（typecheck+build）和 classic build 通过，overlay 定向 oxlint/ESLint 0，default 37/37、classic 3/3 测试通过；rc.20 上游全仓 lint/format 基线本身不干净，未混入 500+ 无关修复。Go 普通测试、定向 race、vet 均通过；最终 44 文件 overlay 在洁净 clone 重放成功，result tree `2a6359876b367d15524032d2b1487d0148f3fe9f`。 |
| T08 | completed | 大型 Debug 循环 2：跨系统身份、Token 和 New API 构建 | SSO/Token 端到端契约；Key 泄漏扫描；双端构建 | 完成跨系统安全与并发审查：SSO 增加 fresh verify、`auth_version` CAS、binding SHA-256 tombstone、单调会话时间和降权后重读；New API 使用独立随机 ticket、Cookie binding reference、9 小时 Redis binding、严格 web/worker 双密钥与 Key 审计复验；Token 元数据、公共错误和日志统一 fail-closed 脱敏。Bun 1.3.13 下 check 0/0、lint、278 个单测、35 个 PostgreSQL/Redis 集成测试及 adapter-node build 通过；New API 四包 Go、Redis 契约、race、vet、gofmt、default 40/40、classic 8/8 及两套生产构建通过。50 文件 overlay 在洁净 rc.20 clone 通过 `apply.sh`/`verify.sh`，result tree `7603c803687a53323d36c4151d35d1b356ea3cc1`；Svelte/New API client bundle、image-postgres、两套 Redis 和日志扫描无文生图 raw Key。 |
| T09 | completed | 实现上传验证、幂等任务提交、队列限制和配额预留 | 恶意文件、参数组合、并发幂等和配额集成测试 | 建立 52 MiB 流式 multipart、单文件/总文件/部件/字段限制、magic 与 Sharp 解码格式一致性、凭据 prompt 拒绝及敏感文件名通用化；实现规范 fingerprint、用户 advisory lock、幂等/队列/动态输出上限/配额预留事务、输入数据库不变量、COMMIT unknown 保留语义和 PostgreSQL queued durable outbox，Redis 投递失败仍按创建/重放成功返回；修复 session `created_at` 使用注入时钟的日期漂移回归。Bun 1.3.13 下 `svelte-check` 0/0、ESLint、393 个单测、fresh PostgreSQL 17 + Redis 7.4 integration 70/70、adapter-node 生产 build、audit `{}`/untrusted 0 均通过；client bundle、PostgreSQL、Redis、日志断言和文件名凭据扫描无 raw Key。 |
| T10 | completed | 实现 Worker generations/edits、多参考图、蒙版、重试、uncertain、扣费关联和 queued outbox 启动/周期恢复 | mock 上游故障矩阵；Worker 重启/断线测试；Redis 丢失后 PostgreSQL queued 补投；结果校验 | 完成 Worker 原子领取、租约心跳、dispatch fence、最多 3 次领域 attempt、`not_forwarded` 受控重试、断线/超时 `uncertain`、过期 processing 恢复、generations/edits 多参考图与 PNG mask、base64/URL 结果校验、100 MiB 单对象和 160 MiB JSON envelope 限制、真实 Key 内存生命周期、结果落盘与配额结算、pending billing 同步，以及 Redis durable outbox 协调器。Bun 1.3.13 单测 491/491；fresh PostgreSQL 17 + Redis 7.4 集成 86/86；svelte-check 0/0、ESLint、Svelte/Worker build、`bun audit` 0 和 untrusted 0；New API 最新 completion snapshot/outbox/退款错误硬化后 Go 定向普通测试、Image race、gofmt 通过，独立 overlay clone 重放结果树 `339cba32aa277dfb6a3d850784c24ba46092819f`，无 Redis 时 `verify.sh` 明确退出 2。 |
| T11 | completed | 实现历史、鉴权图片、配额展示、取消、删除、保留、清理协调器和孤儿文件对账 | 对象级授权；删除结算；24 小时/保留时间；删除失败与进程中断孤儿收敛测试 | 完成所有者限定的历史分页/详情、鉴权图片流、ETag/下载、排队/处理中取消、单图/整任务两阶段永久删除及物理删除后配额结算；建立 24 小时输入/孤儿文件、结果保留、失败退避、公平清理、持久 maintenance cursor、UUID keyset 配额对账和重启续扫；手动重试创建独立任务/文件并以 lineage 幂等、动态 Token/模型/配额复验、单用户 1/全局 2 的持久输入读租约保护复制，COMMIT unknown 与删除竞态均可恢复；管理员一次性图片排障许可和审计作为 T13 后端前置提前交付，管理 UI 仍留 T13，架构/数据模型总文档同步留 T19。补齐 `retention_days=0` 永久保留及既有 `0006` 向 `0007-0009` 升级的直接回归。Bun 1.3.13 下 `svelte-check` 0/0、ESLint、58 files/628 单元测试、fresh PostgreSQL 17 + Redis 7.4 integration 12 files/125 tests、adapter-node/Worker build、audit `{}`/untrusted 0 和 `git diff --check` 均通过；client bundle、PostgreSQL、Redis 与日志扫描无文生图 raw Key。 |
| T12 | completed | 大型 Debug 循环 3：任务状态、计费风险、Redis 恢复和文件一致性 | 故障注入；DB/Redis/文件对账；全量测试 | 完成 PostgreSQL 微秒级 queued/recovery 游标、数据库 `clock_timestamp()` 执行/计费租约、阻塞后 lease 复验、`retention_days` 上限 36500 及迁移 `0010`、空 job/user 目录安全回收；补齐 101 条同微秒 queued 跨页恢复、过期租约、计费 lease、空目录、文件与迁移边界测试。New API patch3 基于 rc.20 + 0001/0002 真实基线重新生成，补入 T10/T12 全部实现与测试文件；洁净 rc.20 `apply.sh` 结果树 `8dccfb3787cc7720a78d4815278a4a5fa7d72454`，独立 Redis 下 `verify.sh` 普通 Go、`TestImage` race、vet 全通过。Svelte `svelte-check` 0/0、ESLint、635 个单测、非 Worker 集成 11 files/128 tests、独立 Worker 集成 2/2、Web/Worker 生产构建均通过；临时 PostgreSQL/Redis 容器和历史 T12 调试容器已清理，保留约定中的长期容器。 |
| T13 | completed | 实现用户生成界面与 ADMIN/SUPER_ADMIN 管理界面和审计访问 | 组件测试；字段级接口权限；首次配额覆盖使用提交同域用户锁的并发测试；操作审计验证 | 完成生成/编辑工作台、Token 元数据下拉、动态模型能力约束、PNG 蒙版、多参考图、异步轮询、历史详情/取消/重试/删除、配额使用/预留/临时/剩余展示；完成 `/admin` 控制台、运行策略、保留天数、模型能力、用户配额继承/固定/无限制、SUPER_ADMIN 专属 New API 公网/内网地址和 SSO 状态；设置/模型/配额后端按字段角色校验、同用户 advisory lock 和 audit_logs。`svelte-check` 0/0、ESLint、644 个单元测试、Web build 通过。 |
| T14 | in_progress | 提供 Docker 镜像、通用 Compose、迁移命令、Secret 示例和运行手册 | Compose config；镜像构建；网络/卷隔离检查 | 已完成多阶段 `Dockerfile`、独立 PostgreSQL/Redis/文件卷 Compose、外部 `new-api-private` 网络和 README/Secret 说明；现场验证 Web `live/ready`=200、PostgreSQL/Redis healthy、Worker 新镜像构建成功并记录启动根因。当前未完成：真实 New API 容器尚未加入 `new-api-private`，示例 Secret 文件未在工作树创建，无法宣称完整端到端启动。 |
| T15 | pending | 补齐单元、集成、New API 契约和故障注入测试 | 覆盖需求矩阵；无跳过关键测试；重复运行稳定 | 待填写 |
| T16 | pending | 大型 Debug 循环 4：容器化全栈、权限、上传和依赖安全 | 干净环境启动；全量测试；依赖/密钥/权限审查 | 待填写 |
| T17 | pending | 完成 Playwright 用户流程、桌面/移动端视觉和可访问性验收 | 截图、像素非空、无重叠、键盘和错误状态测试 | 待填写 |
| T18 | pending | 执行安全与可靠性专项审计并修复发现 | SSRF/CSRF/IDOR/Key/重复计费/资源耗尽审计 | 待填写 |
| T19 | pending | 执行逐条需求完成审计，更新 README、运行和升级文档 | 需求到证据映射无缺项；文档与实现一致 | 待填写 |
| T20 | pending | 最终大型 Debug 循环和发布验收 | 全仓库构建/测试/E2E/容器/安全检查全部通过 | 待填写 |

## 最终完成条件

- T01-T20 全部为 `completed`，且每个任务有执行记录和验证证据。
- `docs/requirements.md` 中 12 个验收场景全部有直接测试或运行证据。
- New API 自定义镜像严格基于指定 commit，并可重复构建。
- 浏览器、日志、PostgreSQL 和 Redis 中没有真实 API Key。
- 用户、ADMIN 和 SUPER_ADMIN 的接口与页面权限均通过负向测试。
- 标准 Docker 环境可以从空卷启动并完成迁移、SSO mock、任务和文件流程。
