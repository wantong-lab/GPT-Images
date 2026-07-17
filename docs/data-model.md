# 文生图平台数据模型

PostgreSQL 保存权威业务状态，Redis 只负责队列、短期锁和限流。所有时间使用 `timestamptz`，所有容量使用 `bigint` 字节数，所有主键使用不可预测 UUID，New API 原始用户和 Token ID 使用 `bigint`。

## 不在文生图数据库保存 New API 凭据

以下内容禁止写入任何表或 Redis：

- 真实 API Key。
- New API 密码或 session Cookie。
- 服务 HMAC 密钥。
- 完整上游 Authorization 请求头。
- 未经清洗的上游错误响应。

可以保存 `token_id`、脱敏 Key、`request_id` 和实际扣费元数据。

## 用用户镜像承载本地授权和偏好

### `user_profiles`

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `id` | uuid PK | 文生图内部用户 ID |
| `new_api_user_id` | bigint unique | New API 用户 ID |
| `username` | text | 最近同步的用户名 |
| `role` | smallint | `1`、`10` 或 `100` |
| `status` | smallint | 最近同步的 New API 状态 |
| `last_token_id` | bigint nullable | 用户最后选择的 Token ID |
| `last_verified_at` | timestamptz | 最近一次已接受的 New API 状态校验，只能单调前进 |
| `auth_version` | bigint | 用户身份写入与撤销的 CAS fence，从 1 开始递增 |
| `created_at` | timestamptz | 创建时间 |
| `updated_at` | timestamptz | 更新时间 |

约束：

- `new_api_user_id` 全局唯一。
- `role` 只能是受支持角色。
- `auth_version` 必须大于 0。
- 本地角色只能由 New API 同步，不能通过 Svelte 管理接口直接提升。

## 只保存会话 token 的哈希

### `user_sessions`

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `id` | uuid PK | 会话记录 ID |
| `token_hash` | bytea unique | 随机 Cookie token 的 SHA-256 哈希 |
| `user_id` | uuid FK | `user_profiles.id` |
| `csrf_hash` | bytea | CSRF token 哈希 |
| `session_binding` | text | 仅服务端流转的 New API opaque binding；允许同一 binding 对应多个本地会话 |
| `expires_at` | timestamptz | 8 小时滑动过期时间，只能单调前进 |
| `last_seen_at` | timestamptz | 最近活动时间，只能单调前进 |
| `last_verified_at` | timestamptz | 该会话最近成功复验时间，只能单调前进 |
| `revoked_at` | timestamptz nullable | 撤销时间 |
| `created_at` | timestamptz | 创建时间 |

建议索引：

- unique(`token_hash`)
- (`user_id`, `revoked_at`, `expires_at`)
- (`session_binding`) where not null，用于按 New API session 粒度撤销
- (`expires_at`) 用于清理

Cookie 原值只存在于浏览器和当前请求内存。`session_binding` 只保存在 Svelte 服务端数据库和请求内存，用于 5 分钟复验，不能返回浏览器或写入日志；日志也不能记录 Cookie 或 token 哈希。

### `session_binding_revocations`

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `user_id` | uuid PK/FK | binding 所属的本地用户 |
| `binding_hash` | bytea PK | 原始 binding 的 SHA-256，固定 32 字节 |
| `revoked_at` | timestamptz | 最近一次确认撤销的时间 |

该表是 binding 级持久化 tombstone，只保存 SHA-256，不保存原始 binding。binding 被 New API 拒绝时，在同一用户级事务锁下推进 `auth_version`、upsert tombstone，并撤销该用户所有匹配原始 binding 的本地会话；重复撤销使用较新的 `revoked_at`。

用户级撤销不另存原始 binding：它把 `user_profiles.status` 置为无效、单调推进 `last_verified_at` 和 `auth_version`，并撤销该用户全部会话。SSO 提交在同一把用户锁下要求 `auth_version` 与 fresh verify 前读取的 fence 相同且 binding tombstone 不存在，再原子更新用户镜像、推进版本并插入会话；这同时阻止并发用户撤销和 binding 撤销被旧 SSO 复活。

普通 touch 使用 `GREATEST` 更新 `expires_at` 和 `last_seen_at`；每次可接受的成功复验还以 `GREATEST` 推进两层 `last_verified_at`，并推进 `auth_version`。角色通过条件更新只允许保持或降低；升权复验保留当前本地角色，但仍推进验证时间和版本 fence。完成 touch 或复验后都重新联表读取 `user_profiles`，不能用操作前缓存的角色授权。

## 用设置表保存可审计的运行参数

### `app_settings`

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `key` | text PK | 稳定配置键 |
| `value` | jsonb | 经过 schema 校验的值 |
| `updated_by` | uuid nullable | 操作者 |
| `updated_at` | timestamptz | 更新时间 |
| `version` | bigint | 乐观锁版本 |

首期配置键：

```text
default_quota_bytes
retention_days
per_user_running_limit
per_user_queued_limit
worker_concurrency
max_outputs_per_job
new_api_public_url
new_api_internal_url
generation_service_paused
```

`max_outputs_per_job` 只能配置为 1 到 10；请求 schema、模型能力和数据库任务行都使用相同的绝对上限。

HMAC 密钥不属于 `app_settings`，只能从容器密钥文件读取。

### `model_capabilities`

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `model_id` | text PK | New API 模型 ID |
| `enabled` | boolean | 是否向文生图用户开放 |
| `display_name` | text | 页面名称 |
| `capabilities` | jsonb | 支持的质量、尺寸、格式、背景等白名单 |
| `reservation_bytes_per_output` | bigint | 单张输出预留值，默认 50 MiB |
| `updated_by` | uuid | 最近操作者 |
| `updated_at` | timestamptz | 更新时间 |

`capabilities` 必须通过版本化 schema 校验，不能把任意 JSON 直接传给上游。

## 单独维护配额策略和实时账户

### `user_storage_quotas`

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `user_id` | uuid PK/FK | 用户 |
| `mode` | text | `inherit`、`fixed` 或 `unlimited` |
| `quota_bytes` | bigint nullable | `fixed` 时的上限 |
| `updated_by` | uuid nullable | 管理员 |
| `updated_at` | timestamptz | 更新时间 |

约束：

- `fixed` 必须有非负 `quota_bytes`。
- `inherit` 和 `unlimited` 的 `quota_bytes` 必须为空。
- 用户没有该表记录是规范的 `inherit` 表示，使用 `app_settings.default_quota_bytes`，不能当成数据损坏或无限配额。

### `storage_accounts`

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `user_id` | uuid PK/FK | 用户 |
| `result_bytes` | bigint | 已保存生成结果 |
| `temporary_bytes` | bigint | 参考图、蒙版和孤立上传 |
| `reserved_bytes` | bigint | 排队和执行中任务预留 |
| `over_quota` | boolean | 是否已经超过有效配额 |
| `updated_at` | timestamptz | 最近结算时间 |

所有容量字段必须大于等于零。定期核对任务和文件元数据的计算值，发现差异时告警，不能静默覆盖。

新任务 admission 先取用户级 advisory transaction lock，然后按固定顺序读取有效用户、幂等记录、`storage_accounts FOR UPDATE`、可选的 `user_storage_quotas FOR SHARE`、`app_settings FOR SHARE` 和 `model_capabilities FOR SHARE`。所有 Web 提交都遵守同一顺序，使用数据库 bigint 算术检查配额，不依赖 session 中的旧快照。

## 明确保存任务核心字段

### `image_jobs`

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `id` | uuid PK | 对外 job ID |
| `user_id` | uuid FK | 所有者 |
| `token_id` | bigint | 执行时使用的 New API Token ID |
| `mode` | text | `generation` 或 `edit` |
| `status` | text | 任务状态枚举 |
| `prompt` | text nullable | 删除任务后清空 |
| `model` | text | 模型 ID |
| `params` | jsonb nullable | 经过 schema 校验的图片参数；删除内容后为空 |
| `requested_outputs` | smallint | 1 到管理员上限 |
| `reservation_bytes` | bigint | 当前任务预留空间 |
| `idempotency_key` | uuid | 用户提交幂等键 |
| `request_fingerprint` | bytea | 规范化请求摘要 |
| `last_request_id` | text nullable | 最近一次 attempt 的关联 ID，仅用于快速展示 |
| `retry_of_job_id` | uuid nullable | 手动重试来源 |
| `attempt_count` | smallint | 领域 attempt 次数，包含分发前 Key 获取失败，不等同于上游已分发次数 |
| `error_code` | text nullable | 稳定错误码 |
| `error_message` | text nullable | 清洗后的用户提示 |
| `cancel_requested_at` | timestamptz nullable | 尽力取消时间 |
| `processing_started_at` | timestamptz nullable | Worker 领取时间 |
| `lease_expires_at` | timestamptz nullable | 处理租约 |
| `finished_at` | timestamptz nullable | 进入终态时间 |
| `hidden_at` | timestamptz nullable | 用户删除后从界面隐藏 |
| `created_at` | timestamptz | 创建时间 |
| `updated_at` | timestamptz | 更新时间 |

约束和索引：

- 状态只能是 `queued`、`processing`、`succeeded`、`failed`、`uncertain`、`cancelled`。
- unique(`user_id`, `idempotency_key`)。
- (`user_id`, `created_at desc`, `id desc`) 支持历史游标。
- (`status`, `created_at`) 支持协调器和清理任务。
- (`status`, `lease_expires_at`) 支持 Worker 恢复。
- (`last_request_id`) 支持快速关联，完整历史以 `job_attempts` 为准。
- `prompt` 最长 32,000 字符；实际模型限制还需由能力目录收紧。
- 已提交的 `queued` 行是 BullMQ 投递的 durable outbox；Redis 记录可以丢失和重建，不能反向覆盖该状态。

`request_fingerprint` 是带版本域隔离的 SHA-256，覆盖规范化参数、按顺序排列的参考图内容 SHA-256 和可选蒙版 SHA-256；不包含文件名、客户端 MIME、存储键或原始文件字节。`params` 只保存允许的图片 API 字段，不保存文件、Key、内部 URL 或 SDK 对象。任务内容删除后允许把它设为空。

COMMIT 返回错误后，新连接查到匹配幂等记录可确认提交；查询失败或暂时未找到都不足以证明回滚。这类结果使用 `SUBMISSION_OUTCOME_UNKNOWN`，保留本次随机存储键，由同幂等键重试和后续孤儿对账收敛，不得根据一次 missing 结果删除文件。

### `job_attempts`

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `id` | uuid PK | attempt ID |
| `job_id` | uuid FK | 所属任务 |
| `attempt_number` | smallint | 从 1 递增 |
| `request_id` | text nullable unique | New API 请求 ID |
| `status` | text | `started`、`not_forwarded`、`succeeded`、`failed` 或 `uncertain` |
| `request_dispatched_at` | timestamptz nullable | Worker 打开图片 transport 前已提交的本地 dispatch fence；可信 `not_forwarded` 后清空 |
| `http_status` | integer nullable | 清洗后的状态码 |
| `error_code` | text nullable | 稳定错误码 |
| `started_at` | timestamptz | 开始时间 |
| `finished_at` | timestamptz nullable | 结束时间 |

约束：unique(`job_id`, `attempt_number`)。该表不保存 Key、Authorization、请求体或原始错误。

## 把输入文件和生成结果分开管理

### `job_input_files`

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `id` | uuid PK | 输入文件 ID |
| `job_id` | uuid FK | 所属任务 |
| `user_id` | uuid FK | 所有者，便于权限和配额查询 |
| `kind` | text | `reference` 或 `mask` |
| `position` | smallint | 参考图顺序 |
| `storage_key` | text nullable | 相对文件键，删除后清空 |
| `original_name` | text | 清洗后的文件名；命中凭据特征时使用通用名 |
| `mime_type` | text | 后端实际检测值 |
| `size_bytes` | bigint | 实际字节数 |
| `width` | integer | 解码宽度 |
| `height` | integer | 解码高度 |
| `sha256` | bytea | 内容摘要 |
| `expires_at` | timestamptz nullable | 创建时为空，任务进入终态时设置为 24 小时后 |
| `delete_state` | text | `active`、`pending`、`deleted`、`error` |
| `created_at` | timestamptz | 创建时间 |
| `updated_at` | timestamptz | 删除状态更新时间 |
| `deleted_at` | timestamptz nullable | 实际删除时间 |

约束：每个任务最多 10 个 `reference` 和 1 个 `mask`；同一任务中未删除文件的 (`kind`, `position`) 唯一；单文件最大 10 MiB，全部输入实际字节合计最大 50 MiB。编码后 multipart 的 52 MiB 上限属于 HTTP 传输层，不写入本表。

### `generated_images`

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `id` | uuid PK | 对外 image ID |
| `job_id` | uuid FK | 来源任务 |
| `user_id` | uuid FK | 所有者 |
| `position` | smallint | 上游返回顺序 |
| `storage_key` | text nullable | 相对文件键 |
| `mime_type` | text | 实际输出 MIME |
| `size_bytes` | bigint | 实际字节数 |
| `width` | integer | 宽度 |
| `height` | integer | 高度 |
| `sha256` | bytea | 内容摘要和 ETag 来源 |
| `expires_at` | timestamptz nullable | 永久保留时为空 |
| `delete_state` | text | `active`、`pending`、`deleted`、`error` |
| `created_at` | timestamptz | 创建时间 |
| `updated_at` | timestamptz | 删除状态更新时间 |
| `deleted_at` | timestamptz nullable | 实际删除时间 |

建议索引：

- unique(`job_id`, `position`)
- (`user_id`, `created_at desc`)
- (`expires_at`) where `delete_state = 'active'`
- (`delete_state`, `updated_at`) 用于删除重试

文件路径使用内部 UUID 分层，例如 `users/<user-id>/<job-id>/<image-id>.png`。接口永远只接收和返回 `image_id`。

## 把扣费信息作为可晚到数据保存

### `job_billing_records`

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `id` | uuid PK | 计费摘要 ID |
| `job_id` | uuid FK | 任务 |
| `attempt_id` | uuid FK unique | 对应 attempt |
| `request_id` | text unique | New API 请求 ID |
| `model` | text | 实际模型 |
| `consume_quota` | bigint nullable | consume 日志之和 |
| `refund_quota` | bigint nullable | refund 日志之和 |
| `net_quota` | bigint nullable | `max(0, consume - refund)` |
| `status` | text | `pending`、`found` 或 `not_found` |
| `observed_at` | timestamptz nullable | 查到日志的时间 |
| `updated_at` | timestamptz | 更新时间 |

任务完成时日志可能尚未落库，因此扣费同步允许异步重试。一个任务可以有多个 attempt 和多笔计费摘要；缺少扣费记录不能改变图片任务的成功状态。

`pending` 和 `not_found` 的三项额度与 `observed_at` 均为空；`found` 必须同时写入 consume、refund、按两者计算的 net 以及发现时间。未找到的最近查询时间由 `updated_at` 表示。

## 用审计日志记录敏感管理操作

### `audit_logs`

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `id` | uuid PK | 审计 ID |
| `actor_user_id` | uuid nullable | 操作者；系统任务可以为空 |
| `action` | text | 稳定动作名 |
| `target_type` | text | 设置、用户、任务或图片 |
| `target_id` | text | 目标 ID |
| `reason` | text nullable | 图片排障访问必须填写 |
| `before` | jsonb nullable | 清洗后的旧值 |
| `after` | jsonb nullable | 清洗后的新值 |
| `request_id` | text | 请求关联 ID |
| `created_at` | timestamptz | 操作时间 |

审计内容禁止保存提示词、图片、API Key、session token、HMAC 和完整内部 URL 凭据。

敏感动作至少包括：

```text
settings.update
new_api_urls.update
new_api_connection.test
quota.update
model_capability.update
admin_image.access
job.delete
image.delete
retention.cleanup
```

## 在事务中预留和结算配额

提交任务的数据库顺序：

1. `SELECT ... FOR UPDATE` 锁定 `storage_accounts`。
2. 读取用户配额策略和全局默认值。
3. 计算已有使用量、临时量、预留量和本次需要量。
4. 检查是否超额。
5. 增加 `temporary_bytes` 和 `reserved_bytes`。
6. 插入 `image_jobs` 和 `job_input_files`。
7. 提交事务。
8. 提交成功后投递 Redis；失败时删除尚未纳入数据库的临时文件。

成功结算的事务顺序：

1. 锁定任务和配额账户。
2. 确认任务仍为 `processing`，且未要求取消。
3. 插入 `generated_images`。
4. 从 `reserved_bytes` 减去任务预留。
5. 把实际文件字节加入 `result_bytes`。
6. 设置 `over_quota`。
7. 把任务改为 `succeeded`。

取消或失败时只释放该任务仍持有的预留值。输入文件继续计入 `temporary_bytes`，直到实际清理成功。

## 让文件删除可以安全重试

删除分成两个阶段：

1. 数据库事务把文件改为 `pending`，并把资源从普通查询中隐藏。
2. 清理 Worker 删除实际文件，再把状态改为 `deleted`、清空 `storage_key` 并释放字节。

如果文件不存在，删除操作视为成功；如果存储失败，保持 `pending` 或标记 `error` 并退避重试。不能在文件尚未删除时先释放配额。

## Redis 不保存权威历史

文生图 Redis 允许保存：

```text
bull:image-generation:*       BullMQ 队列数据
queue:global-concurrency       跨 Worker 副本的全局并发限制
limit:user:<user-id>:*        短期限流计数
lock:cleanup:<name>           清理任务租约
csrf-bootstrap:<nonce>        必要时的短期启动数据
admin-image-access:<digest>    60 秒一次性管理员图片查看许可
```

New API 自己的 Redis 保存：

```text
image-sso:init:<digest>        60 秒两阶段登录请求与 state 摘要
image-sso:ticket:<digest>      60 秒绑定 state 的一次性票据
image-sso:binding:<digest>     9 小时滑动的 New API session -> 用户绑定；digest 是 binding SHA-256
image-service:nonce:<digest>   60 秒 HMAC 防重放 nonce
```

New API 的签名 session Cookie 也只保存 binding SHA-256 reference；该 Redis hash value 才保存原始 binding 和用户 ID。两类 Key 不能放进同一个 Redis 实例。

## 使用向前迁移并验证数据不变量

- 迁移文件不可修改已经发布的历史版本。
- 应用启动前由单独迁移命令获取 PostgreSQL advisory lock 后执行迁移。
- Worker 不负责迁移数据库。
- 新增非空列采用“允许为空、回填、加约束”的分阶段方式。
- 每次发布验证容量字段非负、任务状态合法、活动文件有存储键、已删除文件没有存储键。
- 回滚应用版本时不能自动回滚或删除数据库列；使用向前修复迁移。
