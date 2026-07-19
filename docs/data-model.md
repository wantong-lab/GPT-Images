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
```

`max_outputs_per_job` 只能配置为 1 到 10；请求 schema、模型能力和数据库任务行都使用相同的绝对上限。

HMAC 密钥不属于 `app_settings`。文生图平台使用互相隔离的 Web/Worker 持久卷保存运行时明文，并使用初始化期临时配对卷提供一次性副本；New API 使用自己的持久化 Secret 卷保存配对后的明文。业务数据库只允许保存配置状态和不可逆指纹。

三个 New API 地址、集成状态和生成暂停不再使用独立的松散设置键；它们进入下面的单例控制行和版本表，以便 admission、Worker claim、availability 变化和候选提升使用同一锁与 revision。升级时旧设置只作为一次性迁移来源。

## 用版本化状态恢复跨系统配置提升

### `integration_control`

单例行保存已确认状态和五个正交维度：

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `singleton` | boolean PK | 固定为 true |
| `lifecycle` | text | `unconfigured` 或 `paired` |
| `current_revision` | bigint nullable | 双方已完成 ACK 的唯一当前 revision |
| `candidate_phase` | text | `none`、`draft`、`probing`、`prepared`、`committing`、`awaiting_ack` 或 `failed` |
| `availability` | text | `unknown`、`available` 或 `unavailable` |
| `availability_epoch` | bigint | 每次可用性变化递增，用于 admission/dispatch fence |
| `generation_service_paused` | boolean | 管理员主动暂停，自动恢复不得清除 |
| `break_glass_phase` | text | `inactive`、`issued`、`authenticated`、`consumed` 或 `expired` |
| `updated_at` | timestamptz | 最近状态变化时间 |

`lifecycle = paired` 时 `current_revision` 必须非空；`unconfigured` 时 normal SSO、提交和 Worker dispatch 必须关闭。候选失败只改变候选阶段，不能改 current revision、availability 或 pause。submission admission、Worker claim 和 availability 转换按统一锁顺序锁定该行。

### `integration_revisions`

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `revision` | bigint PK | `image-web` 分配、双方共同持久化的严格递增 integration revision |
| `promotion_id` | uuid unique | 跨系统幂等事务标识 |
| `expected_current_revision` | bigint nullable | prepare 的 CAS 前置条件 |
| `remote_offer_id` | uuid nullable unique | 驱动本次 promotion 的已接收 New API offer；平台本地地址更新可为空 |
| `new_api_candidate_version` | bigint | New API 对应 candidate/current manifest 版本 |
| `svelte_public_url` | text | New API 端提供的规范化 Svelte URL 快照 |
| `public_url` | text | New API 公网候选地址 |
| `web_url` | text | New API Web 候选地址 |
| `worker_url` | text | New API Worker 候选地址 |
| `candidate_digest` | bytea | 规范化候选快照摘要 |
| `promotion_nonce` | bytea | 32 字节非秘密幂等盐；双方持久化原值以便重启后恢复同一 promotion |
| `web_key_fingerprint` | bytea | Web 密钥不可逆指纹 |
| `worker_key_fingerprint` | bytea | Worker 密钥不可逆指纹 |
| `phase` | text | `draft`、`probing`、`prepared`、`commit_decided`、`committed`、`acked`、`failed` 或 `expired` |
| `prepare_receipt` | jsonb nullable | 不含秘密的不可变 prepare 回执 |
| `commit_receipt` | jsonb nullable | 不含秘密的不可变 commit 回执 |
| `commit_decided_at` | timestamptz nullable | 一旦存在只允许向前恢复 |
| `expires_at` | timestamptz | 未 commit promotion 的十分钟租约 |
| `created_at` | timestamptz | 创建时间 |
| `updated_at` | timestamptz | 最近推进时间 |

同一时刻最多一个未决 promotion。promotion nonce 不是凭据，必须进入 candidate digest 和 HMAC body；数据库泄漏该值不能绕过服务密钥签名。candidate digest 覆盖协议版本、双方 installation ID、shared integration revision、expected acknowledged revision、双方本地 candidate row version、三个 New API 地址、Svelte URL 和两个密钥指纹；候选变化必须分配新 promotion identity。New API 维护同一 revision 高水位但不独立分配。commit decision 后即使租约过期也不能回滚或被更高 revision 覆盖。

### `integration_remote_offers`

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `offer_id` | uuid PK | New API durable outbox 的幂等投递 ID |
| `new_api_installation_id` | text | 远端固定安装标识，使用严格 UUID 格式校验 |
| `new_api_candidate_version` | bigint | 远端候选版本 |
| `expected_current_revision` | bigint nullable | 远端创建候选时观察到的当前 revision |
| `svelte_public_url` | text | 规范化远端候选 URL |
| `web_key_fingerprint` | bytea | 不可逆 Web 指纹 |
| `worker_key_fingerprint` | bytea | 不可逆 Worker 指纹 |
| `manifest_digest` | bytea | 规范化 offer 摘要 |
| `phase` | text | `received`、`consumed`、`superseded` 或 `expired` |
| `expires_at` | timestamptz | 远端 offer 有效期 |
| `received_at` | timestamptz | 首次接收时间 |

Svelte 的 candidate-offer 接口按 `offer_id + manifest_digest` 幂等。相同 offer 重投返回同一接收回执；相同 ID 不同摘要或低于已见远端版本必须拒绝。该表不保存 HMAC 明文、用户信息或 Ticket。

### `integration_probe_requests`

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `id` | uuid PK | probe 请求 ID |
| `revision` | bigint FK | 精确候选 revision |
| `kind` | text | `public`、`web` 或 `worker` |
| `state` | text | `pending`、`leased`、`succeeded`、`failed` 或 `expired` |
| `candidate_digest` | bytea | 防止旧结果验证新候选 |
| `lease_owner` | text nullable | Worker probe 租约持有者 |
| `lease_expires_at` | timestamptz nullable | 可恢复租约 |
| `result_code` | text nullable | 清洗后的稳定结果 |
| `finished_at` | timestamptz nullable | 终结时间 |

同一 revision/kind 只有一个有效结果。`image-web` 不能读取 Worker runtime key，只能创建 Worker probe 并轮询本表的持久化结果。

### `initialization_credentials`, `setup_sessions`, `recovery_credentials` 和 `recovery_sessions`

- credential 表只保存随机 token digest、epoch、状态、过期/消费/废止时间和审计时间；session 表只保存随机 Cookie token digest、CSRF digest、关联 credential/epoch、过期/撤销时间。
- `initialization_credentials` 还保存 `pairing_bundle_viewed_at`。同一 epoch 只能原子设置一次；commit decision 前 Web 重启创建新 epoch 并允许一次新的 view，但不重新生成 runtime key。
- 初始化 token 交换在同一事务把 credential 改为 consumed 并创建 30 分钟 `setup_sessions`；replay 不能创建第二个 session。
- 初始化凭据只在 lifecycle `unconfigured` 且尚无 commit decision 时可用；首次 commit decision 必须在同一事务撤销所有初始化凭据/session 并写入永久关闭标记。此后的 `committing/awaiting_ack` 重启只能对账，不能轮换或重新签发。
- `recovery_credentials` 使用发行 epoch/CAS 让新 token supersede 全部旧 token。原子消费只创建一个 15 分钟 `recovery_sessions`；ACK 成功在同一事务撤销 session 并把 break-glass 状态置为 consumed。
- 四张表都不保存 token/CSRF/Cookie 明文；setup/recovery session 不能关联 `user_sessions` 或继承用户角色。

### `queue_wakeup_outbox`

availability 变为可用时，在同一事务中递增 epoch 并插入唯一 (`availability_epoch`) 的 wake-up 行。协调器使用租约和完成时间幂等消费；Redis 通知丢失后仍能从本表和 PostgreSQL queued keyset 全量恢复。

### `model_capabilities`

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `model_id` | text PK | New API 模型 ID |
| `enabled` | boolean | 是否向文生图用户开放 |
| `display_name` | text | 页面名称 |
| `capabilities` | jsonb | 支持的质量、尺寸、格式、背景等白名单及版本化任意尺寸策略 |
| `reservation_bytes_per_output` | bigint | 单张输出预留值，默认 50 MiB |
| `updated_by` | uuid | 最近操作者 |
| `updated_at` | timestamptz | 更新时间 |

`capabilities` 必须通过版本化 schema 校验，不能把任意 JSON 直接传给上游。V1 仅允许固定 `size` 白名单；V2 必须提供闭合的 `size_policy`，最终任务仍只持久化具体 `WIDTHxHEIGHT`，因此不需要新增任务列或数据库迁移。

### `model_catalog_state`

单例行保存 `catalog_version`、`enabled_model_count` 和 `updated_at`。模型新增、能力修改和启停事务先 `FOR UPDATE` 此行并检查 expected version；成功后递增一次版本、重新计算启用数并在同一事务写 readiness outbox。

### `model_sync_previews`

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `id` | uuid PK | preview ID |
| `actor_user_id` | uuid FK | 发起 ADMIN/SUPER_ADMIN |
| `token_id` | bigint | 该管理员自己的 New API Token |
| `base_catalog_version` | bigint | preview 时 catalog CAS 基线 |
| `source_model_ids` | jsonb | 排序去重后的模型 ID 数组，不含 Key |
| `source_digest` | bytea | 规范化模型集合摘要 |
| `idempotency_key` | uuid | actor 范围幂等键 |
| `state` | text | `ready`、`applied`、`expired` 或 `superseded` |
| `expires_at` | timestamptz | 十分钟过期 |
| `applied_catalog_version` | bigint nullable | 成功 apply 后的版本 |
| `created_at` | timestamptz | 创建时间 |

unique(`actor_user_id`, `idempotency_key`)。apply 前重新验证 Token 归属/状态及 source digest；只把新 ID 插入为 pending/disabled，现有和 not-returned 模型不改。

### `model_readiness_outbox`

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `event_id` | uuid PK | 发送幂等 ID |
| `integration_revision` | bigint | 发送时已确认 revision |
| `catalog_version` | bigint | 单调模型目录版本 |
| `enabled_model_count` | integer | 当前启用模型数 |
| `ready` | boolean | 必须等于 `enabled_model_count > 0` |
| `valid_until` | timestamptz | New API USER 门禁最多十分钟租约 |
| `state` | text | `pending`、`leased`、`delivered` 或 `failed` |
| `attempt_count` | integer | 投递次数 |
| `next_attempt_at` | timestamptz | 退避时间 |
| `delivered_at` | timestamptz nullable | 已确认时间 |
| `terminal_at` | timestamptz nullable | 进入 `delivered/failed` 的时间；非终态必须为空 |

模型事务和至少每五分钟一次的心跳都 durable 写 outbox。租约、`SKIP LOCKED` 投递器与周期扫描共同保证多副本和重启恢复；终态事件从 `terminal_at` 起保留 24 小时后按每轮最多 1000 条清理，旧 pending 行刚转为 failed 时不会立即删除。New API 缺失或过期 readiness 时只隐藏 USER 入口，不隐藏 ADMIN/SUPER_ADMIN 修复入口。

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

新任务 admission 使用固定锁顺序：`integration_control FOR SHARE` → 用户级 advisory transaction lock → 有效用户 → 幂等记录 → `storage_accounts FOR UPDATE` → 可选的 `user_storage_quotas FOR SHARE` → `app_settings FOR SHARE` → `model_capabilities FOR SHARE`。先在控制行检查 lifecycle、acknowledged revision、availability epoch 和管理员暂停。availability 转换只以该行 `FOR UPDATE` 开始且不获取用户锁；Worker claim 和 transport 前复验也先锁控制行，再锁任务/attempt。所有 Web/Worker 路径必须遵守这一个顺序。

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
| `attempt_count` | smallint | `retry_budget_consumed = true` 的业务 attempt 数，最多 3 |
| `deferred_reason` | text nullable | 例如 `integration_unavailable`；保持 queued 时的非失败原因 |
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
| `integration_revision` | bigint | 领取时的已确认集成 revision |
| `availability_epoch` | bigint | 领取时的可用性 epoch |
| `retry_budget_consumed` | boolean | 是否计入任务最多 3 次业务 attempt |
| `request_dispatched_at` | timestamptz nullable | Worker 打开图片 transport 前已提交的本地 dispatch fence；可信 `not_forwarded` 后清空 |
| `http_status` | integer nullable | 清洗后的状态码 |
| `error_code` | text nullable | 稳定错误码 |
| `started_at` | timestamptz | 开始时间 |
| `finished_at` | timestamptz nullable | 结束时间 |

约束：unique(`job_id`, `attempt_number`)。availability 门禁在 attempt 创建前关闭时不插入本表；创建后但 transport 可证明未打开的竞态允许 `not_forwarded` 且 `retry_budget_consumed = false`。一旦 transport 被调用，该值必须为 true，即使 New API 随后返回可信 `not_forwarded` marker。该表不保存 Key、Authorization、请求体或原始错误。

过期 `processing` 的恢复按 fence 判定，而不是按 job 状态一律转 `uncertain`：无 attempt/fence 时在 relay binding 过期或撤销后回到 `queued`；存在无 fence attempt 时将其终结为非预算 `not_forwarded` 后回队；存在 `request_dispatched_at` 时才进入 `uncertain`。恢复更新必须同时匹配旧 lease owner/expiry，避免仍存活 Worker 与恢复器并发执行。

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
