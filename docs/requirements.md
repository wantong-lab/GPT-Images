# 文生图平台需求规格

- 状态：已确认的开发基线
- 目标版本：首个 New API 集成版本
- New API 基线：`v1.0.0-rc.20` / `6ce7305cd36f16506fb6a2c3c524a5a318539ba7`

## 把 GPT-Images 改造成登录后可用的文生图平台

现有 GPT-Images 是纯前端应用，浏览器保存 API Key 并直接等待上游返回结果。改造后的平台由 New API 提供账户、角色和 API Key，Svelte 服务负责文生图交互、异步任务、历史记录、配额和文件访问。

生成请求不能通过 Cloudflare 公网链路长时间等待。浏览器提交后立即获得任务 ID，Worker 在 VPS 的 Docker 内网调用 New API，完成后由前端轮询短接口展示结果。

## 首期包含这些能力

- 文生图。
- 多参考图编辑。
- PNG 蒙版编辑。
- 尺寸、生成质量、数量、输出格式、压缩率、背景、审核级别和输入保真度等现有图片参数；支持任意尺寸的模型另提供 1K/2K/4K 分辨率档位、常用画面比例和自定义宽高，分辨率不能替代生成质量。
- `/v1/images/generations` 和 `/v1/images/edits` 两类上游请求。
- New API 单点登录、角色同步和退出联动。
- 用户从自己的 New API Key 列表中选择 `token_id`。
- 按 Key 权限动态加载模型。
- 异步任务、历史记录、鉴权图片访问、删除和取消。
- 全局默认配额、单用户覆盖配额和无限制配额。
- 管理员模型目录、保留时间、配额、并发和任务元数据管理。
- SUPER_ADMIN 专属的 New API 公网地址、Web 服务地址、Worker 服务地址和 SSO 安全配置。

## 首期明确不做这些能力

- 视频生成、视频历史、视频价格和视频路由。
- 用户自行输入或在浏览器保存真实 API Key。
- 公开图片链接或匿名分享。
- Svelte 本地注册、密码登录或独立账户体系。
- 自建关键词黑名单、NSFW 模型或人工审核队列。
- 自动删除最旧图片以腾出配额。
- 1Panel 专属编排和反向代理操作说明。
- 异地备份提供方、备份任务和备份设置页面。

## 使用四类地址

| 地址 | 使用方 | 用途 |
| --- | --- | --- |
| New API 公网地址 | 浏览器 | 登录、SSO 发起和用户可见跳转 |
| New API Web 服务地址 | image-web | 兑换票据、同步用户、读取 Token 元数据和模型 |
| New API Worker 服务地址 | image-worker | 读取真实 Key、执行图片请求和查询扣费 |
| Svelte 公网地址 | 浏览器、New API | 文生图页面和 SSO 回调目标 |

地址必须满足以下规则：

- New API 公网地址使用公网 IP 或域名时必须是 HTTPS；目标为私有 IP 或回环地址的测试场景允许 HTTP。
- Web/Worker 服务地址可以通过 HTTP 或 HTTPS 访问 Docker DNS、私有 IP 或回环地址。
- 测试环境允许三个 New API 地址字段都填写同一个 IP；正式环境仍分别保存和验证三个字段，不能因值相同而合并。
- Web/Worker 服务地址不能指向云主机元数据地址，不能自动跟随重定向；解析到公网地址或 Cloudflare 时验证失败。
- 文生图平台和 New API 可以保留各自独立的 Compose 网络，不要求共享 Docker 网络。Web/Worker 只要能通过配置的 IP/端口访问 New API 并通过连接探测即可。
- 正式环境使用 New API 域名作为公网地址，使用可配置的 Docker IP 作为 Web/Worker 服务地址。New API 重建导致 Docker IP 变化时由部署者手动更新；若旧地址已造成登录闭锁，则使用 `image-recovery` 恢复令牌进入受限网页修改。
- New API 地址或服务探测失败时，平台进入独立的集成不可用状态：拒绝新任务，并在 Worker 领取和 transport 打开前按同一个持久化 availability epoch 再次门禁。尚未调用上游的排队任务保持 `queued/deferred`；未创建 attempt 或可证明 transport 未打开的 `not_forwarded` 不消耗业务重试。dispatch fence 后的请求继续遵守既有重试和 `uncertain` 规则。恢复事务必须写 durable wake-up outbox，并以 PostgreSQL 周期性全量对账兜底；不得覆盖管理员主动暂停。
- URL 只接受受控的 base URL，不接受用户名、密码、片段或任意查询参数。
- 管理页面提供连接测试。失败的候选地址可以保存为集成配置草稿，但不能覆盖当前有效配置；首次初始化失败时生成服务保持暂停。
- 文生图平台必须允许在三个 New API 地址均未配置时独立启动。首次启动由 `image-web` 自动生成一次性初始化令牌并在容器日志显示，初始化操作者通过受限网页保存草稿。三项探测成功后由 `image-web` 协调 `prepare -> commit -> ack`；每端只保证本地事务原子，跨系统按同一版本幂等恢复并最终一致。首次 commit decision 落库时永久注销初始化令牌/会话并关闭轮换，取得 New API commit receipt 后清理临时密钥副本，双方确认 ACK 后才启用配置。
- 集成未配置且尚无 commit decision 时，首页直接显示初始化令牌登录，验证后在同一网页进入地址和密钥配对；decision 落库后首页只显示不含秘密的对账状态、setup 接口返回 `410` 且重启不得重新签发；ACK 收敛后首页恢复为正常界面。恢复模式不替换首页，只通过 `image-recovery` 日志中的专用链接进入。
- 初始化完成后普通 Web 容器重启不得重新生成初始化令牌。若地址失效造成登录闭锁，部署操作者只能显式运行 `recovery` Compose profile 中配置了 `restart: "no"` 的 `image-recovery` 一次性容器；普通 Compose 启动、重启和 1Panel 重新部署不得创建恢复容器或签发令牌。日志中的恢复 token 必须位于 URL fragment，浏览器只用 POST body 交换一次 15 分钟受限 Cookie/CSRF session；恢复页面仍只能修改和验证三个 New API 地址。
- 初始化完成后的地址修改也必须先进入集成配置草稿。候选地址验证失败时保留当前有效地址和运行状态；验证成功后按版本化提升协议替换本端当前地址。任一侧已 commit 后只能向前恢复，不能单侧回滚或用新候选覆盖。
- 集成配置验证必须同时覆盖公网入口、`image-web` 的 Web HMAC 内网探测和 `image-worker` 的 Worker HMAC 内网探测。公网入口由 New API 到精确 Svelte public origin 的短 HMAC offer 投递，以及 image-web 对 New API URL 策略、TLS、固定 authorize 路径和无会话固定 `401` 或禁跟随安全重定向形状的检查共同证明；不代表完整用户 SSO，真实浏览器 SSO 在配对激活后单独验收。
- 集成生命周期、候选阶段、当前可用性、管理员主动暂停和 break-glass 凭据是五个正交状态维度。候选失败、自动恢复和恢复令牌都不能覆盖当前配置或清除管理员暂停。

## New API 提供入口和身份

New API 的侧边栏模块设置新增“文生图”开关。开启后显示 Svelte 公网地址配置框，菜单点击固定进入 New API 自己的 SSO 授权路由，再由该路由安全跳转到 Svelte。

- 侧边栏配置和 Svelte 公网地址只允许 `SUPER_ADMIN = 100` 修改。
- Svelte 公网地址单独保存为 `ImageGenerationPublicUrl`。
- 文生图平台首次启动时自动生成不同的 Web/Worker 服务密钥。初始化网页只在首次配对期间展示一次性副本；New API 的 SUPER_ADMIN 文生图配置页使用两个只写字段接收，并把明文原子写入 New API 自己专用的持久化 Secret 卷。New API 数据库只保存配置状态、版本和不可逆指纹，任何保存响应或读取接口都不能回显明文。
- 文生图平台必须把两把运行时密钥保存在彼此隔离的持久卷中，并使用第三个临时配对卷向初始化网页提供一次性副本。验证 New API commit receipt 后立即删除并 fsync 临时副本，不等待 ACK；任一正式密钥卷丢失时相关服务必须 fail closed，不得自动生成替代值。
- 模块开关保存到 `SidebarModulesAdmin.chat.image_generation`。
- URL 不能写入 `SidebarModulesAdmin`，因为该结构只承载布尔模块开关。
- 普通用户侧边栏只有在模块开关开启、Svelte 公网地址有效、两把服务密钥已保存、三项配对验证成功且同一 revision 已完成 ACK 后才显示文生图入口。候选、prepared、committed-but-unacknowledged 和恢复状态都不能满足入口门禁；未完成时只有 SUPER_ADMIN 配置页显示待处理状态。
- 配对完成后，ADMIN 和 SUPER_ADMIN 即使模型目录为空也能看到入口并进入模型维护；普通 USER 只有在模型能力目录至少存在一个已启用模型时才显示入口。所有模型停用后只隐藏 USER 入口，不阻断管理员修复。
- 服务密钥候选只允许首次配对。首次配对后 New API 页面不再显示密钥写入控件，任何包含任一密钥字段的 API 请求都返回 `409 SERVICE_KEY_ROTATION_UNSUPPORTED` 且不得修改现状。后续只允许 Svelte URL 和三个 New API 地址进入候选；探测继续使用当前密钥，失败候选不得影响现网。

## 使用独立会话并持续验证用户

- SSO 票据有效期为 60 秒，只能兑换一次。
- 登录使用浏览器 state 绑定。New API 初始授权、Svelte 设置 state Cookie、New API 最终签发票据构成两阶段握手，防止攻击者把自己账户的票据注入其他浏览器。
- New API Redis 是一次性登录请求、票据和防重放 nonce 的硬依赖。Redis 未启用或不可用时，SSO 和内部接口必须 fail closed 并返回 503，不能降级到进程内存。
- Svelte 兑换成功后建立自己的会话，不复用 New API session。
- Cookie 使用 `HttpOnly`、`Secure` 和 `SameSite=Lax`。
- 会话有效期为 8 小时，并采用滑动续期。
- Svelte 至少每 5 分钟向 New API 校验一次用户状态和角色。
- 用户被禁用、删除或降权后，后续受保护操作必须被拒绝。
- New API 退出登录时应联动清除 Svelte 会话；即使联动失败，5 分钟校验仍作为兜底。
- 跨子域退出使用浏览器顶层导航到固定的 Svelte `/auth/logout`，再跳回已配置的 New API 公网 origin；不使用跨域 fetch，也不接受客户端提供的任意返回地址。

## 按最小权限划分角色

角色值沿用 New API：

- `USER = 1`
- `ADMIN = 10`
- `SUPER_ADMIN = 100`

| 能力 | USER | ADMIN | SUPER_ADMIN |
| --- | --- | --- | --- |
| 生成图片和管理自己的历史 | 允许 | 允许 | 允许 |
| 选择自己的 API Key | 允许 | 允许 | 允许 |
| 查看全站任务元数据 | 禁止 | 允许 | 允许 |
| 配置模型目录、并发、保留时间和配额 | 禁止 | 允许 | 允许 |
| 配置单用户配额覆盖 | 禁止 | 允许 | 允许 |
| 修改三个 New API 地址 | 禁止 | 禁止 | 允许 |
| 配置或查看 SSO/服务密钥状态 | 禁止 | 禁止 | 允许 |
| 配置 New API 侧边栏和 Svelte 地址 | 禁止 | 禁止 | 允许 |
| 查看其他用户的图片 | 禁止 | 二次确认并审计 | 二次确认并审计 |

管理员默认只能看到任务元数据。排障查看图片必须填写原因、二次确认，并写入不可省略的审计日志。

Web 与 Worker 服务密钥必须保持不同且权限隔离。New API 只在尚无 current key revision、未达到 prepared/commit 冻结阶段的首次配对中接收新的密钥值；保存响应和所有读取接口只能返回配置状态、revision 及不可逆指纹，不得返回密钥明文。候选 Web 密钥只能调用 candidate offer、Web probe 和配对 `prepare/commit/status/ack`，候选 Worker 密钥只能调用 Worker probe，不能调用正常 SSO、Token、Key、模型、图片或计费接口。

## Svelte 文生图浏览器永远拿不到真实 API Key

- Key 下拉框只显示名称、ID、脱敏值、状态和到期信息。
- 浏览器提交 `token_id`，不提交 Key 字符串。
- Svelte 只保存用户最后选择的 `token_id`。
- 提交任务和 Worker 执行任务时都要重新验证 Key 的归属、状态和有效期。
- Worker 执行前通过受保护的 New API 内部接口临时取得 Key。
- 真实 Key 只能短暂存在于 Worker 内存，不能写入 PostgreSQL、Redis、文件、日志或错误响应。
- Key 失效时任务失败且不重试，也不能自动切换到其他 Key。
- 模型列表由所选 Key 的可用模型和管理员模型能力目录取交集。
- ADMIN 和 SUPER_ADMIN 可以手工新增模型能力记录；新记录默认停用，必须明确配置能力和单张输出预留字节后才能开放。
- 模型能力 V1 保留固定尺寸白名单；只有管理员明确配置 V2 任意尺寸策略的模型才显示分辨率档位、比例和自定义尺寸。浏览器最终提交具体 `WIDTHxHEIGHT`，不向上游发送 `1K`、`2K` 或 `4K` 字符串。
- ADMIN 和 SUPER_ADMIN 可以选择自己的 New API Token 同步上游模型标识；浏览器只提交 `token_id`，真实 Key 不进入文生图平台浏览器或持久化层。
- 同步必须先展示新增、已存在和本次未返回的差异。preview 绑定操作者、Token、source digest、catalog version 和十分钟 TTL；apply 前再次验证归属/状态/摘要并执行版本 CAS。新标识进入待配置区，不能自动启用；同步不能覆盖现有能力，也不能因单个 Token 未返回某模型而自动删除或停用该模型。
- 模型目录每次变更和至少五分钟一次的心跳必须通过 durable outbox 把 `integration_revision + catalog_version + ready + valid_until` HMAC 推送给 New API。普通 USER 入口对缺失、过期或 revision 不匹配的 readiness fail closed；ADMIN/SUPER_ADMIN 入口保持可见以便修复。
- 前端删除硬编码价格表。费用以 New API 实际扣费日志为准，并通过 `request_id` 关联。

这里的边界只约束文生图链路：Svelte 页面及其响应、image-postgres、image-redis、图片文件和文生图日志。New API 仍是 Key 的权威存储，并保留其原生控制台中的创建和查看 Key 能力；本次集成不能把该能力或真实 Key 搬到 Svelte 域。

## 提交任务后立即返回

浏览器提交成功后获得 `202 Accepted` 和唯一 `job_id`。前端轮询任务状态，不保持长连接等待上游生成。

任务状态固定为：

```text
queued | processing | succeeded | failed | uncertain | cancelled
```

限制默认值：

- 每用户最多 1 个执行中任务。
- 每用户最多 3 个排队任务。
- 全站 Worker 并发为 4。
- 全站并发限制必须跨 Worker 副本生效，不能按单进程分别计算。
- 每任务最多生成 10 张图片。
- 单个生成结果最大 100 MiB；整个编码 JSON 响应的聚合 envelope 最大 160 MiB。多图任务仍受该聚合上限约束。
- 管理员可以调整这些限制。
- `n` 超过管理员当前输出上限时返回 422 参数错误，不得返回 503 服务不可用。

提交可靠性要求：

- PostgreSQL 已提交的 `queued` 任务是 durable outbox。Redis/BullMQ 立即投递失败时，首次创建仍返回 202，同请求幂等重放仍返回 200，协调器后续补投。
- 同用户提交使用 PostgreSQL advisory transaction lock，并按账户、配额策略、设置和模型的固定顺序加锁，并发幂等、排队和配额不得超售。
- 缺少单用户配额行表示继承全局默认配额；不表示无限制，也不是服务故障。
- COMMIT 响应丢失且无法确认最终结果时，返回 503 `SUBMISSION_OUTCOME_UNKNOWN`，保留输入文件，并要求使用相同幂等键和完全相同请求重试。其他暂时依赖或策略变化使用 `SUBMISSION_UNAVAILABLE`，不得吞掉可明确归类的业务错误。

重试规则：

- DNS、配置或本地连接失败不能仅凭本地推断自动重试；未获得可信机器 marker 时按明确失败或不确定结果收敛。
- `429`、`502`、`503` 只有在 New API 返回经过契约保护的“请求未转发”机器标记时才可自动重试，最多 2 次；没有该标记时进入 `uncertain`。
- 请求已经发出后发生断线或超时，不自动重试，状态进入 `uncertain`。
- 每个任务最多 3 个领域 attempt；每次 attempt 使用新的 `attempt_id` 和 `img_<UUID v4/v7>` request ID，并由 New API 精确回显。
- 单次内部请求最长等待 30 分钟。
- Worker 重启后恢复 `queued`；遗留 `processing` 按 dispatch fence 判定，无 fence 回队、无 fence provisional attempt 记非预算 `not_forwarded`，只有已提交 fence 转为 `uncertain`。
- 用户手动重试会创建新任务，并提示可能再次计费。
- 上游内容安全拒绝属于业务失败，不进行系统重试。
- 用户 Token 配置的 IP 白名单继续生效。Docker Worker IP 不在白名单时返回稳定错误，不能绕过 New API 的安全限制。

## 长期保存生成结果并执行配额

- 全局默认配额为 5 GiB。
- 支持单用户覆盖默认值，也支持无限制。
- 配额计算已保存结果、尚未清理的输入文件和执行中任务预留空间。
- 每张待生成图片默认预留 50 MiB；模型目录可以覆盖该值。
- 成功后以实际文件字节替换预留值；失败或取消时释放预留值。
- 实际结果超过预留值时仍保存结果，并允许账户暂时超额，但立即禁止新任务。
- 达到配额后不自动删除最旧图片，页面提示用户删除历史图片释放空间。
- 用户界面分别显示已使用、任务预留、临时文件和剩余空间。

管理员可配置生成结果保留天数：

- `0` 表示永久保留。
- `N` 表示定时清理超过 N 天的成功图片。

参考图和蒙版在任务进入终态后保留 24 小时，之后自动删除。孤立上传文件最长保留 24 小时。

## 允许永久删除和尽力取消

- 用户可以删除单张生成图或整个历史任务。
- 删除任务同时清除生成图、提示词、参数和残留输入文件。
- 不提供回收站。
- 文件实际删除成功后才释放存储配额；删除失败由后台继续重试。
- 排队任务可以直接取消并释放预留空间。
- 已向上游发出的任务只能尽力取消，可能仍产生费用；迟到结果不保存。
- 删除审计只保留任务 ID、用户 ID、操作者和时间，不保留图片或提示词。

## 在浏览器和后端同时限制上传

- 每任务最多 10 张参考图，另加 1 张蒙版。
- 单文件最大 10 MiB。
- 单次请求所有文件合计最大 50 MiB。
- 编码后的完整 multipart 最大 52 MiB，adapter-node 设置有限的 `BODY_SIZE_LIMIT=53M`；两层上限不能代替单文件和实际文件合计检查。
- 后端必须流式解析 multipart，限制部件数、头部、JSON 字段和编码后总字节，不得依赖客户端 `Content-Length`。
- 参考图只允许 PNG、JPEG 和 WebP。
- 蒙版必须是 PNG。
- 后端校验文件签名、实际解码格式和尺寸，不能只信任扩展名或 MIME。
- 单文件最多 25MP，避免解压炸弹和异常内存占用。
- SVG、GIF 和伪造图片必须被拒绝。
- 通过签名和完整解码的输入使用随机最终存储键，在 PostgreSQL admission 前写入。任何明确失败必须尽力删除本次新文件；孤儿对账作为删除失败和进程中断的最终兜底。
- 上传文件名命中 Key、Bearer 或其他凭据特征时必须改用通用名，真实原值不得进入 PostgreSQL、Redis 或日志。
- `prompt` 命中 Key、Bearer、连接凭据或其他凭据特征时必须拒绝提交，不能将疑似真实凭据写入任务表。

## 依赖上游执行内容审核

首期由 New API 实际对接的上游执行内容安全审核。Svelte 负责非法文件拦截、错误归类和审计，不自建审核模型或关键词规则。

上游安全拒绝应显示为明确的服务政策提示。日志只记录 `request_id`、用户、时间和结果分类，不记录真实 Key 或未经清洗的上游响应。

## 通过用户场景验收

首期至少通过以下场景：

1. 登录 New API 的普通用户点击“文生图”，一次性进入 Svelte，刷新页面仍保持会话。
2. 未登录、禁用、删除或票据已使用的用户不能建立 Svelte 会话。
3. 普通用户看不到管理设置，也不能通过接口读取或修改管理员字段。
4. SUPER_ADMIN 可以配置并测试三个 New API 地址；ADMIN 不能修改这些地址。
5. Svelte 域只返回当前用户的 Key 元数据；Svelte 浏览器响应、image-postgres、image-redis 和文生图日志中都没有真实 Key。New API 原生密钥管理控制台及其权威数据库不属于此扫描边界。
6. 文生图和多参考图编辑都在提交后立即返回任务 ID，并能在任务完成后显示图片。
7. Cloudflare 公网请求不承担 30 分钟的上游等待。
8. 并发、队列和单任务数量限制在并发请求下仍然成立。
9. 配额达到或超过上限后拒绝新任务，不删除历史结果。
10. 用户不能访问其他用户的任务和图片；管理员排障访问会生成审计记录。
11. Worker 超时、重启、Redis 重启和上游断线不会导致静默重复计费。
12. 删除和输入文件清理正确释放文件与配额，失败时可以恢复执行。
13. 文生图平台在 New API 未启动、无地址、无共享网络和无宿主机密钥文件时可以从空卷健康启动，并从网页完成首次配对。
14. `prepare`、`commit` 和 `ack` 任一响应丢失或任一容器重启后，双方都按同一 revision 恢复；不存在两套当前配置或重复 Secret 写入。
15. 配对后提交任一服务密钥字段稳定返回 `409 SERVICE_KEY_ROTATION_UNSUPPORTED`，现有登录、侧边栏和任务不受影响。
16. availability 在 Worker 领取前、领取后 transport 前、dispatch fence 后变化时，分别满足零 attempt、非预算 `not_forwarded` 回队和既有 `uncertain` 边界。
17. 普通 Compose 启动和重启不创建恢复令牌；显式 recovery profile 只签发一个可用令牌并拒绝重放。
18. 公网入口探测与真实浏览器 SSO 分开验收，不能用服务端连通性探测代替 state、票据和 fresh verify 流程。
19. New API 保存候选后通过 durable outbox 向精确 Svelte origin 投递不含密钥的 HMAC offer；重复投递幂等，错误 origin/摘要/版本 fail closed。
20. 初始化令牌和恢复令牌只能一次交换各自受限 Cookie/CSRF session；setup bundle 每 epoch 只可查看一次，commit decision 后 setup 统一 410，恢复 token 不进入 URL query、日志或 Referer。
21. 模型 preview/apply 绑定管理员、Token、source digest、catalog version 和 TTL；New API USER 入口在 readiness 推送缺失、过期或 revision 不匹配时隐藏，管理员入口继续可用。

唯一主验收入口为 `bun run test:acceptance`。该命令必须从空测试卷构建固定 `v1.0.0-rc.20` overlay，启动 New API 自己的数据库/Redis和文生图平台独立的 PostgreSQL/Redis/Secret/图片卷，并同时启动确定性图片上游、确定性计费、USER/ADMIN/SUPER_ADMIN、Token/模型种子和 Playwright 驱动。命令不得依赖 Cloudflare、公共 DNS、预先存在的 Docker 网络、宿主机服务密钥文件或已运行的 New API；失败时保留已脱敏证据，清理范围只能是本次唯一 Compose project。
