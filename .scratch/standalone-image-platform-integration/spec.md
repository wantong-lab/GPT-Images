# 文生图平台独立部署与 New API 配对规格

Status: ready-for-agent
Tracker: local-markdown

## Problem Statement

文生图平台当前把 New API bootstrap 地址、预先创建的共享 Docker 网络和宿主机服务密钥文件作为 Compose 启动前提。这使平台无法先独立部署，也造成首次配置循环：只有 New API 的 `SUPER_ADMIN = 100` 能修改集成地址，但在地址尚未配置时又无法通过 New API SSO 建立管理员会话。

现有实现还把 `image-web` 与 `image-worker` 的 New API 服务地址合并为一个字段，不能表达正式环境中公网登录、Web 内部调用和 Worker 生图调用的不同路径。New API 容器重建造成 Docker IP 变化时，也缺少无需现有 SSO 会话的受控恢复方式。

部署者需要先用 Docker Compose 启动完整、健康、数据独立的文生图平台，再通过网页完成 New API 地址和服务密钥配对。测试环境要允许三个 New API 地址都填写同一个私有 IP；正式环境要允许公网域名与两个 Docker IP 分别配置。配对失败、地址失效或模型尚未配置时，系统必须保持可管理但不能误接收无法执行的生成任务。

## Solution

文生图平台改为可独立启动的部署单元，拥有自己的 Web、Worker、PostgreSQL、Redis、图片卷和服务密钥卷，不要求 New API 容器、共享 Docker 网络或 New API 地址在启动前存在。

首次启动时，平台自动生成一次性初始化令牌以及相互独立的 Web/Worker 服务密钥。部署者从 `image-web` 日志取得初始化令牌，直接访问文生图平台首页进入受限初始化会话，在网页填写 New API 公网地址、Web 服务地址和 Worker 服务地址，并取得两把服务密钥的一次性配对副本。

New API 的 `SUPER_ADMIN` 在文生图配置页面填写 Svelte 公网地址和两把服务密钥。New API 将首次配对候选密钥写入自己的持久化 Secret 卷，数据库只保存状态和不可逆指纹。文生图平台完成公网入口、Web HMAC 和 Worker HMAC 三项探测后，由 `image-web` 协调可恢复的 `prepare -> commit -> ack` 协议：每一端只保证本地事务原子性，跨系统通过版本、幂等重试和启动对账达到最终一致。不可逆 commit decision 落库时永久关闭初始化入口和令牌轮换；取得 New API commit receipt 后销毁临时配对副本；双方确认同一配对版本后才自动开放生成。

模型能力目录不预置模型。ADMIN/SUPER_ADMIN 可以选择自己的 New API Token 同步上游模型 ID，再为待配置模型维护参数能力。New API 侧边栏入口按集成状态、角色和模型就绪状态显示。地址失效时，平台自动停止接收新任务并保留尚未发送的队列；部署者可以通过一次性 `image-recovery` 容器恢复三个 New API 地址。

## User Stories

1. As a deployment operator, I want to start the complete image generation platform before New API is available, so that deployment order is not coupled.
2. As a deployment operator, I want the image generation platform to own its PostgreSQL, Redis, image storage and sessions, so that it never shares state with New API.
3. As a deployment operator, I want Compose to start without a bootstrap New API URL, so that a missing integration address does not block deployment.
4. As a deployment operator, I want Compose to start without a pre-existing shared Docker network, so that independent container networks remain supported.
5. As a deployment operator, I want the platform readiness check to stay healthy while integration is unconfigured, so that I can distinguish a healthy platform from an incomplete integration.
6. As a deployment operator, I want an initialization token generated automatically on first start, so that I do not create a token file or environment variable manually.
7. As a deployment operator, I want the initialization token shown once in `image-web` logs, so that I can retrieve it from 1Panel after deployment.
8. As a deployment operator, I want restarting `image-web` before any commit decision to rotate the initialization token, so that a lost log can be recovered safely.
9. As a deployment operator, I want a rotated initialization token to preserve address drafts, so that a restart does not discard configuration work.
10. As an initialization operator, I want the unconfigured platform homepage to show the initialization login, so that I do not need to know a hidden setup path.
11. As an initialization operator, I want the initialization credential to create only a restricted setup session, so that it cannot expose users, jobs, images, quotas or normal administration.
12. As an initialization operator, I want to enter a New API public address, Web service address and Worker service address separately, so that testing and production topologies are both supported.
13. As a test operator, I want all three New API address fields to accept the same private IP and port, so that a single-IP test deployment works.
14. As a production operator, I want the New API public address to use a public domain while Web and Worker use Docker IPs, so that browser login and server calls take the intended routes.
15. As a production operator, I want Web and Worker addresses to remain separate even when their current values match, so that they can diverge later without a schema change.
16. As an initialization operator, I want failed candidate addresses saved as a draft, so that I can finish networking later without activating unsafe values.
17. As an initialization operator, I want drafts excluded from SSO, Token and generation traffic, so that unverified addresses cannot become active accidentally.
18. As an initialization operator, I want initialization completion to require public entry, Web HMAC and Worker HMAC checks, so that the platform cannot enter a half-configured state.
19. As an initialization operator, I want successful validation to activate generation automatically, so that no additional first-run enable step is required.
20. As an initialization operator, I want setup endpoints closed permanently after completion, so that a normal restart cannot reopen privileged initialization.
21. As a deployment operator, I want Web and Worker service keys generated automatically, so that I do not prepare long-term key files in 1Panel.
22. As a security administrator, I want Web and Worker to use different service keys, so that compromise of the Web service cannot authorize Worker-only Key retrieval.
23. As an initialization operator, I want both service keys shown only during pairing, so that I can configure New API without retaining a permanent browser-readable copy.
24. As a security administrator, I want Web and Worker runtime keys stored in separate persistent volumes, so that each runtime can read only its own key.
25. As a security administrator, I want the temporary pairing copy deleted immediately after the New API commit receipt is verified, so that `image-web` cannot retain the Worker key throughout acknowledgement recovery.
26. As a security administrator, I want a missing runtime key volume to fail closed, so that the platform never generates a silent replacement that disagrees with New API.
27. As a New API SUPER_ADMIN, I want to enter the Svelte public URL and both service keys in the New API image integration settings, so that the two systems can be paired through their web interfaces.
28. As a New API SUPER_ADMIN, I want service key fields to be write-only, so that saved plaintext cannot be retrieved from the UI or APIs.
29. As a New API operator, I want candidate service keys stored in a New API-owned Secret volume, so that plaintext is not stored in ordinary option tables.
30. As a New API operator, I want the database to store only pairing status and key fingerprints, so that database exports do not contain service key plaintext.
31. As a New API SUPER_ADMIN, I want failed candidate Svelte settings to leave the current integration untouched, so that a typo does not break the live sidebar or SSO.
32. As a New API user, I want the image generation sidebar item hidden until pairing is verified, so that I never enter an incomplete integration.
33. As a New API ADMIN or SUPER_ADMIN, I want access to the image generation module after pairing even when no model is configured, so that I can maintain the model catalog.
34. As a New API USER, I want the module hidden until at least one model is enabled, so that I do not enter an empty workbench.
35. As an administrator, I want to pause new generation jobs for maintenance or billing risk, so that manual operational control remains available after automatic activation.
36. As an administrator, I want manual pause to remain independent from integration availability, so that automatic recovery cannot override an intentional pause.
37. As an administrator, I want to select one of my own New API Tokens and synchronize its upstream model IDs, so that I do not type model identifiers manually.
38. As an administrator, I want model synchronization to use `token_id` rather than a raw API Key, so that the browser and image platform persistence never receive the real Key.
39. As an administrator, I want synchronization to show new, existing and not-returned model differences, so that I understand the proposed catalog change before applying it.
40. As an administrator, I want newly discovered models to remain pending and disabled, so that unsupported image parameters are not inferred from a model name.
41. As an administrator, I want existing capability definitions preserved during synchronization, so that upstream discovery cannot overwrite reviewed settings.
42. As an administrator, I want a model missing from one Token response to remain configured, so that restricted Token permissions do not delete global catalog entries.
43. As an end user, I want my model selector to show only the intersection of my Token models and enabled platform capabilities, so that every displayed model is usable by my Key.
44. As an end user, I want raw API Keys to remain absent from browser state, PostgreSQL, Redis and logs, so that integration changes do not weaken existing Key isolation.
45. As a production operator, I want Web and Worker to access New API through configured Docker IPs without sharing a Docker network, so that the existing 1Panel topology remains valid.
46. As a production operator, I want to update Docker IPs manually after a New API rebuild, so that the platform supports the current operational process.
47. As a production operator, I want a failed replacement address to remain a draft while the current address stays active, so that routine changes are non-disruptive.
48. As an end user, I want new job submission blocked when New API integration is unavailable, so that jobs are not accepted when they cannot run.
49. As an end user, I want a clear integration-unavailable message, so that I know the failure is operational rather than caused by my prompt or Key.
50. As a queued-job owner, I want jobs not yet sent upstream to remain queued without consuming retries, so that an IP change does not turn them into business failures.
51. As a queued-job owner, I want jobs to continue automatically after integration recovers, so that I do not need to resubmit them.
52. As a processing-job owner, I want already-sent requests to keep the existing `uncertain` safety rules, so that recovery does not risk duplicate generation or billing.
53. As a deployment operator, I want an explicit one-shot recovery container when SSO is locked out, so that I can repair addresses without a working New API session.
54. As a deployment operator, I want the recovery token and link shown only in recovery-container logs, so that normal homepage traffic does not expose a recovery entry.
55. As a recovery operator, I want recovery access limited to the three New API addresses, so that break-glass access cannot view user data or perform unrelated administration.
56. As a recovery operator, I want a successful recovery token consumed permanently, so that an old link cannot be replayed.
57. As an auditor, I want initialization, pairing, address promotion, model synchronization and recovery actions audited, so that privileged changes are attributable.
58. As an auditor, I want audit records to contain fingerprints and request IDs rather than secret values, so that diagnostics do not become a credential leak.
59. As an operator upgrading an existing deployment, I want current data, jobs and images preserved, so that this redesign does not require destructive reinstallation.
60. As an operator upgrading an existing deployment, I want an existing internal URL migrated into both Web and Worker fields, so that prior behavior remains available until I edit it.
61. As a developer, I want the fixed New API `v1.0.0-rc.20` overlay to implement the same pairing contract as Svelte, so that version drift cannot silently break integration.
62. As a developer, I want one high-level full-stack acceptance seam for the workflow, so that the specification is verified as user-visible behavior rather than disconnected internals.
63. As a security administrator, I want service-key replacement rejected after initial pairing, so that an undeveloped rotation flow cannot silently desynchronize the two systems.
64. As a deployment operator, I want an interrupted pairing to resume after either service restarts, so that a crash cannot leave contradictory active revisions.
65. As a deployment operator, I want normal Compose startup to exclude recovery tooling, so that routine deployment cannot mint a break-glass token.
66. As a queued-job owner, I want an outage race before upstream dispatch to defer my job without consuming a business retry, so that infrastructure recovery does not exhaust generation attempts.
67. As a developer, I want one deterministic acceptance command with seeded roles, Tokens, models, billing and image output, so that the complete workflow is reproducible without a live upstream.

## Implementation Decisions

### Product and ownership boundaries

- The image generation platform is one product boundary containing `image-web`, `image-worker`, its own PostgreSQL, its own Redis, image storage and service-key storage.
- New API remains the source of truth for users, roles, Tokens, raw user API Keys, model access and billing logs.
- The two systems do not share PostgreSQL, Redis, sessions, Cookie keys, image storage or Secret volumes.
- Docker network topology is not part of the application contract. Separate Compose networks are supported when configured IPs and ports are reachable.
- New API remains pinned to `v1.0.0-rc.20` and its fixed upstream commit. All New API changes remain reproducible through the overlay process.

### Integration state model

Integration state is represented by five orthogonal dimensions rather than one mutually exclusive enum:

| Dimension | Values | Meaning |
| --- | --- | --- |
| Lifecycle | `unconfigured`, `paired` | Whether one pairing revision has completed acknowledgement on both systems |
| Candidate | `none`, `draft`, `probing`, `prepared`, `committing`, `awaiting_ack`, `failed` | Progress of the single allowed candidate/promotion transaction |
| Availability | `unknown`, `available`, `unavailable` | Health of the acknowledged current integration revision |
| Manual pause | `running`, `paused` | Administrator-controlled generation admission gate |
| Break-glass | `inactive`, `issued`, `authenticated`, `consumed`, `expired` | Lifecycle of a dedicated recovery credential |

- Platform liveness/readiness does not depend on any of these integration dimensions.
- The initialization login is rendered only while lifecycle is `unconfigured` and no irreversible commit decision exists. A commit decision permanently closes setup even before ACK; restart can only reconcile that promotion. A break-glass state never reopens or replaces initialization.
- New submissions require lifecycle `paired`, availability `available`, manual pause `running` and all normal model, Token, queue and quota checks. Automatic recovery may change availability but never manual pause.
- New API sidebar gating uses only the acknowledged current revision plus role/model readiness. Candidate and break-glass state never make a normal-user entry visible.
- A paired deployment continues serving its acknowledged current revision while a replacement address or Svelte URL is in any candidate state. Initial pairing has no current revision and remains closed until acknowledgement.
- `image-web` allocates one monotonically increasing shared integration revision for each promotion; after reconciliation reaches a stable state, both systems store the same acknowledged revision. An `awaiting_ack` window may temporarily expose different acknowledged pointers after an ACK response is lost, but it permits only forward reconciliation of the same promotion and blocks any newer promotion or fallback. Each side may additionally use a local row version for edits, but it is not a second integration revision.
- Candidate values never serve normal SSO, Token, Key, billing or image traffic before acknowledgement.

### Address model

- The platform stores three independent New API fields: public URL, Web service URL and Worker service URL.
- The New API public URL is used for browser-visible login and SSO navigation.
- The Web service URL is used by `image-web` for SSO prepare/exchange, user verification, Token metadata and model discovery.
- The Worker service URL is used by `image-worker` for temporary raw Key retrieval, image generation/edit requests and billing lookup.
- Test deployments may use the same private or loopback IP URL in all three fields.
- Production uses a New API public domain for browser navigation and configurable Docker IPs for Web/Worker calls. Web and Worker values may match but remain separate fields.
- HTTP is accepted for private IP and loopback test targets. A public IP or domain used as the public URL requires HTTPS.
- Web/Worker targets must resolve to Docker/private/loopback targets. Link-local, metadata, public and Cloudflare targets are rejected. Redirects are not followed.
- DNS/IP resolution is pinned for each outbound request, and the `Authorization` header is sent only to the validated exact Worker origin.
- Docker container IPs are allowed to change. The operator updates them manually through the candidate or recovery flow.

### Standalone deployment and first-run initialization

- Compose no longer requires a bootstrap URL, pre-existing external network or host-created HMAC files.
- The platform's liveness and readiness depend on its PostgreSQL, Redis and image storage, not on integration configuration or New API availability.
- An unconfigured but otherwise healthy deployment reports healthy platform probes and exposes integration state through the setup/admin surface.
- First start creates a cryptographically random initialization token with at least 256 bits of entropy. PostgreSQL stores only a digest, epoch, state and timestamps.
- The plaintext initialization token is emitted once to `image-web` startup logs and is redacted from all subsequent structured logging.
- Before any commit decision exists, each `image-web` restart atomically rotates the token and invalidates existing setup sessions while preserving the address draft.
- Persisting the first-pairing commit decision atomically revokes the initialization token and all setup sessions and permanently disables token rotation. A restart in `committing` or `awaiting_ack` runs reconciliation only and never emits a new initialization token.
- After initialization completes, no normal Web restart may generate another initialization token.
- Initialization token verification uses constant-time comparison, bounded attempts, origin checks and rate limiting.
- A valid token is atomically consumed to create a 30-minute setup session in an `HttpOnly`, `Secure` where applicable, `SameSite=Strict` Cookie with exact-Origin and CSRF protection. It is not a user session and cannot call normal admin or content APIs.
- The setup session exposes address draft/version state and one pairing-bundle view per initialization epoch. A lost view requires a pre-commit Web restart/new epoch; runtime keys are not regenerated.
- The unconfigured homepage renders initialization login directly only while no commit decision exists. Once a commit decision exists, the homepage shows a non-secret reconciliation state and setup-specific endpoints return `410`; after stable completion they return `404` or `410`.

### Service-key generation and isolation

- A one-shot key initialization service generates distinct Web and Worker HMAC keys with at least 256 bits of entropy.
- The Web runtime key is written atomically to a Web-only persistent Secret volume.
- The Worker runtime key is written atomically to a Worker-only persistent Secret volume.
- A third temporary pairing volume contains a provisioning copy of both values while initialization is incomplete.
- `image-web` may read the temporary pairing copy only through the restricted setup flow. It never mounts the Worker runtime Secret volume.
- `image-worker` mounts only the Worker runtime Secret volume. It never mounts the Web runtime Secret volume or pairing volume.
- Successful pairing deletes the temporary provisioning copy and fsyncs the directory. Later reads return no secret.
- If a runtime Secret volume is missing after pairing, the affected component fails closed and does not generate a replacement automatically.
- Service-key candidates exist only while lifecycle is `unconfigured`, no key high-water/current key revision exists and the first promotion has not reached `prepared` or an irreversible commit decision. A prepared or later candidate is frozen across restarts.
- After pairing, the New API UI no longer offers service-key write controls. Any API request containing either service-key field, including an empty value, the same value or only one key, returns `409 SERVICE_KEY_ROTATION_UNSUPPORTED` without changing configuration, candidate state or fingerprints.
- Before `prepare`, correcting first-pair key input requires both keys and creates a new atomically written draft version. At `prepared`, the key candidate freezes permanently; further key fields return `409 PAIRING_CANDIDATE_FROZEN`. A key high-water, commit decision or current key revision always returns `409 SERVICE_KEY_ROTATION_UNSUPPORTED`, including throughout `committed` and `awaiting_ack`.
- Later address and Svelte URL candidates are probed with the acknowledged current keys; they never create candidate key files or copy current keys into a new Secret location.
- A paired deployment with a missing runtime key fails closed and can recover only by restoring the matching original Secret volume or backup. Reopening initialization or generating a replacement is forbidden.
- Online service-key rotation, candidate key overlap, replacement and grace-period switching are deferred.

### New API pairing configuration

- Before first pairing, the New API SUPER_ADMIN image integration page contains the module switch, Svelte public URL, write-only Web service key and write-only Worker service key fields.
- Key fields are accepted only from role `100`, use password-style controls, are excluded from GET responses and are never prefilled, logged or copied into audit details.
- New API writes first-pairing candidate key plaintext to a versioned New API-owned persistent Secret area using atomic, non-following, permission-checked and directory-fsynced file operations.
- New API's database stores candidate/current state, revisions, verification timestamps and key fingerprints only. It does not store HMAC plaintext.
- New API validates that Web and Worker keys are different and each has at least 256 bits of entropy.
- Saving a New API candidate also writes a durable New API-owned candidate-offer outbox row. Its worker sends a short HMAC-signed offer to the candidate Svelte public origin; delivery is retried idempotently and does not activate the candidate.
- The candidate offer contains only an offer ID, New API installation ID, New API candidate version, expected acknowledged revision, normalized Svelte public URL, key fingerprints, candidate phase and expiry. It never contains a service key, user data or normal SSO ticket.
- `image-web` verifies the candidate Web/current Web HMAC and exact Svelte origin, persists the offer idempotently, and combines it with its own local address candidate before allocating a shared integration revision and digest. A received offer can wait safely for an operator to save the three local addresses.
- A platform-only address candidate reads a signed current-manifest from New API to pin the remote current Svelte URL, fingerprints and candidate version before it creates a promotion. It may proceed only when New API reports no unresolved remote candidate; otherwise it waits for the corresponding offer/reconciliation and cannot invent or overwrite a remote candidate.
- An initial candidate never activates the sidebar. A later failed address/Svelte URL candidate does not replace any acknowledged current value.
- The public entry proof has two short checks: the New API candidate-offer reaches the exact configured Svelte public origin under HMAC, and image-web validates the New API public URL's policy, DNS/IP classification, TLS trust, certificate hostname/expiry and fixed authorize route's allowed `302/303` Location shape without following redirects. Neither check sends a user Cookie or ticket or performs full SSO.
- During first pairing, the candidate Web key can authenticate only the candidate offer, Web probe and pairing `prepare`, `commit`, `status` and `ack` operations. The candidate Worker key can authenticate only the Worker probe. Candidate keys cannot access normal SSO, user verification, Token metadata, raw Key, model, image or billing operations.
- After pairing, address/Svelte URL promotions authenticate the same operation-specific endpoints with the acknowledged current Web/Worker keys and current revision. They do not create or use a candidate key identity.
- Every pairing/probe message is bound to a `promotion_id`, the coordinator-allocated integration revision, the expected acknowledged revision, both local candidate row versions, a canonical candidate digest, key fingerprints, a random 256-bit promotion nonce and a ten-minute expiry. The promotion nonce is a non-secret idempotency salt stored durably in plaintext by both systems so the same promotion can resume after restart; it grants no authority without a valid operation-specific HMAC. Each HTTP request also uses a fresh secret-independent request nonce under the existing timestamp/replay rules; Redis unavailability fails closed.
- Reused request nonces, expired promotion nonces, superseded revisions, stale current revisions, digest changes and a second unresolved promotion return stable conflict/expiry errors. Retrying the same operation with the same promotion identity and payload but a fresh request nonce is idempotent.
- The Worker probe is executed by `image-worker`; `image-web` coordinates through a durable `pending`, `leased`, `succeeded`, `failed` or `expired` probe request/result record rather than reading the Worker runtime key. Results are bound to the exact promotion digest and have bounded leases and sanitized errors.
- Probe evidence expires with the promotion and cannot validate a modified candidate. A full browser SSO is tested separately only after an acknowledged revision becomes active.
- New API save responses and all read APIs return only configured state, fingerprints, revisions and verification state with `Cache-Control: no-store`.

### Recoverable configuration promotion

- `image-web` is the only coordinator. New API is the commit participant, and `image-worker` is only a Worker-probe executor. At most one unresolved promotion exists.
- Under the integration-control row lock, the coordinator allocates the next shared integration revision above the persisted high-water mark. New API stores and enforces that revision; it never independently assigns a competing integration revision.
- After all three probes succeed for the same digest, `image-web` persists the promotion and sends `prepare`. New API compares the expected acknowledged revision, freezes the candidate, durably records `prepared` and returns an idempotent prepare receipt. No current pointer or live traffic changes during `prepare`.
- Before sending `commit`, the coordinator durably records an irreversible commit decision. On first pairing, the same local transaction revokes initialization tokens/setup sessions and permanently closes setup. From that point the promotion can only roll forward; neither side may discard it, restore one side alone or allow a newer revision to supersede it.
- New API `commit` atomically installs the prepared values into a committed but unacknowledged revision and persists an immutable commit receipt. The acknowledged current pointer, normal HMAC endpoints and sidebar remain on the prior revision until `ack`; initial pairing therefore remains closed. Repeated identical commits return the same receipt.
- After validating the commit receipt, `image-web` atomically installs its local revision. On first pairing it deletes and fsyncs the temporary pairing copy and keeps normal login, submission and Worker dispatch closed until final acknowledgement succeeds.
- `image-web` then sends `ack` for the exact promotion. New API atomically advances its acknowledged current pointer and sidebar gate and returns durable acknowledgement status; `image-web` marks the same revision `paired` and available only after observing that status.
- If New API accepted `ack` but the response was lost, a normal call carrying that revision while `image-web` is `awaiting_ack` triggers status reconciliation before authorization. It may return a retryable integration-converging error, but it never uses an older revision or opens a newer promotion.
- After any timeout or restart, the coordinator queries durable promotion status and retries the same phase with a fresh request nonce. Lost responses cannot create a second revision, repeat a Secret write or repeat activation.
- If no side has committed before expiry, the prepared transaction expires and may return to draft under a new promotion identity. If either side has committed, expiry does not authorize rollback: startup reconciliation must continue the original revision to acknowledgement.
- Normal cross-system calls carry the acknowledged integration revision. A mismatch returns `409 INTEGRATION_REVISION_MISMATCH`, marks availability unavailable and never falls back to a candidate, older revision or alternate key.
- Each side guarantees only its own transactional pointer changes. The cross-system result is idempotent, crash-recoverable and eventually consistent, not a distributed atomic transaction.

### SSO and user sessions

- The deployment-time bootstrap URL is removed from the authentication dependency graph.
- SSO prepare, ticket exchange and user verification use the current verified Web service URL.
- Browser redirects use the current verified New API public URL.
- Existing 60-second one-time ticket, browser state binding, fresh verify, eight-hour sliding Svelte session and five-minute role/status verification rules remain unchanged.
- Temporary New API failures continue to fail closed without converting a transient failure into permanent session revocation.
- Only `SUPER_ADMIN = 100` can read or modify the three New API addresses or pairing status in the image platform.

### Sidebar and readiness gating

- New API's normal user sidebar requires: module enabled, valid current Svelte URL, both current keys configured and all three pairing checks verified.
- Missing, malformed, pending or stale candidate configuration never satisfies the current integration gate.
- ADMIN and SUPER_ADMIN can see the image generation entry after pairing even when the model catalog has no enabled models.
- USER additionally requires model readiness: at least one enabled model capability exists.
- Model readiness is reported from the image platform to New API through an authenticated update bound to the acknowledged integration revision and monotonically increasing catalog version. Model transactions and five-minute heartbeats write a durable outbox; each assertion expires within ten minutes, so missing/stale updates hide only the USER entry.
- Disabling the last model hides the USER entry but preserves ADMIN/SUPER_ADMIN access for repair.

### Model catalog synchronization

- No default model capabilities are seeded.
- ADMIN and SUPER_ADMIN can select one of their own New API Tokens by metadata and `token_id`.
- The image platform uses the existing Web service contract to ask New API for model IDs available to that Token. Raw Key material never enters the browser or platform persistence.
- Synchronization returns a preview grouping IDs as new, existing and not returned.
- The preview is actor/token-bound, idempotent, expires after ten minutes and records the source-model digest plus base catalog version without storing a raw Key.
- New IDs become pending model records and remain disabled until an administrator supplies a versioned capability object and enables them.
- Existing capability objects, display names, enabled state and reservation values are not overwritten by discovery.
- Models absent from one Token response are not deleted or disabled.
- Applying a synchronization preview revalidates the administrator's Token ownership/status and source digest, then compare-and-swaps the catalog version. Source or catalog changes require a new preview; a successful idempotent apply is audited and emits readiness exactly once.

### Runtime availability and job behavior

- Web and Worker service health is monitored independently with bounded timeouts and debounced failures.
- Definitively invalid configuration fails immediately; transient connectivity requires repeated failures before entering `unavailable`.
- PostgreSQL is authoritative for the acknowledged integration revision, availability state and monotonically increasing `availability_epoch`. Submission admission, Worker claim and availability transitions lock the same control row in a documented order.
- Submission admission checks lifecycle, availability and manual pause before inserting a task. Once an unavailable transition commits, a submission that observed an older epoch cannot commit; a task committed before that transition remains valid queued work.
- Before changing a PostgreSQL `queued` job to `processing` or creating a domain attempt, Worker checks lifecycle, acknowledged revision and availability in the same transaction. A closed gate leaves the job queued/deferred, creates no attempt and consumes neither domain nor BullMQ retry budget.
- A claimed job records its revision and availability epoch. Worker compares both again immediately before creating the dispatch fence and opening transport. A stale value before transport returns the job to queued under a lease-owner/no-fence conditional update and records no billable attempt.
- If a provisional attempt already exists but transport is provably unopened, it ends as `not_forwarded` with `retry_budget_consumed = false`, creates no billing lookup and returns the job to queued. This proof cannot be inferred from generic exception text, timeout text or status code.
- Lease recovery uses the same fence: expired `processing` with no dispatch fence returns to `queued` after any one-time relay binding is expired or revoked; a provisional no-fence attempt closes as non-budget `not_forwarded`. Only an expired job with a committed dispatch fence becomes `uncertain`.
- Once transport is invoked, the attempt has `retry_budget_consumed = true`. A trusted exact-origin New API `not_forwarded` marker permits the existing bounded retry but still counts toward the maximum of three business attempts. Without that marker, dispatch-fence, failure and `uncertain` rules remain unchanged.
- An availability recovery or validated address promotion increments the epoch and writes a durable queue-wakeup outbox record in the same transaction. A singleton coordinator performs an idempotent keyset scan of eligible queued rows using deterministic BullMQ IDs.
- Periodic PostgreSQL reconciliation is the backstop for a coordinator crash, lost notification or Redis loss. In-memory events and Redis pub/sub are hints only.
- If availability closes again during wake-up, the Worker gate defers work without an attempt. A later available epoch starts another idempotent wake-up pass.
- Automatic recovery never clears administrator pause.
- History, deletion, quota display and repair/admin APIs remain available during integration outage.

### Recovery

- Compose defines `image-recovery` only under the explicit `recovery` profile with `restart: "no"`. No default-profile service depends on it.
- Normal `docker compose up`, restart or 1Panel redeploy neither creates the recovery container nor issues a token or prints a recovery link.
- The canonical explicit invocation is `docker compose --profile recovery run --rm image-recovery`; it publishes no port and mounts neither image storage, runtime key volumes nor the temporary pairing volume.
- Starting it requires Docker/1Panel operator authority. It creates a random, single-use, short-lived recovery token in PostgreSQL and prints the token plus a dedicated recovery URL once before exiting.
- The URL carries the token in a fragment, not a query. The browser exchanges and clears it; atomic token consumption creates an isolated 15-minute recovery Cookie/CSRF session, and token replay fails.
- Concurrent invocation uses a database compare-and-swap; a new token supersedes every still-live recovery token.
- A recovery URL does not replace or alter the normal homepage.
- The recovery session can read/write only the three New API address candidates and execute the same three validation checks.
- It cannot read service-key plaintext, users, jobs, images, quotas, model data or unrelated settings.
- Successful promotion consumes the recovery token. Expired, reused or superseded recovery tokens fail closed.
- Setup and recovery sessions, cookies and endpoint namespaces are mutually exclusive from each other and from user sessions. Both use exact Origin, CSRF, rate limits, no-store responses and digest-only persistence.

### Persistence and migrations

- A forward-only migration adds separate current/candidate public, Web and Worker address state; the five orthogonal state dimensions; availability epochs; promotion decisions/receipts; initialization/recovery token digests; durable probe requests/results; queue-wakeup outbox rows; and key fingerprints.
- Existing non-null `new_api_internal_url` values are copied into both Web and Worker current fields during upgrade; the original value remains available for audit/rollback compatibility until a later migration.
- Existing `new_api_public_url`, administrator pause, jobs, sessions, quotas, images and audit records are preserved.
- An unconfigured existing deployment remains unconfigured and receives a fresh initialization token and service-key set after migration.
- Existing file-based service keys may be imported once into the new runtime Secret volumes without logging plaintext; import is explicit, idempotent and fingerprint-verified.
- The old bootstrap environment variable and external `new-api-private` network requirement are deprecated and removed from required Compose interpolation.
- New API adds its own persistent Secret volume and candidate/current metadata without sharing the image platform's volumes.

### APIs and auditing

- Setup APIs atomically exchange the initialization token, manage the restricted session/CSRF, save versioned address drafts, return one pairing-bundle view per pre-commit epoch, bind the received remote offer and start/read promotion. Commit decision makes every setup endpoint return 410.
- Admin settings APIs expose current addresses, candidate addresses, probe results, integration availability and key fingerprints only to SUPER_ADMIN.
- Worker probe coordination uses a durable request/result contract so Web never handles the Worker runtime key.
- Recovery APIs atomically exchange a fragment-delivered token, expose only address state and start/read the same promotion protocol; they reject every key, Svelte URL, model, user, job, quota and general-setting field.
- New API adds first-pairing-only write-only key settings; durable candidate-offer delivery; later address/Svelte URL candidate settings; narrowly authorized probe, prepare, commit, status and ack endpoints; durable promotion receipts; and model-readiness status contracts.
- Model synchronization has separate preview and apply operations; apply requires CSRF, an expected revision and an administrator role.
- Initialization, token rotation before setup completion, candidate creation, probe results, promotion, recovery, model sync and model capability changes write audit records.
- Audit and application logs redact setup tokens, recovery tokens, service keys, raw user API Keys, Authorization headers and sensitive upstream responses.
- Public error responses do not reveal DNS resolution, internal IPs, filesystem paths, Secret fingerprints or upstream response bodies.

## Testing Decisions

### Test philosophy and primary seam

- Tests assert externally visible state, authorization, HTTP contracts, persisted outcomes and container health rather than private method calls.
- `bun run test:acceptance` is the single primary acceptance command. It creates a uniquely named Compose project from empty test volumes and propagates the browser driver's exit status.
- The acceptance profile builds New API from the pinned `v1.0.0-rc.20` commit after applying and verifying the local overlay, and starts New API's own database and Redis. It separately starts the image platform's PostgreSQL, Redis, Web, Worker, Secret volumes and image volume; no state or volume is shared between products.
- The same profile starts an OpenAI-compatible fake image upstream, deterministic pricing/billing behavior, a fixture seeder and Playwright. Fixtures include active USER, ADMIN and SUPER_ADMIN accounts, owned Tokens, known model access and quotas.
- The fake upstream provides deterministic image bytes plus controlled success, rejection, delay and connection-failure modes. Tests use bounded observable-state polling rather than fixed sleeps.
- A host-side harness controls Compose fault injection; no test container receives the Docker socket. Failure artifacts retain sanitized logs, traces and screenshots, and cleanup is scoped to the unique Compose project.
- The harness requires no Cloudflare, public DNS, pre-existing network, host-created service-key files, live image upstream or already running New API deployment.
- The primary seam starts from empty volumes and follows the user workflow: standalone start, initialization login, three-address draft, two-key New API pairing, three probes, activation, SSO, model synchronization, job gating, IP failure and recovery.
- Existing Vitest unit suites, PostgreSQL/Redis integration suites and New API Go contract tests are prior art and remain targeted supporting seams. Playwright is a new browser acceptance seam introduced by this specification; none of these supporting seams replaces the primary workflow.

### Required full-stack acceptance cases

1. Start the image platform with no New API container, no New API URL, no shared network and no host-created key files; platform health succeeds, Worker remains running and homepage shows initialization login.
2. Confirm the first startup log contains exactly one usable initialization token and no service key plaintext.
3. Authenticate setup, save three identical private-IP HTTP values as a draft and observe no live SSO or generation traffic before validation.
4. Restart `image-web` before any commit decision; the old initialization token/session fails, a new token works and the draft remains.
5. Verify Web/Worker runtime keys are different and isolated by volume; Web cannot read the Worker runtime path and Worker cannot read the Web runtime path.
6. Save Svelte URL and both keys in New API as candidate values; verify its durable offer outbox delivers only a signed, non-secret manifest to the exact Svelte origin, retries a transient delivery failure and exposes no plaintext key in GET responses or logs.
7. Fail offer origin/policy, New API public TLS/redirect-shape, Web HMAC and Worker HMAC probes independently; pairing remains pending and the normal user sidebar stays hidden. Do not treat this as a browser SSO test.
8. Verify candidate keys can access only their pairing allowlist; normal SSO/Token/Key/billing routes, nonce replay, expired promotion, stale revision and changed digest all fail closed.
9. Interrupt each phase before commit decision or after `prepare`; restart either service and verify it resumes or safely expires without changing an acknowledged current revision.
10. Lose `commit` and `ack` responses and crash each service after its local commit; setup stays permanently closed with no new initialization token, the pairing copy is deleted after the verified commit receipt before ACK, repeated calls return the same receipts and both sides converge on exactly one revision without split-brain.
11. Complete acknowledgement; initialization credentials stop working, the temporary pairing copy is removed, both systems expose the same acknowledged revision and generation becomes available automatically.
12. Freeze the first key candidate at `prepared`, then submit every form of replacement through `prepared`, `committed`, `awaiting_ack` and paired states; verify the stable 409 code for each phase, unchanged fingerprints and uninterrupted current traffic.
13. Verify USER, ADMIN and SUPER_ADMIN sidebar behavior before pairing, after pairing with no models, after one model is enabled and after the last model is disabled.
14. Complete real browser SSO through the configured public URL while internal identity calls use the Web service URL; verify state binding, one-time ticket exchange and fresh verification.
15. Select an administrator-owned Token and preview model synchronization; confirm actor/token/source-digest/catalog-version binding, new/existing/not-returned groups, expiry/idempotency behavior and no raw Key exposure.
16. Apply model synchronization; confirm source/catalog conflicts require a new preview, new models remain disabled, existing settings remain unchanged, absent models remain present, and readiness outbox updates/hides the USER entry on expiry while preserving administrator access.
17. Submit an image job and verify Worker uses the Worker service URL and the user's just-in-time API Key for `/v1/images/*`, not either HMAC service key.
18. Close availability before claim, after claim but before transport, and after dispatch fence; verify respectively zero attempt, non-budget `not_forwarded` requeue and the existing no-duplicate/`uncertain` rules. Kill a Worker in each phase and verify lease recovery uses the same fence boundary.
19. Make the active Docker IP unreachable; new submissions are rejected and unsent queued jobs remain deferred. Restore connectivity, kill the wake-up coordinator after its availability transaction and verify periodic PostgreSQL reconciliation still resumes every eligible job.
20. Set administrator pause, recover integration and verify the platform remains manually paused.
21. Stage a bad replacement address while a good current address exists; current SSO/sidebar/generation continue unaffected and current keys perform candidate probes.
22. Confirm normal Compose start/restart creates no recovery container or token. Then rebuild New API with a changed Docker IP, run the explicit recovery profile, verify the token exists only in a URL fragment and is atomically exchanged once, update the three addresses and verify replay fails.
23. Delete or hide a paired runtime Secret volume; the affected service fails closed and does not create a replacement key or reopen setup.
24. Upgrade a database containing `new_api_internal_url`; verify it populates both Web and Worker fields without changing jobs, quotas, images or sessions.

### Targeted contract and security coverage

- Svelte route/service tests cover setup/recovery session scope, token consumption, fragment exchange, CSRF, exact origin, rate limits, one bundle view per epoch, offer receipt idempotency, draft revisions, promotion high-water marks, prepare expiry, commit/ack crash points, durable receipts, reconciliation and post-completion `404/410` behavior.
- PostgreSQL integration tests cover singleton initialization state, five-dimensional state invariants, row locks/CAS, local candidate/current pointer atomicity, remote offer and promotion nonce/digest binding, durable Worker probe results, availability epochs/wakeup outbox, fence-based lease recovery, model preview/readiness outbox and migration compatibility.
- Worker tests cover candidate HMAC probing without exposing its runtime key, probe leases, claim-to-dispatch availability races, retry-budget accounting, fence-based crash recovery, deferred queue behavior and automatic resume.
- New API Go tests cover role `100` enforcement, candidate-offer outbox/delivery, first-pair write-only key fields, prepared/high-water replacement rejection, atomic Secret writes, path/symlink/permission defenses, distinct-key validation, candidate endpoint authorization, nonce replay, idempotent receipts, revision mismatch, model-readiness TTL and sidebar gating.
- New API frontend tests cover default and classic sidebar variants, role-specific model readiness and candidate/verification status rendering.
- Playwright covers initialization desktop/mobile layout, token error states, three address fields, one-time key copy controls, pending/probe states, full post-activation SSO, model synchronization preview and recovery URL behavior.
- SSRF tests cover metadata, link-local, public/Cloudflare Worker targets, redirect attempts, DNS rebinding and exact-origin Authorization confinement while allowing approved private/loopback test IPs.
- Secret scans cover browser bundles, API responses, structured logs, PostgreSQL, Redis, image-platform volumes and New API ordinary database tables.
- Compose tests cover empty-volume startup, no external-network dependency, volume isolation, one-shot initialization, default exclusion of the `recovery` profile, explicit recovery execution, restart behavior and non-destructive shutdown/restart.
- Repeated full-stack runs must be deterministic and leave no skipped critical tests. Test-only IP allowances must be driven by the target classification rules, not a production-bypass flag.

## Out of Scope

- Online Web/Worker service-key replacement or rotation, dual-key overlap and grace-period promotion. This deferral is enforced by explicit API rejection after first pairing, not by silently treating key fields as an address candidate.
- Automatic discovery or automatic update of New API Docker IPs after container rebuild.
- Automatic inference of image parameter capabilities from model IDs.
- Automatic model enablement, overwrite, deletion or disabling during upstream synchronization.
- Video generation or restoration of any removed video feature.
- Sharing PostgreSQL, Redis, sessions, image files or Secret volumes between New API and the image generation platform.
- Sending long-running image generation requests through Cloudflare.
- A custom 1Panel plugin or panel-specific orchestration engine; standard Docker Compose services remain the deployment contract.
- Public image sharing, a recycle bin, automatic oldest-image deletion, offsite backup provider integration or backup settings UI.
- Creating, updating or publishing any issue in the upstream GPT-Images or New API repositories. This specification remains a local Markdown artifact only.

## Further Notes

- The domain glossary and accepted ADRs are authoritative for terminology and boundary decisions. This specification consolidates them into an implementation-ready change scope.
- The current code still requires a bootstrap URL, shared external network and mounted HMAC files. Those are known implementation gaps, not accepted target behavior.
- Model catalog synchronization discovers model IDs only. Image capabilities remain administrator-authored because a Token model list does not describe generations/edits parameters.
- Raw user API Keys remain governed by the existing rule: New API owns them, Worker receives one only for the duration of a single execution callback, and the image platform never persists them.
- This specification is intentionally local-only. It must not create or update an issue in the upstream `Ayfri/GPT-Images` repository.
