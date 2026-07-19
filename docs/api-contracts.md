# 文生图平台接口契约

这份契约定义首期实现的行为基线。路径可以在实现前统一调整一次，但身份边界、响应内容和错误语义不能被弱化。

## 所有 Svelte API 使用统一响应规则

成功响应直接返回资源对象。失败响应统一为：

```json
{
  "error": {
    "code": "QUOTA_EXCEEDED",
    "message": "存储空间不足，请删除历史图片后重试。",
    "request_id": "req_01...",
    "details": {}
  }
}
```

规则：

- `message` 可以显示给用户，不能包含真实 Key、内部 URL、文件路径或上游原始响应。
- `request_id` 用于关联 Svelte 日志、任务和 New API 扣费日志。
- `details` 只放经过白名单筛选的字段。
- 所有包含用户或 Token 信息的响应使用 `Cache-Control: no-store`。
- 状态变更接口校验精确 `Origin` 和 CSRF token。

常用状态码：

| 状态码 | 含义 |
| --- | --- |
| 200 | 查询或更新成功 |
| 202 | 异步任务已持久化并等待执行 |
| 204 | 删除或退出成功，无响应体 |
| 400 | 参数或文件不合法 |
| 401 | 未登录、会话失效或服务签名无效 |
| 403 | 角色或资源所有权不允许 |
| 404 | 资源不存在，或为防枚举而隐藏资源存在性 |
| 409 | 幂等键冲突、非法状态转换或并发限制冲突 |
| 413 | 单文件或请求总大小超限 |
| 422 | 参数组合不受所选模型支持 |
| 429 | 用户排队/执行限制或全站限流 |
| 503 | New API 配置无效、连接测试失败或生成服务暂停 |

## New API 浏览器入口只负责发放 SSO 票据

### `GET /api/image-sso/authorize`

New API 前端侧边栏固定跳转到该路由。

前置条件：

- 通过专用的 session-only 鉴权。不能使用会强制要求 `New-Api-User` 请求头的现有 `UserAuth`。
- 用户状态有效。
- 文生图模块已开启。
- `ImageGenerationPublicUrl` 是有效 HTTPS origin。

首次请求没有 `state` 时：

1. 实时从数据库读取用户，不能信任 session 中的角色和状态快照。
2. 生成至少 256 位随机 login-init request。
3. 在 New API 自己的 Redis 中保存摘要和用户 ID，TTL 60 秒。
4. 返回 `302` 到 `${ImageGenerationPublicUrl}/auth/start?request=...`。

Svelte 绑定 state 后的第二次请求：

1. 原子消费 login-init，并确认仍是同一 New API session 用户。
2. 再次实时读取数据库用户。
3. 生成一次性票据，绑定 `state` 摘要，TTL 60 秒。
4. 返回 `302` 到 `${ImageGenerationPublicUrl}/auth/callback?ticket=...&state=...`。

New API Redis 未启用或不可用时，两阶段 authorize 都返回 503。

### `GET /api/image-sso/logout`

供 New API 两套前端的退出按钮进行浏览器顶层导航。该路由先清除 New API session，再从服务端配置读取并校验 `ImageGenerationPublicUrl`，固定 `302` 到 `${ImageGenerationPublicUrl}/auth/logout`；不能接受 `return_to` 或任何其他查询参数。模块开关关闭后仍应执行该联动，以清理此前已经建立的 Svelte session；只有地址缺失或损坏时才回退到 New API 登录页。

### `GET /api/image-integration/settings`

权限：New API `RootAuth`。

返回模块开关、已确认当前 revision、当前 Svelte URL、候选 URL、候选阶段、三项探测状态、Web/Worker 密钥是否已配置及不可逆指纹。任何响应都不能包含密钥值，必须设置 `Cache-Control: no-store`。普通 status 接口最多暴露模块是否启用和入口是否就绪，不能暴露 URL、指纹或候选状态。

### `PUT /api/image-integration/settings`

权限：New API `RootAuth`。

请求以 `expected_current_revision` 和 `expected_candidate_version` 绑定当前配置，并把 Svelte URL 保存为候选。只有 `key_pairing_state = empty|draft`、key high-water/current key revision 均不存在、且没有 `prepared/commit_decided/committed/awaiting_ack` promotion 时，才接受同时提供的只写 Web/Worker 服务密钥。New API 先完成不同值、长度/熵、路径和权限校验，再把明文原子写入自己专用 Secret 卷的新版本化候选位置，数据库只保存 candidate version 和指纹；旧 draft Secret 在新候选 fsync 成功后清除。保存候选不修改 `ImageGenerationPublicUrl` 当前值，也不使侧边栏就绪。

首次候选达到 `prepared` 后密钥候选永久冻结；即使尚无 acknowledged current revision，任何密钥字段都返回 `409 PAIRING_CANDIDATE_FROZEN`。一旦 key high-water、commit decision 或 current key revision 存在，任何密钥字段，包括空值、原值或单独一把，都返回 `409 SERVICE_KEY_ROTATION_UNSUPPORTED`。两类拒绝都不能改变候选阶段、当前配置、Secret 或指纹。配对后请求只能修改模块开关或候选 Svelte URL。

模块开关仍通过专用 Root 事务更新 `SidebarModulesAdmin.chat.image_generation`。Svelte URL 只有完成对应 promotion ACK 后才原子更新 `ImageGenerationPublicUrl` 当前值。URL 校验失败、revision 冲突或 Secret 写入失败时，本次候选整体不生效。

候选保存成功必须在 New API 自己的数据库同事务创建 candidate-offer outbox，并返回 `202`、candidate version、offer ID 和 `delivery_state: pending|delivered`。配置页轮询同一 GET 查看投递/探测/promotion 状态；投递失败不能把候选当作已验证，也不能阻塞 New API 其他模块。

通用 `/api/option/` 保存 `SidebarModulesAdmin` 时必须在服务端保留当前 `chat.image_generation`，并与专用更新使用同一把事务锁；前端缓存刷新只能改善体验，不能作为防止专用开关被旧表单覆盖的唯一保障。

两套 New API 前端只有在 `chat.enabled` 和 `chat.image_generation` 都是布尔值 `true`、已确认当前 Svelte 公网地址有效、当前 Web/Worker 服务密钥已保存且同一 revision 的三项探测及 ACK 均完成时才考虑显示文生图入口；损坏、缺失或类型错误的配置必须 fail closed。候选、prepared 和 committed-but-unacknowledged revision 不参与入口计算，验证失败也不能覆盖当前配置。有效角色 `10/100` 在配对完成后始终可见入口，以便维护模型；角色 `1` 还必须满足模型能力目录至少有一个已启用模型。用户侧的 `false`、`"false"` 或 `"0"` 都只能进一步隐藏入口。配置界面必须精确匹配 `SUPER_ADMIN = 100`；首次未完成配对时只有配置界面显示待处理状态。

## New API 内部接口使用 HMAC 服务身份

内部接口位于 `/api/image-internal/v1`。即使路由能够从公网访问，也必须先通过服务签名。

该路由组在 New API 中使用独立的 HMAC 后限流，不经过面向浏览器的全局 API 限流；否则 5 分钟用户复验和 Worker 查询可能互相挤占。独立限流仍必须存在，不能完全豁免。

请求头：

```text
X-Image-Service: web | worker
X-Image-Timestamp: Unix 秒
X-Image-Nonce: 随机值
X-Image-Integration-Revision: 已确认当前 revision、候选 promotion revision，或 `candidate-offer:<version>`
X-Image-Signature: hex(HMAC-SHA256(secret, canonical_request))
```

规范化字符串：

```text
METHOD\n
PATH\n
TIMESTAMP\n
NONCE\n
INTEGRATION_REVISION\n
SHA256_HEX(BODY)
```

验证要求：

- 时间偏差不超过 30 秒。
- nonce 在 60 秒内只能使用一次，并记录到 New API 自己的 Redis。
- 使用常量时间比较签名。
- `web` 和 `worker` 使用不同密钥和不同接口权限。
- 两个密钥文件不能是同一路径、同一 inode 或相同内容；任一条件不满足时两种服务身份都返回 503。
- 签名失败只返回通用 401，不说明具体失败字段。
- New API Redis 不可用时返回 503，nonce 防重放不能降级到进程内存。
- 正常接口只接受已确认当前 revision。revision 不一致返回 `409 INTEGRATION_REVISION_MISMATCH`，不能回退到旧版本、候选或另一把密钥。
- 首次配对候选 Web 密钥只授权 candidate offer、Web probe、`prepare`、`commit`、`status` 和 `ack`；候选 Worker 密钥只授权 Worker probe。候选身份访问任何正常 SSO、用户、Token、Key、模型、图片或计费接口统一返回 403。

### 配对 probe、prepare、commit、status 和 ack

配对与地址提升接口位于 `/api/image-internal/v1/integration/`。首次配对只接受上面的候选 HMAC 权限；配对后的地址/Svelte URL promotion 必须使用已确认当前 revision 的 Web/Worker 密钥，并保持相同的操作级权限划分，不创建候选密钥身份。`image-web` 在本地锁下分配唯一递增的 shared integration revision，New API 只校验并持久化该值，不自行分配。所有请求必须绑定 `promotion_id`、该 integration revision、expected acknowledged revision、双方本地 candidate row version、规范化候选摘要、Web/Worker 指纹、32 字节 promotion nonce 和过期时间。promotion nonce 是双方持久化的非秘密幂等盐，不是认证凭据；每次 HTTP 重试必须保留它但使用新的 HMAC request nonce。promotion 租约为 10 分钟，低于高水位的 revision、摘要变化、过期或同一 revision 的不同 promotion identity 返回稳定冲突/过期错误。

- Web/Worker probe 只验证对应候选服务身份和版本，不返回用户或配置数据。Worker probe 结果由文生图 PostgreSQL 的持久化请求/租约/结果驱动。
- `prepare` 只在三项探测属于同一未过期候选时写入 `prepared` 和不可变 prepare receipt，不修改当前指针。
- `commit` 只接受匹配的 prepare receipt，把候选原子安装为 committed-but-unacknowledged revision，并持久化 immutable commit receipt；重复相同请求返回同一 receipt。
- `status` 返回指定 promotion 的持久化阶段和 receipt 摘要，用于超时、响应丢失和重启后的对账，不返回密钥明文。
- `ack` 只接受 `image-web` 已完成本地提交与首次配对清理后的同一 promotion。它原子推进 New API 已确认当前指针和侧边栏门禁；重复相同请求返回同一 acknowledgement。
- `image-web` 是唯一协调方。任一侧 commit 后只能向前完成原 promotion；未决期间拒绝新 promotion，禁止单侧回滚或用更高 revision 覆盖。
- 首次配对 commit decision 与初始化令牌/会话撤销在文生图 PostgreSQL 同一事务完成。此后所有 setup 接口返回 410，Web 重启只能恢复 promotion，不得生成新初始化令牌。
- ACK 响应丢失时允许双方 acknowledged pointer 在 `awaiting_ack` 窗口短暂不同。携带该 promotion revision 的正常调用先触发持久化 status 对账；未完成前返回 `503 INTEGRATION_CONVERGING`，不能回退旧 revision 或接受新 promotion。

### Candidate offer discovery

New API 在保存 Svelte/key candidate 的同一业务事务中创建自己的 durable offer outbox。投递 worker 仅向候选 Svelte URL 的精确 origin 发起：

```text
POST /api/v1/integration/candidate-offers
X-Image-Service: web
X-Image-Integration-Revision: candidate-offer:<new_api_candidate_version>
```

请求使用候选 Web key（首次）或已确认当前 Web key（后续地址/Svelte URL修改）签名，且只包含：`offer_id`、`new_api_installation_id`、`new_api_candidate_version`、`expected_current_revision`、`svelte_public_url`、Web/Worker 指纹、候选 phase、expiry 和 `protocol_version`。接收端根据完整规范 JSON 自行计算 manifest digest；请求不携带自声明 digest，也不包含 service key、用户、Token、ticket、Cookie 或图片数据。

Svelte 接收端在 HMAC 校验后，使用可信反向代理解析出的 canonical public origin 校验 `svelte_public_url` 精确匹配；按 `offer_id + manifest_digest` 持久化并立即返回 `202` 接收回执，任何探针或 promotion 都不得占用该投递请求的响应时间。已持久化的相同 offer 即使随后过期，重投仍返回同一回执且不会重新激活；相同 ID 不同摘要、首次收到时已过期、低于已见远端 candidate version 或不匹配 origin 返回稳定 409/410，New API outbox 只对可恢复错误退避重试。接收 offer 不会启用 SSO、sidebar 或生成。

`GET /api/image-internal/v1/integration/current-manifest` 只允许已确认当前 revision 的 Web 身份，返回 New API installation ID、当前/候选版本、候选 phase、当前 Svelte URL、服务密钥指纹和 acknowledged revision，不返回任何明文密钥。image-web 只在 New API 报告没有未决 remote candidate 时创建平台本地地址候选并固定远端快照；若存在 remote candidate，它必须等待该 offer/reconciliation，不能绕过或覆盖。随后 `prepare` 仍必须验证双方 candidate version 和摘要。

## 初始化和恢复使用各自的受限会话

初始化、恢复和正常用户使用三种互不兼容的 Cookie/session 类型。setup/recovery endpoint 不接受 New API/Svelte 用户 session 代替专用凭据；它们使用 `HttpOnly`、`SameSite=Strict`、HTTPS 时 `Secure`、无 `Domain` 的短期 Cookie，所有响应设置 `Cache-Control: no-store` 和 `Referrer-Policy: no-referrer`。除首次令牌交换外，所有写操作同时要求精确同源检查和 session 绑定的 `X-CSRF-Token`。数据库只保存随机 session/token digest。

### `POST /api/v1/setup/session`

仅在 lifecycle `unconfigured` 且不存在 commit decision 时存在。请求体只含日志中取得的初始化 token；服务端按部署/IP 限速、常量时间验证，并在一个事务中原子消费当前 token、创建 30 分钟 setup session 和 CSRF digest。成功返回 201、CSRF 原值及过期时间并设置 setup Cookie；token 重放统一返回 401。若 session 丢失，只有在 commit decision 前显式重启 `image-web` 才会轮换新 token/epoch，地址 draft 和 remote offer 保留。

### `GET /api/v1/setup/state`

返回 lifecycle、setup-open 标志、三个本地地址 draft/版本、remote offer 的非秘密状态、三项 probe、promotion phase 和 key 指纹。它不返回 service key、token digest、内部错误、用户或任务数据。

### `PUT /api/v1/setup/addresses`

请求包含三个 New API 地址和 `expected_candidate_version`。仅更新本地 draft，执行 URL/SSRF 校验并返回新版本；候选值不承载流量。

### `POST /api/v1/setup/pairing-bundle/view`

每个初始化 epoch 只允许成功一次，并只在 key candidate 尚未冻结且 pairing copy 存在时返回 Web/Worker service key 及指纹。响应不被日志记录并使用 `no-store`；同一 epoch 重放返回 `410 PAIRING_BUNDLE_ALREADY_VIEWED`。若响应丢失，操作者可在 commit decision 前重启 Web，以新初始化 epoch 和 session 获得一次新的 view；运行时 key 不因此重新生成。

### `POST /api/v1/setup/promotions`

请求绑定 `expected_candidate_version`、已接收 `offer_id`、`new_api_candidate_version` 和 manifest digest。只有 local draft 与 remote offer 均有效且指纹匹配才创建 promotion；相同输入幂等返回同一 `202 {promotion_id, integration_revision, phase}`。另有只读 `GET /api/v1/setup/promotions/{promotion_id}`，但 commit decision 一旦持久化，所有 setup session 和 endpoint 立即失效并统一返回 410。未认证首页只能读取不含 URL、指纹或错误细节的 `GET /api/v1/integration/bootstrap-status`，值为 `setup_required|reconciling|ready`。

### `POST /api/v1/recovery/session`

`image-recovery` 日志输出 `${svelte_public_url}/recovery#token=<opaque>`，token 位于 URL fragment，不进入 HTTP 请求、访问日志或 Referer。页面用 POST body 提交 token 后立即清除 fragment。服务端原子消费仍有效且未被新发行 supersede 的 token，创建 15 分钟 recovery session/CSRF 并设置独立 Cookie；无效、过期、已用或重放统一返回 401。

### Recovery state, address and promotion endpoints

- `GET /api/v1/recovery/state` 只返回三个当前/候选 New API 地址、版本、可用性和清洗后的 probe/promotion 状态。
- `PUT /api/v1/recovery/addresses` 只接受三个地址及 `expected_candidate_version`；任何 Svelte URL、service key、模型、用户、任务、配额或普通设置字段返回 403。
- `POST /api/v1/recovery/promotions` 和 `GET /api/v1/recovery/promotions/{promotion_id}` 复用当前 Web/Worker key、candidate digest 和正常 promotion 协议；相同请求幂等。
- promotion ACK 成功后在同一事务撤销 recovery session 并把 break-glass 状态置为 consumed。失败 draft 可以在 session TTL 内修正；过期后必须由部署操作者显式再次运行 one-shot recovery profile。

setup/recovery token 交换、失败限速、bundle view、地址变更、probe、commit decision、ACK、token supersede 和 session 撤销全部写不含秘密的审计记录。普通页面、用户 API 和错误响应不暴露这些入口是否存在之外的内部状态。

### `POST /api/image-internal/v1/sso/prepare`

权限：已确认当前 revision 的 `web`，通过配置并验证过的 New API Web 服务地址调用。

请求包含 login-init `request`、Svelte 生成的原始 `state` 和 `state_hash`。New API 必须验证 `SHA-256(state) == state_hash`，再确认 request 尚未过期并把 state 摘要绑定到该登录请求。返回的固定 New API 公网 authorize URL 携带原始 `state`，其 origin 来自服务端 `ServerAddress` 配置，不接受浏览器传入 origin。

### `POST /api/image-internal/v1/sso/exchange`

权限：`web`。

请求：

```json
{
  "ticket": "opaque-ticket",
  "state": "browser-state"
}
```

成功响应：

```json
{
  "user": {
    "id": 123,
    "username": "example",
    "role": 1,
    "status": 1
  },
  "session_binding": "server-generated-opaque-binding",
  "issued_at": "2026-07-16T10:00:00Z"
}
```

兑换必须使用 Redis 原子“读取并删除”，并验证票据绑定的 state 摘要。票据是独立的随机值，不能编码 `session_binding`。`session_binding` 由 New API 生成，至少包含 256 位随机性，绑定当前 New API session，并在 New API Redis 中使用 9 小时滑动 TTL；New API 的签名 session Cookie 和 Redis Key 只保存 binding 的 SHA-256 reference，在 New API 一侧原始 binding 只保存在 Redis value 中并通过服务端接口流转。过期、已兑换、state 不符、binding 失效或用户已失效统一返回 401。

### `POST /api/image-internal/v1/users/verify`

权限：`web`。

请求包含服务端保存的 `user_id` 和 `session_binding`。binding 不存在、已撤销或不属于该用户时返回不带细节的 403，Svelte 只撤销同一用户、同一 binding 的本地会话。binding 有效后，New API 必须实时读取数据库用户；用户不存在、禁用或删除时返回严格的 `200 {"active":false}`，Svelte 撤销该用户的全部本地会话。只有实时用户仍有效时才返回严格的 `200 {"active":true,"user":{...}}` 并把 binding TTL 续到 9 小时。

HMAC 服务认证失败使用通用 401；Redis、数据库或响应 schema 故障返回/映射为服务不可用。Svelte 对 401、503 和 schema-invalid 200 都 fail closed，但不能据此永久撤销用户会话。复验只允许本地角色保持或降权；升权必须重新完成 SSO，避免并发旧快照覆盖较新的降权。

### `POST /api/image-internal/v1/tokens/list`

权限：`web`。

请求：

```json
{
  "user_id": 123
}
```

响应只包含元数据：

```json
{
  "tokens": [
    {
      "id": 42,
      "name": "默认密钥",
      "masked_key": "sk-abcd**********wxyz",
      "status": "enabled",
      "expires_at": null,
      "unlimited_quota": false,
      "remaining_quota": 100000
    }
  ]
}
```

Token 查询必须在 New API 数据层限定 `user_id`，不能接受管理员代查参数。

### `POST /api/image-internal/v1/tokens/models`

权限：`web`。

请求包含 `user_id` 和 `token_id`。New API 验证所有权和状态后返回该 Token 当前可访问的模型 ID，不返回真实 Key。

### `POST /api/image-internal/v1/tokens/key`

权限：仅 `worker`。

请求必须预先分配本次 attempt 和图片中继的关联 ID：

```json
{
  "attempt_id": "0198b4cc-f390-7e10-8d4f-04ecf16f3d18",
  "job_id": "0198b4cc-f390-7e10-8d4f-04ecf16f3d17",
  "request_id": "img_0198b4cc-f390-7e10-8d4f-04ecf16f3d19",
  "token_id": 42,
  "user_id": 123
}
```

`job_id` 和 `attempt_id` 必须是 canonical RFC 4122 UUID v4 或 v7；`request_id` 必须是 `img_` 加 canonical UUID v4 或 v7。New API 再次验证用户、Token 所有权、状态、有效期和 IP 白名单，然后在自己的 Redis 中登记一次性 `(user_id, token_id, job_id, attempt_id, request_id)` 图片中继绑定，并写入不含 Key 的结构化安全审计。Redis 不可用、绑定冲突或审计失败时不返回 Key。

成功响应：

```json
{
  "token_id": 42,
  "request_id": "img_0198b4cc-f390-7e10-8d4f-04ecf16f3d19",
  "key": "sk-real-secret"
}
```

响应必须精确回显请求的 `token_id` 和 `request_id`，并使用 `Cache-Control: no-store`，不能被 New API access log 记录响应体。Worker 解析后只在当前回调和对应 `Authorization` 请求头生命周期内持有 Key 字符串；响应 Buffer 在成功、拒绝、超限、异常、总超时和晚到响应路径都必须清零。

### `POST /api/image-internal/v1/logs/lookup`

权限：仅 `worker`。

按 `request_id`、`user_id` 和 `token_id` 查询 New API 的 `LOG_DB`，不能假设日志位于主数据库。受绑定图片请求只有在跨过 `adaptor.DoRequest` 后完成全部同步计费工作，且失败路径的同步退款已经结束，才在 New API 主库写入幂等 completion marker。marker 出现前，即使已有 consume 或 refund 行，本接口也只能返回全零 `not_found`，不能暴露可能继续变化的部分汇总。

marker 出现后，接口汇总该 request 下全部日志：`consume_quota` 为 consume 之和，`refund_quota` 为 refund 之和，`net_quota = max(0, consume_quota - refund_quota)`。error 日志不计费。此时返回 `settled`、模型、三种额度和请求时间；完成但没有计费行时返回 `settled`、`model: null`、三项额度为 0，并以 completion 时间作为 `requested_at`。响应不返回渠道密钥、上游请求体或管理员备注。

## Worker 图片请求使用一次性中继绑定

Worker 只向已确认当前 revision 中配置并重新解析的 New API Docker 内网 origin 发送 `/v1/images/generations` 或 `/v1/images/edits`，不经过公网域名，不自动跟随重定向。每个任务最多 3 个 `retry_budget_consumed = true` 的领域 attempt，并为每次 transport 调用使用新的 `attempt_id` 和 `request_id`。图片请求除标准 OpenAI 字段外必须携带：

```text
X-Image-Job-Id: canonical UUID v4/v7
X-Image-Attempt-Id: canonical UUID v4/v7
X-Image-Request-Id: img_<canonical UUID v4/v7>
```

New API 在 Token 鉴权得到权威 `user_id` 和 `token_id` 后，原子消费 Key 接口预登记的一次性五元组绑定。绑定缺失、已使用、字段不匹配或 Redis 不可用时 fail closed；三条专用头在进入上游前删除，不能转发给渠道。受绑定的图片请求还必须关闭 New API 内部图片重试，避免 Worker 不知情的重复调用。

New API 对受绑定请求把 `X-Oneapi-Request-Id` 固定为同一个 `request_id`，Worker 只接受精确回显。New API 仅在尚未越过 `adaptor.DoRequest` 分发边界的受控失败响应中保留：

```text
X-Image-Relay-State: not_forwarded
```

Worker 在 claim/attempt 前和 transport 前分别校验已确认 revision 与 availability epoch。门禁关闭时 job 保持 `queued/deferred`，不创建或消耗业务 attempt。claim 后但 transport 前发现 epoch 变化时，只能在相同 lease、无 dispatch fence 的条件更新下回队；若已创建审计 attempt，则结束为 `not_forwarded`、`retry_budget_consumed=false` 且不建计费查询。

调用 transport 后 `retry_budget_consumed` 必须为 true。只有 `429`、`502` 或 `503` 与 New API 的精确 marker 同时出现时，Worker 才能自动开始下一业务 attempt；总数仍不得超过 3。DNS、配置或本地连接异常不能根据错误文本伪造 marker；只有受控 transport 阶段能证明零字节发送时才可按非预算 `not_forwarded` 回队，无法证明时进入 `uncertain`。`408`、无 marker 的 `429/502/503`、已连接后断线、总超时、响应中断及缺失/错误 request ID 都进入 `uncertain`。每次打开 transport 前先在 PostgreSQL 提交本地 dispatch fence；只有确认未转发时才清除该 attempt 的 fence。

单个生成结果和任意单个存储对象仍以 100 MiB 为硬上限；整个编码后的 JSON 响应 envelope 以 160 MiB 为聚合硬上限，并由 New API 与 Worker 使用同一数值。每任务最多 10 张不表示 10 张都可各自达到 100 MiB；超过聚合 envelope 的响应不得继续缓冲或自动重试。

## Svelte 登录接口管理独立会话

### `GET /auth/start?request=...`

使用已确认当前配置中的 New API Web 服务地址调用 prepare，生成 state，并设置短期 `HttpOnly + Secure + SameSite=Lax` state Cookie，然后 `303` 到 New API 返回的固定 authorize URL。生命周期未配对、revision 不一致或当前 Web 地址不可用时返回稳定的集成不可用错误，不能回退到环境变量、候选或公网地址。

### `GET /auth/callback?ticket=...&state=...`

先常量时间验证 state Cookie，再通过同一已确认 revision 的 New API Web 服务地址兑换票据。兑换结果不能直接作为落库身份：Svelte 必须使用返回的 `user_id + session_binding` 再调用一次 `users/verify`，以 fresh verify 结果建立本地会话，然后清除 state Cookie 并返回 `303 /`。失败时不保留 ticket，也不把内部错误显示给浏览器。

创建会话时，Svelte 先读取用户的 `auth_version` 作为 fence；fresh verify 返回后，在同一用户级事务锁下同时要求版本未变化、binding 撤销 tombstone 不存在，才更新用户镜像并插入会话。提交会推进 `auth_version`。若并发复验或撤销使 CAS 失败，只允许重新读取 fence 并完整 fresh verify 一次；再次冲突按服务不可用处理，不能提交旧身份。

### `POST /api/v1/auth/logout`

撤销当前 session、清除 Cookie，返回 204。接口必须是幂等的。

### `GET /auth/logout`

供 New API 退出后的浏览器顶层导航使用。撤销当前 Svelte session、清除 Cookie，并 `303` 到持久化且校验通过的 New API 公网 origin。该接口不接受 `return_to`。

### `GET /api/v1/me`

返回当前用户、角色、配额摘要和会话到期时间：

```json
{
  "user": {
    "id": "019...",
    "new_api_user_id": 123,
    "username": "example",
    "role": 1
  },
  "csrf_token": "session-csrf-token",
  "storage": {
    "quota_bytes": 5368709120,
    "used_bytes": 0,
    "temporary_bytes": 0,
    "reserved_bytes": 0,
    "unlimited": false
  },
  "session_expires_at": "2026-07-16T18:00:00Z"
}
```

普通用户 API 的资源 ID 使用 Svelte 本地 UUID。`new_api_user_id` 只在当前用户资料和必要的管理员元数据中出现；内部 New API 接口继续使用 bigint ID。

Svelte 对每次已登录请求执行以下会话规则：

- 距离该会话上次成功复验不足 5 分钟时，只把 `expires_at` 滑动到 `now + 8h` 并推进 `last_seen_at`，随后重新读取用户镜像；因此并发降权或撤销发生在 fast path 期间，也不能返回触碰前的旧角色。
- 达到 5 分钟边界时，必须携带 binding 做 fresh verify。每次可接受的成功复验都单调推进用户与会话验证时间，并推进 `auth_version`；角色保持或降低时同步角色，若返回更高角色则保留本地较低角色。随后必须重新读取后授权，角色提升仍要重新完成 SSO。
- `expires_at`、`last_seen_at` 和两层 `last_verified_at` 都只能单调前进，较晚完成的旧请求不能缩短会话或覆盖更新的验证时间。
- binding 被拒绝时撤销同一用户、同一 binding 的全部本地会话；用户无效时撤销该用户全部本地会话。临时 401/503 或响应 schema 故障对当前请求 fail closed，但不写永久撤销，也不续期本地会话。

## Svelte Token 接口只提供安全元数据

### `GET /api/v1/tokens`

通过 New API 内部接口读取当前用户的 Token 元数据。Svelte 可以短时间缓存结果，但不能在 PostgreSQL 或 Redis 保存真实 Key。

### `GET /api/v1/tokens/{token_id}/models`

读取 Token 可用模型，再与启用的 `model_capabilities` 取交集。返回每个模型允许的参数选项和限制。

模型能力使用闭合的版本化 schema。V1 的 `size` 是固定白名单；V2 额外要求 `size_policy`，由管理员声明宽高范围、步进、像素上下限、长宽比、可见分辨率档位和比例预设。没有 V2 策略的模型不能因为前端出现新控件而被隐式放宽。

`1K`、`2K`、`4K` 只是页面分辨率档位，不是 Images API 参数值。页面按模型策略和画面比例换算为具体 `WIDTHxHEIGHT`；`quality=auto|low|medium|high` 继续作为独立字段提交。当前 OpenAI `gpt-image-2` 策略使用 16 px 步进、655,360–8,294,400 总像素、最长边 3824 px 和最大 3:1 长短边比；2K 16:9 对应 `2560x1440`，4K 16:9 保守对应 `3824x2144`。

Token 不属于当前用户时返回 404，避免枚举其他用户的 Token ID。

Token 的 New API IP 白名单照常应用于 Worker 调用。白名单拒绝映射为 `TOKEN_IP_NOT_ALLOWED`，页面提示把实际 Docker Worker 出口地址加入 New API Token 配置；Svelte 不能绕过该检查。

## 用一个 multipart 请求提交图片任务

### `POST /api/v1/jobs`

请求类型：`multipart/form-data`。

请求头必须包含：

```text
Idempotency-Key: 客户端生成的 UUID
X-CSRF-Token: 当前会话 CSRF token
```

表单字段：

- `request`：JSON 字符串。
- `images`：0 到 10 个参考图文件。
- `mask`：0 或 1 个 PNG 蒙版。

传输和解析规则：

- 服务端流式解析 multipart，不用 `request.formData()` 把整个请求读入内存。
- 编码后的完整 multipart 最大 52 MiB；adapter-node 使用有限的 `BODY_SIZE_LIMIT=53M` 作外层保护。
- 单文件最大 10 MiB，全部参考图和蒙版的实际字节合计最大 50 MiB。
- 字段数、文件数、头部和 `request` 字段大小都有独立上限；只接受 identity content encoding。
- 文件名只是元数据，需移除路径和控制字符并限长；命中凭据特征时改用通用文件名，不将原值写入 PostgreSQL。

`request` 示例：

```json
{
  "token_id": 42,
  "prompt": "为产品生成白色背景图",
  "model": "gpt-image-2",
  "n": 2,
  "quality": "high",
  "size": "2560x1440",
  "output_format": "png",
  "output_compression": 100,
  "background": "opaque",
  "moderation": "auto",
  "input_fidelity": "high"
}
```

没有参考图时调用 generations；有参考图时调用 edits。`mask` 存在但没有参考图时返回 422。用户界面不暴露内容审核强度；任务未保存 `moderation` 时，Worker 向 New API 发出的请求固定补为 `auto`，已有任务明确保存的兼容值在重试或重新生成时保持不变。

用户选择“画面比例：不指定”时省略 `size` 字段；固定尺寸模型选择能力白名单中的 `auto` 时仍可显式提交 `auto`。服务端只接受固定白名单命中，或 V2 `size_policy` 校验通过的具体尺寸。重新生成和历史恢复始终保存、复用最终 `size`，不保存仅用于页面交互的档位名称。

参数需同时通过 Token 模型交集、模型能力和当前 `max_outputs_per_job` 校验。管理员上限可在 1 到 10 之间配置；`n` 超过当前上限时返回 422 `INVALID_PARAMETER_COMBINATION`，`details.fields` 包含 `n`，不得当成服务故障。`prompt` 命中 Key、Bearer、连接凭据或其他已知凭据形状时拒绝提交，避免用户误粘的真实凭据进入 PostgreSQL。

每次尝试先为任务和输入文件生成随机 UUID，完成文件签名、解码和尺寸校验后，以不覆盖方式写入最终私有存储键，再进入 PostgreSQL admission 事务。明确的参数、Token、配额、队列上限或事务失败会删除本次新文件；文件所有权只在任务事务明确提交后转给数据库记录。

成功响应：

```json
{
  "job": {
    "id": "019...",
    "status": "queued",
    "created_at": "2026-07-16T10:00:00Z",
    "reserved_bytes": 104857600
  },
  "poll_after_ms": 1500
}
```

首次成功创建返回 202；同一幂等键和相同请求重放返回原任务及 200；相同幂等键对应不同请求返回 409 `IDEMPOTENCY_CONFLICT`。重放的 fingerprint 只包含规范化参数、有序参考图内容摘要和蒙版摘要，不受 JSON 键顺序、文件名或客户端 MIME 影响。

PostgreSQL 中已提交的 `queued` 行是 durable outbox。BullMQ `add` 失败不回滚任务、文件或配额：首次创建仍返回 202，幂等重放仍返回 200，协调器依据 PostgreSQL 补投。响应不暴露 Redis 错误或是否立即投递成功。

COMMIT 响应丢失后，一次查询未找到任务不足以证明回滚。无法确定结果时保留本次输入文件，返回 503 `SUBMISSION_OUTCOME_UNKNOWN`；客户端必须用完全相同的 `Idempotency-Key`、参数和文件重试。普通的依赖、配置或策略瞬时错误使用 503 `SUBMISSION_UNAVAILABLE`；该错误不得代替可归类的 409、422 或 429 业务拒绝。

## 用短轮询读取任务和历史

### `GET /api/v1/jobs/{job_id}`

返回任务状态、参数、尝试次数、清洗后的错误、图片元数据和实际计费元数据。只允许资源所有者访问。

每个 attempt 返回自己的状态、`request_id` 和净扣费摘要，但不返回内部错误对象或请求头。

### `GET /api/v1/jobs?cursor=...&limit=30&status=...`

按 `created_at DESC, id DESC` 游标分页返回当前用户历史。`limit` 最大 100。每条摘要包含服务端生成的 `title`：取 prompt 首个非空行、压缩空白并有界截断；prompt 已清理时回退为“历史创作”。`model` 仍作为独立的模型元数据返回。

### `POST /api/v1/jobs/{job_id}/cancel`

- `queued`：从队列移除，状态改为 `cancelled`，释放预留空间。
- `processing`：设置 `cancel_requested_at` 并尽力中止，响应提示可能已计费。
- 终态任务：返回 409。

### `POST /api/v1/jobs/{job_id}/retry`

只允许 `failed` 或 `uncertain`。必须提供新的幂等键。创建新任务，并设置 `retry_of_job_id`；不能复用已清理的参考图。

### `POST /api/v1/jobs/{job_id}/regenerate`

只允许 `succeeded` 源任务。必须提供新的幂等键且请求体为空。服务端在输入读租约保护下复制原任务的 prompt、model、Token ID、参数和仍可用的参考图/蒙版，重新执行 Token 与模型能力、配额和队列准入校验，并以 `retry_of_job_id` 保留源任务 lineage。原输入已清理或过期时返回 409；该接口不改变 `/retry` 仅允许失败/待确认任务的契约。

### `DELETE /api/v1/jobs/{job_id}`

任务必须处于终态。把任务及关联文件标为待删除，立即从用户界面隐藏；后台文件删除成功后把 `prompt` 和 `params` 设为空，并释放配额。

## 图片始终经过鉴权接口

### `GET /api/v1/images/{image_id}/content`

仅图片所有者可以访问。响应支持 `ETag`、条件请求和下载文件名，但不能返回存储路径。

### `DELETE /api/v1/images/{image_id}`

标记单张图片待删除。文件删除成功后释放实际字节；任务仍保留其他结果和参数。

## 管理接口按字段执行角色检查

### `GET /api/v1/admin/settings`

ADMIN 可以读取模型、配额、保留时间和并发配置。只有 SUPER_ADMIN 的响应包含三个 New API 地址和 SSO 状态。

### `PATCH /api/v1/admin/settings`

请求只更新明确提供的字段。服务端按字段检查角色，不能只依赖前端隐藏控件。

关键字段：

```json
{
  "default_quota_bytes": 5368709120,
  "retention_days": 0,
  "per_user_running_limit": 1,
  "per_user_queued_limit": 3,
  "worker_concurrency": 4,
  "max_outputs_per_job": 10,
  "new_api_public_url": "https://api.example.com",
  "new_api_web_url": "http://new-api-web:3000",
  "new_api_worker_url": "http://new-api-worker:3000"
}
```

最后三个字段只允许 SUPER_ADMIN，并先保存为独立候选 revision；它们不直接覆盖已确认当前地址。所有变更写入设置审计日志，包含旧值、新值、操作者和请求 ID；密钥字段永不进入该接口。

Svelte 管理接口只显示 Web/Worker 服务密钥的配对状态和不可逆指纹，不能读取密钥值。密钥明文只允许在受限初始化配对流程中从文生图平台展示一次，并通过 New API 的 SUPER_ADMIN 专用只写配置接口提交；New API 保存响应和后续读取接口不得回显明文。

### `POST /api/v1/admin/settings/test-new-api`

SUPER_ADMIN 为指定 candidate revision 请求公网入口、Web 服务和 Worker 服务探测。公网入口只验证 URL/TLS/固定 authorize 路径，以及无浏览器会话时的固定 `401 authentication required` 响应或安全重定向形状；Worker 结果通过持久化 probe request/result 返回。结果按地址分别返回，不泄露 DNS 解析细节或内部响应体。失败的候选地址保留为集成配置草稿，不自动改写已确认当前配置。

### `GET /api/v1/admin/models`、`POST /api/v1/admin/models` 和 `PATCH /api/v1/admin/models/{model_id}`

ADMIN 和 SUPER_ADMIN 可以手工新增、启停模型，配置参数能力和每张输出预留字节。`POST` 必须提交完整模型 ID、显示名称、能力对象、启用状态、单张输出预留字节和 `expected_catalog_version`；新模型默认由前端以停用状态创建，管理员确认能力后再开放。模型 ID 必须来自 New API 可见模型或明确的管理员录入流程，重复 ID 返回 `409 MODEL_ALREADY_EXISTS`。

每次模型能力写事务锁定 `model_catalog_state`，使用 `expected_catalog_version` 做 CAS，成功后递增 catalog version，并在同一事务写入 model-readiness outbox。冲突返回 `409 MODEL_CATALOG_VERSION_CONFLICT`；不能用 last-write-wins 覆盖另一管理员的设置。

### `POST /api/v1/admin/model-sync/previews`

权限：当前 Svelte session 的 ADMIN 或 SUPER_ADMIN，精确 Origin + CSRF。浏览器请求只包含自己的 `token_id` 和 `Idempotency-Key` UUID；服务端从 session 取得 `user_id`，通过当前 Web HMAC 调用 New API `tokens/models`。New API 重新验证 Token 归属、状态和可见模型，不返回 raw Key。

成功返回：

```json
{
  "preview_id": "019...",
  "token_id": 42,
  "base_catalog_version": 7,
  "source_digest": "sha256:...",
  "expires_at": "2026-07-18T10:10:00Z",
  "new": ["gpt-image-2"],
  "existing": ["gpt-image-1"],
  "not_returned": ["legacy-image-model"]
}
```

preview 只保存规范化模型 ID 集合、摘要、操作者、Token ID、base catalog version、十分钟过期和幂等状态，不保存 Key。相同 actor/idempotency key/请求返回同一 preview；相同 key 不同请求返回 409。

### `POST /api/v1/admin/model-sync/previews/{preview_id}/apply`

请求包含 `expected_catalog_version` 和新的 `Idempotency-Key`。服务端要求 preview 属于当前管理员、未过期、未被 supersede，并再次调用 New API 校验 Token 归属/状态和模型 source digest；变化时返回 `409 MODEL_SYNC_SOURCE_CHANGED`，要求重新 preview。

apply 在一个事务中 CAS catalog version，只插入 `new` 模型为 `pending + disabled`；已有模型的 display name、capabilities、enabled 和 reservation 均不改；`not_returned` 不删除、不停用。相同 apply 幂等返回同一结果，成功递增一次 catalog version、写审计和 readiness outbox。过期返回 `410 MODEL_SYNC_PREVIEW_EXPIRED`。

### `PUT /api/image-internal/v1/integration/model-readiness`

权限：已确认当前 integration revision 的 `web`。请求：

```json
{
  "event_id": "019...",
  "integration_revision": 3,
  "catalog_version": 8,
  "enabled_model_count": 1,
  "ready": true,
  "generated_at": "2026-07-18T10:00:00Z",
  "valid_until": "2026-07-18T10:10:00Z"
}
```

New API 验证 `ready == (enabled_model_count > 0)`、integration revision 精确匹配、`valid_until` 不超过十分钟，并按 `event_id + body digest` 幂等保存单调 catalog version。同一 event 不同 body 或同一 catalog version 不同 readiness 返回 409；同一 catalog version 只有 `generated_at` 和 `valid_until` 都向前的心跳才能替换当前状态，乱序到达的旧事件只记录为未应用并返回当前状态。较旧版本或已被更新覆盖的幂等重试都不能回退当前门禁。

文生图平台在每次模型事务中 durable 写 outbox，并至少每五分钟为当前 catalog version 写一次心跳；投递失败指数退避并由周期扫描恢复，`delivered/failed` 事件从进入终态起保留 24 小时后有界清理。New API 普通 USER 入口要求 readiness integration revision 匹配、`ready=true` 且未过 `valid_until`；缺失、过期、冲突或 revision 不匹配全部隐藏 USER 入口。ADMIN/SUPER_ADMIN 入口不依赖该 ready 布尔值，以便修复模型。

### `GET /api/v1/admin/users/{user_id}/quota`

### `PUT /api/v1/admin/users/{user_id}/quota`

支持三种状态：继承全局默认、指定字节数、无限制。修改后不能删除用户已有内容；如果新上限低于当前使用量，只阻止新任务。

### `POST /api/v1/admin/images/{image_id}/access`

ADMIN 或 SUPER_ADMIN 提交 `confirm: true` 和非空排障原因。成功后生成 60 秒、一次性的查看许可，并立即写审计日志。管理员不能通过普通用户图片接口绕过该流程。

### `GET /api/v1/admin/images/{image_id}/content?permit=...`

原子消费 Redis 中的一次性许可后返回图片。许可绑定管理员 ID、图片 ID 和原始访问请求，不能换图或重复使用；Redis 不可用时 fail closed。

## 让错误码保持稳定

首期至少定义：

```text
AUTH_REQUIRED
SESSION_EXPIRED
USER_DISABLED
FORBIDDEN
INVALID_TICKET
TOKEN_NOT_FOUND
TOKEN_DISABLED
TOKEN_EXPIRED
TOKEN_IP_NOT_ALLOWED
MODEL_NOT_ALLOWED
INVALID_IMAGE
UPLOAD_TOO_LARGE
INVALID_PARAMETER_COMBINATION
QUEUE_LIMIT_REACHED
QUOTA_EXCEEDED
SERVICE_PAUSED
INTEGRATION_UNCONFIGURED
INTEGRATION_UNAVAILABLE
INTEGRATION_CONVERGING
INTEGRATION_REVISION_MISMATCH
PAIRING_REVISION_CONFLICT
PAIRING_EXPIRED
PAIRING_CANDIDATE_FROZEN
CANDIDATE_OFFER_CONFLICT
CANDIDATE_OFFER_EXPIRED
SERVICE_KEY_ROTATION_UNSUPPORTED
SETUP_CLOSED
SETUP_TOKEN_INVALID
PAIRING_BUNDLE_ALREADY_VIEWED
RECOVERY_TOKEN_INVALID
RECOVERY_SESSION_EXPIRED
MODEL_CATALOG_VERSION_CONFLICT
MODEL_SYNC_SOURCE_CHANGED
MODEL_SYNC_PREVIEW_EXPIRED
UPSTREAM_POLICY_REJECTED
UPSTREAM_RATE_LIMITED
UPSTREAM_UNCERTAIN
IDEMPOTENCY_CONFLICT
INVALID_JOB_STATE
DELETE_PENDING
```

前端按错误码决定交互，不解析上游错误字符串。
