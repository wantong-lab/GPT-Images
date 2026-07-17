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

返回 `image_generation_enabled` 和 `image_generation_public_url`。普通 status 接口最多暴露模块是否启用，不能暴露 Svelte URL。

### `PUT /api/image-integration/settings`

权限：New API `RootAuth`。

在一个数据库事务中原子更新 `SidebarModulesAdmin.chat.image_generation` 和 `ImageGenerationPublicUrl`。URL 校验失败或任一选项保存失败时整体回滚，不能出现模块开启但 URL 未保存的中间状态。

通用 `/api/option/` 保存 `SidebarModulesAdmin` 时必须在服务端保留当前 `chat.image_generation`，并与专用更新使用同一把事务锁；前端缓存刷新只能改善体验，不能作为防止专用开关被旧表单覆盖的唯一保障。

两套 New API 前端只在 `chat.enabled` 和 `chat.image_generation` 都是布尔值 `true` 时显示文生图入口；损坏或类型错误的管理员配置必须 fail closed。用户侧的 `false`、`"false"` 或 `"0"` 都只能进一步隐藏入口。入口只接受 New API 的有效登录角色 `1/10/100`，配置界面则必须精确匹配 `SUPER_ADMIN = 100`。

## New API 内部接口使用 HMAC 服务身份

内部接口位于 `/api/image-internal/v1`。即使路由能够从公网访问，也必须先通过服务签名。

该路由组在 New API 中使用独立的 HMAC 后限流，不经过面向浏览器的全局 API 限流；否则 5 分钟用户复验和 Worker 查询可能互相挤占。独立限流仍必须存在，不能完全豁免。

请求头：

```text
X-Image-Service: web | worker
X-Image-Timestamp: Unix 秒
X-Image-Nonce: 随机值
X-Image-Signature: hex(HMAC-SHA256(secret, canonical_request))
```

规范化字符串：

```text
METHOD\n
PATH\n
TIMESTAMP\n
NONCE\n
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

### `POST /api/image-internal/v1/sso/prepare`

权限：`web`，通过 `NEW_API_BOOTSTRAP_INTERNAL_URL` 调用。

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

Worker 只向配置并重新解析固定的 New API Docker 内网 origin 发送 `/v1/images/generations` 或 `/v1/images/edits`，不经过公网域名，不自动跟随重定向。每次领域 attempt 总数最多 3 次，并使用新的 `attempt_id` 和 `request_id`。图片请求除标准 OpenAI 字段外必须携带：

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

只有 `429`、`502` 或 `503` 与该精确 marker 同时出现时，Worker 才能自动开始下一 attempt；总 attempt 数仍不得超过 3。DNS、配置或本地明确未连接错误不能根据错误文本推断该 marker，也不自动重试；它们原子清除本地 fence、把 attempt 终结为 `not_forwarded`，且不创建计费查询。`408`、无 marker 的 `429/502/503`、已连接后断线、总超时、响应中断及缺失/错误 request ID 都进入 `uncertain`。每次打开 transport 前先在 PostgreSQL 提交本地 dispatch fence；只有确认未转发时才清除该 attempt 的 fence。

单个生成结果和任意单个存储对象仍以 100 MiB 为硬上限；整个编码后的 JSON 响应 envelope 以 160 MiB 为聚合硬上限，并由 New API 与 Worker 使用同一数值。每任务最多 10 张不表示 10 张都可各自达到 100 MiB；超过聚合 envelope 的响应不得继续缓冲或自动重试。

## Svelte 登录接口管理独立会话

### `GET /auth/start?request=...`

使用 `NEW_API_BOOTSTRAP_INTERNAL_URL` 调用 prepare，生成 state，并设置短期 `HttpOnly + Secure + SameSite=Lax` state Cookie，然后 `303` 到 New API 返回的固定 authorize URL。

### `GET /auth/callback?ticket=...&state=...`

先常量时间验证 state Cookie，再通过 bootstrap 内网地址兑换票据。兑换结果不能直接作为落库身份：Svelte 必须使用返回的 `user_id + session_binding` 再调用一次 `users/verify`，以 fresh verify 结果建立本地会话，然后清除 state Cookie 并返回 `303 /`。失败时不保留 ticket，也不把内部错误显示给浏览器。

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
  "model": "gpt-image-1",
  "n": 2,
  "quality": "high",
  "size": "1024x1024",
  "output_format": "png",
  "output_compression": 100,
  "background": "opaque",
  "moderation": "auto",
  "input_fidelity": "high"
}
```

没有参考图时调用 generations；有参考图时调用 edits。`mask` 存在但没有参考图时返回 422。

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

按 `created_at DESC, id DESC` 游标分页返回当前用户历史。`limit` 最大 100。

### `POST /api/v1/jobs/{job_id}/cancel`

- `queued`：从队列移除，状态改为 `cancelled`，释放预留空间。
- `processing`：设置 `cancel_requested_at` 并尽力中止，响应提示可能已计费。
- 终态任务：返回 409。

### `POST /api/v1/jobs/{job_id}/retry`

只允许 `failed` 或 `uncertain`。必须提供新的幂等键。创建新任务，并设置 `retry_of_job_id`；不能复用已清理的参考图。

### `DELETE /api/v1/jobs/{job_id}`

任务必须处于终态。把任务及关联文件标为待删除，立即从用户界面隐藏；后台文件删除成功后把 `prompt` 和 `params` 设为空，并释放配额。

## 图片始终经过鉴权接口

### `GET /api/v1/images/{image_id}/content`

仅图片所有者可以访问。响应支持 `ETag`、条件请求和下载文件名，但不能返回存储路径。

### `DELETE /api/v1/images/{image_id}`

标记单张图片待删除。文件删除成功后释放实际字节；任务仍保留其他结果和参数。

## 管理接口按字段执行角色检查

### `GET /api/v1/admin/settings`

ADMIN 可以读取模型、配额、保留时间和并发配置。只有 SUPER_ADMIN 的响应包含 New API 公网/内网地址和 SSO 状态。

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
  "new_api_internal_url": "http://new-api-internal:3000"
}
```

最后两个字段只允许 SUPER_ADMIN。所有变更写入设置审计日志，包含旧值、新值、操作者和请求 ID；密钥字段永不进入该接口。

该界面只显示 SSO/Worker 密钥是否通过文件配置，不能读取或写入密钥值。

### `POST /api/v1/admin/settings/test-new-api`

SUPER_ADMIN 测试公网和内网地址。结果按地址分别返回，不泄露 DNS 解析细节或内部响应体。失败时把生成服务标记为不可用，但不自动改写已保存配置。

### `GET /api/v1/admin/models` 和 `PATCH /api/v1/admin/models/{model_id}`

ADMIN 和 SUPER_ADMIN 可以启停模型，配置参数能力和每张输出预留字节。模型 ID 必须来自 New API 可见模型或明确的管理员录入流程。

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
UPSTREAM_POLICY_REJECTED
UPSTREAM_RATE_LIMITED
UPSTREAM_UNCERTAIN
IDEMPOTENCY_CONFLICT
INVALID_JOB_STATE
DELETE_PENDING
```

前端按错误码决定交互，不解析上游错误字符串。
