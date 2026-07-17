# 文生图平台系统架构

## 用两个独立系统承担不同职责

New API 是身份、角色、API Key 和实际计费的唯一来源。文生图系统拥有自己的会话、任务、队列、配额和文件。两个系统只通过受保护的内部 HTTP 接口合作。

```mermaid
flowchart LR
    B["浏览器"]
    CF1["New API 公网域名"]
    CF2["文生图公网域名"]

    subgraph NA["New API 独立栈"]
        N["new-api"]
        NP[("new-api-postgres")]
        NR[("new-api-redis")]
    end

    subgraph IMG["文生图独立栈"]
        W["image-web / SvelteKit Node"]
        Q["image-worker / BullMQ"]
        IP[("image-postgres")]
        IR[("image-redis")]
        F[("image-files")]
    end

    B --> CF1 --> N
    B --> CF2 --> W
    W --> IP
    W --> IR
    W --> F
    Q --> IP
    Q --> IR
    Q --> F
    N --> NP
    N --> NR

    W -- "受保护的内部 HTTP" --> N
    Q -- "图片请求与内部 HTTP" --> N
```

隔离要求：

- 两套 PostgreSQL 不共享实例、数据库或凭据。
- 两套 Redis 不共享实例、逻辑库或 Key 空间。
- 两套系统不共享 session、Cookie 密钥或文件卷。
- 共享 Docker 网络只连接 `new-api`、`image-web` 和 `image-worker`。
- PostgreSQL、Redis 和文件存储不加入共享网络。
- 浏览器不能访问 New API Docker 内网地址。
- 文件卷根由部署预先创建为 `0700`，只挂载给受控的 image-web/image-worker；同 UID 卷写权限属于可信组件边界，不向不可信 sidecar 开放。

## 让每个组件只掌握必要信息

| 组件 | 可以掌握 | 不能掌握或持久化 |
| --- | --- | --- |
| Svelte 文生图浏览器 | 用户信息、Key 元数据、`token_id`、任务和图片 ID | 真实 API Key、真实文件路径、内部地址 |
| image-web | Svelte 会话、用户角色、任务元数据、配置 | 真实 API Key、New API session |
| image-worker | 单次任务执行期间的真实 API Key | 长期 Key、其他用户会话、管理设置写权限 |
| New API | 用户、角色、Token、扣费日志、SSO 票据和 binding | 文生图文件和文生图数据库 |
| image-postgres | 文生图用户镜像、会话 token/CSRF 摘要、server binding、任务、配额、文件元数据 | 真实 API Key、New API 密码 |
| image-redis | BullMQ 状态、短期锁和限流数据 | 权威任务历史、长期会话、真实 API Key |

服务间使用两把独立密钥：

- SSO 服务密钥：供 `image-web` 兑换票据、验证用户和读取 Token 元数据。
- Worker 服务密钥：供 `image-worker` 在执行前读取真实 Key 和查询扣费日志。

密钥通过文件挂载提供给容器，应用只读取 `*_FILE` 路径。首期不把密钥值放进环境变量或管理页面。
New API 每次验签同时验证两个密钥文件确实不同；同路径、同 inode 或相同内容都 fail closed。`image-web` 不解析也不挂载 Worker 密钥，Worker 容器不挂载 Web 密钥。

Svelte 还需要 `NEW_API_BOOTSTRAP_INTERNAL_URL`。它是部署时提供的恢复地址，只用于登录握手和持久化配置失效后的管理员恢复；普通生成始终使用 SUPER_ADMIN 保存并测试通过的内网地址。

## 通过一次性票据建立 Svelte 会话

```mermaid
sequenceDiagram
    participant U as 浏览器
    participant N as New API
    participant R as New API Redis
    participant W as image-web
    participant P as image-postgres

    U->>N: GET /api/image-sso/authorize
    N->>N: 仅 session 鉴权并实时读取数据库用户
    N->>R: 保存 login-init 摘要，TTL 60 秒
    N-->>U: 302 到 Svelte /auth/start?request=...
    U->>W: GET /auth/start?request=...
    W->>W: 生成 state，保存 HttpOnly state Cookie
    W->>N: bootstrap 内网绑定 request + state 摘要
    N-->>W: 固定 New API 公网 authorize URL
    W-->>U: 303 回 New API authorize
    U->>N: GET authorize?request=...&state=...
    N->>R: 消费 login-init，保存绑定 state 的票据
    N-->>U: 302 到 Svelte /auth/callback?ticket=...&state=...
    U->>W: GET /auth/callback?ticket=...&state=...
    W->>W: 常量时间验证 state Cookie
    W->>N: bootstrap 内网兑换票据 + SSO HMAC
    N->>R: 原子读取并删除票据
    N-->>W: 用户快照 + session_binding
    W->>N: 用 user_id + binding 再做 fresh verify
    N-->>W: 实时有效用户
    W->>P: auth_version CAS + tombstone 检查 + 创建会话
    W-->>U: 设置 HttpOnly Cookie，303 到 /
```

票据使用 256 位以上的不可预测随机值。它是一次性 opaque token，不承载可由浏览器解码的用户信息。

New API 为自身 session 生成独立的 256 位 binding：签名 session Cookie 和 Redis Key 只保存 binding 的 SHA-256 reference，New API 一侧的原始 binding 只存在 Redis value，并经 HMAC 服务接口交给 Svelte 服务端；Svelte 只在自己的 PostgreSQL 服务端会话记录中保存它，用于后续复验。binding 使用 9 小时滑动 TTL，比本地 8 小时不活动过期多 1 小时余量；authorize 创建或续期 binding，exchange 和有效用户复验也会续期。

New API 的集成路由要求自己的 Redis 可用。Redis 未配置或运行异常时，不得退化为进程内 ticket/nonce 存储，因为多实例和重启会破坏一次性语义。

Svelte 会话规则：

- Cookie 只保存随机 session token。
- PostgreSQL 只保存 session token 的密码学哈希。
- 每次 SSO 兑换后都以 binding 再做 fresh verify，不能直接信任票据中的用户快照。
- 会话在成功认证活动后滑动到 8 小时；达到 5 分钟边界时通过 New API 内部接口 fresh verify，临时故障不续期也不永久撤销。
- SSO commit、每次可接受的成功复验以及用户/binding 撤销都会推进 `auth_version`；SSO 再以该版本 CAS 和 binding SHA-256 tombstone 阻止旧回调复活，冲突最多重新 fresh verify 一次。
- 角色下降时立即按新角色授权；复验发现升权时仍推进验证 fence，但保留本地较低角色，角色上升必须重新 SSO。用户无效时撤销全部会话，binding 无效时只撤销共享该 binding 的会话。
- `expires_at`、`last_seen_at`、`last_verified_at` 只允许单调前进；fast touch 和成功复验后都重新读取用户镜像，避免并发降权后返回旧角色。
- 回调成功后立即跳转到无票据 URL，并发送 `Referrer-Policy: no-referrer`。
- `/api/v1/me` 通过同源 JSON 返回当前 CSRF 原始 token；PostgreSQL 只保存其哈希，前端只放内存。

## 在提交阶段完成校验和空间预留

```mermaid
sequenceDiagram
    participant U as 浏览器
    participant W as image-web
    participant N as New API
    participant P as image-postgres
    participant R as image-redis
    participant F as image-files

    U->>W: POST /api/v1/jobs（流式 multipart）
    W->>W: 验证 session、CSRF、传输上限、文件和参数
    W->>F: 随机 job/file ID 写入已验证的最终输入键
    W->>N: 内网验证用户、Token 归属和可用模型
    W->>P: 用户锁 + admission 事务，创建 queued outbox
    W->>R: 尽力投递 BullMQ job_id
    W-->>U: 202 Accepted + job_id
```

提交使用幂等键。同一用户用相同幂等键和相同请求重试时返回原任务；相同幂等键对应不同请求时返回冲突，防止浏览器重发造成重复计费。重放用的 fingerprint 不包含文件名和客户端 MIME，参考图内容摘要顺序则必须保留。

流式解析期间使用随机 job/file UUID 将已验证输入写入最终私有键，再进入 PostgreSQL admission。参数、Token、模型、配额、队列或事务的明确失败删除本次新文件；事务提交后才把文件视为任务所有。COMMIT 回应丢失且无法证明最终结果时不删除文件，用户以同一幂等键和完全相同的请求重试。

admission 事务使用固定锁顺序：用户级 PostgreSQL advisory transaction lock → 有效用户行 → 幂等记录 → `storage_accounts FOR UPDATE` → 可选的 `user_storage_quotas FOR SHARE` → `app_settings FOR SHARE` → `model_capabilities FOR SHARE`。此后在同一锁域内检查排队数、动态输出上限和配额，再插入任务、输入元数据并更新账户。用户没有 `user_storage_quotas` 行时按 `inherit` 处理，使用全局默认配额；该情况不是数据损坏。

PostgreSQL 已提交的 `queued` 行同时是 durable outbox 和状态事实。Redis/BullMQ 只是可恢复的交付层：立即投递失败时，新任务仍返回 202，幂等重放仍返回 200，协调器后续补投。

## Worker 只在执行时取得真实 Key

```mermaid
sequenceDiagram
    participant Q as image-worker
    participant P as image-postgres
    participant N as New API
    participant F as image-files

    Q->>P: 原子领取 queued，创建 attempt_id + request_id
    Q->>N: 携五元组再次验证用户和 token_id
    N->>N: Redis 登记一次性 relay binding
    N-->>Q: 短暂返回真实 Key并回显 request_id
    Q->>P: 提交本地 dispatch fence
    Q->>N: 携三条 X-Image-* 头请求 generations/edits
    N->>N: 原子消费 binding，固定并回显 request_id
    N-->>Q: 图片结果与 X-Oneapi-Request-Id
    N->>N: 同步计费/退款结束后写 completion marker
    Q->>F: 原子写入生成文件
    Q->>P: 原子保存图片、结算配额、标记 succeeded 并创建 pending 计费记录
    Q->>N: 后台按 request_id 查询已完成请求的实际扣费日志
    Q->>P: 异步更新扣费元数据，不保存 Key
```

Worker 读取 Key 后不能记录请求头、完整 SDK 配置或未经清洗的异常对象。真实 Key 只存在于当前 Key 消费回调和对应 `Authorization` 头生命周期。图片响应既可能包含 base64，也可能包含临时 URL；临时 URL 只能由 Worker 下载，并执行固定 IP、大小、内容类型和禁重定向限制。单个结果/对象最大 100 MiB，编码 JSON envelope 聚合最大 160 MiB；多图仍受聚合上限约束。

每次上游尝试单独写入 `job_attempts`。一个任务可以有多个 `request_id` 和多笔 consume/refund 日志，不能只在任务行保存最后一次调用。

## 用 PostgreSQL 约束任务状态

```mermaid
stateDiagram-v2
    [*] --> queued
    queued --> processing: Worker 原子领取
    queued --> cancelled: 用户取消
    queued --> failed: Key 或参数失效
    processing --> succeeded: 文件与配额结算成功
    processing --> failed: 明确的业务失败
    processing --> uncertain: 请求发出后超时或断线
    processing --> cancelled: 尽力取消，迟到结果丢弃
    uncertain --> queued: 用户确认手动重试，创建新任务
    failed --> queued: 用户手动重试，创建新任务
```

“手动重试”不会把原任务改回 `queued`，而是创建带 `retry_of_job_id` 的新任务。原任务保留其计费和故障证据。

状态转换必须使用带旧状态条件的 SQL 更新。例如，只有 `queued` 可以被领取为 `processing`。这能阻止两个 Worker 同时执行同一任务。

## 根据是否可能重复计费决定重试

| 失败位置 | 自动重试 | 目标状态 |
| --- | --- | --- |
| DNS、配置或本地明确未连接错误，无可信 marker | 禁止 | 清除 fence，attempt=`not_forwarded`、job=`failed`，不建计费查询 |
| New API 明确标记未转发的 429/502/503 | 最多 2 次，带退避 | 仍失败则 `failed` |
| 无“未转发”标记的 429/502/503 | 禁止 | `uncertain` |
| 请求已发送后断线 | 禁止 | `uncertain` |
| 30 分钟内部超时 | 禁止 | `uncertain` |
| Key 被删除、禁用或过期 | 禁止 | `failed` |
| 上游内容安全拒绝 | 禁止 | `failed` |
| 文件落盘失败 | 不重新调用上游 | 保留可恢复信息并进入 `failed` 或人工处理 |

每个任务最多 3 个 attempt。每次上游调用都预先生成独立的 canonical UUID v4/v7 attempt ID 和 `img_<UUID v4/v7>` request ID，并记录时间。错误信息必须经过分类和清洗，不能保存完整上游响应。

New API 的 `X-Image-Relay-State: not_forwarded` 只能由一次性 relay binding 已验证、但请求尚未越过 `adaptor.DoRequest` 边界的受控错误路径写入；越过边界后永久移除。Worker 只有在该精确 marker 与 429/502/503 同时出现时才自动重试，不能根据普通网络错误、单独状态码或错误文本自行推断。

## 把 PostgreSQL 作为队列恢复来源

BullMQ 负责高效排队，但不是权威任务历史。

- Worker 启动时把超过租约时间仍为 `processing` 的任务转为 `uncertain`。
- 协调器定期查找 PostgreSQL 中没有对应 BullMQ job 的 `queued` 任务并重新投递。
- Redis 丢失后可以从 PostgreSQL 恢复排队任务。
- 恢复扫描按 `(created_at, id)` keyset 分页遍历全部 queued，不能让前一页仍存在的任务饿死后续缺失任务。
- Redis 启用 AOF 可以减少重启丢失，但不能替代 PostgreSQL 恢复逻辑。
- 已经进入 `uncertain` 的任务不会自动重新投递。
- BullMQ/Redis 维护队列级全局并发槽位，使默认并发 4 在多个 Worker 副本之间共同生效。

## 用文件状态和数据库状态共同保护结果

输入文件在流式解析中完成签名、解码和尺寸校验，用随机最终键不覆盖写入；数据库 admission 明确失败时补偿删除。生成输出仍采用“临时文件写入、校验、原子提交、数据库结算”的顺序。数据库只保存相对存储键，任何接口都不能返回宿主机路径。

文件生命周期：

```text
上传输入 -> 临时输入文件 -> 任务终态后 24 小时删除
生成响应 -> 临时输出文件 -> 校验并原子提交 -> 长期结果文件
用户删除 -> pending_delete -> 文件删除成功 -> 释放配额
```

图片内容通过鉴权接口流式返回。下载响应使用明确的 MIME、`Content-Disposition`、`X-Content-Type-Options: nosniff` 和私有缓存策略。

## 在一个事务中维护配额

配额账户包含实际使用量、临时文件量和预留量。提交任务时锁定用户账户行，检查：

```text
实际使用 + 临时文件 + 已预留 + 本次输入 + 本次输出预留 <= 有效配额
```

有效配额优先使用用户覆盖值，否则使用全局默认值。无限制用户跳过上限比较，但仍记录实际字节。

如果实际输出超过预留，任务仍提交成功并把账户标记为超额；后续提交被拒绝，直到用户删除文件或管理员提高配额。

## 限制配置地址形成的 SSRF 风险

保存和请求 New API 地址时执行以下检查：

- 公网 origin 必须是 HTTPS。
- 内网地址必须解析为允许的 Docker 服务名或私有网络地址。
- 阻止 loopback、link-local、云元数据地址和地址解析变化导致的绕过。
- 每次连接都校验最终目标，不自动跟随重定向。
- `Authorization` 只能发往配置的精确 origin。
- 管理员连接测试使用无 Key 的状态接口；涉及 Key 的测试由 Worker 服务身份执行。

## 让 Cloudflare 只处理短生命周期请求

文生图公网子域名可以启用 Cloudflare 代理，但浏览器请求必须满足：

- 任务提交在完成本地校验和 PostgreSQL `queued` 持久化后立即返回，不等待 Redis 投递或上游生成。
- 状态轮询是短请求。
- 图片内容是已经生成的本地文件流。
- 上游 30 分钟超时只存在于 Worker 到 New API Docker 内网链路。

## 通过顶层导航完成跨子域退出

New API 先结束自己的 session，再让浏览器顶层导航到配置好的 Svelte `/auth/logout`。Svelte 清除当前会话后只重定向到数据库中保存并校验过的 New API 公网 origin。整个流程不使用 CORS fetch，也不接受查询参数中的任意 `return_to`。

New API session 还持有一个只在服务端流转的随机 binding；退出时先清理并保存 New API session，再尽力撤销该 binding。即使 Redis 暂时不可用，本地 session 清理和顶层 Svelte logout 仍继续执行。联动导航失败时，Svelte 的 5 分钟复验会携带 binding；binding 已撤销则只清理该 New API session 对应的本地会话，用户被禁用或删除才清理全部本地会话。

## 区分存活、就绪和生成暂停

- liveness 只证明进程事件循环可响应。
- readiness 检查 PostgreSQL、文生图 Redis 和文件卷，供流量入口判断服务能否提供基本页面、历史和管理能力。
- New API 生成地址无效或 `generation_service_paused = true` 只阻止新任务，不让 readiness 失败；管理员必须仍能登录并修复配置。
- New API 集成自己的 Redis 不可用时，SSO/内部接口返回 503，但不能让 New API 其他既有功能被文生图集成拖垮。

## 保持首期部署方式中立

首期要求提供标准 Docker 镜像和通用 Compose 开发环境，但不写死 1Panel 路径、面板字段或反向代理操作。后续 1Panel 编排只负责把已定义的服务、卷、密钥和网络映射到实际 VPS，不改变应用契约。
