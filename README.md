# 文生图平台

这个项目正在从纯浏览器 GPT-Images 改造为与 QuantumNous/new-api `v1.0.0-rc.20` 集成的全栈文生图平台。SvelteKit/Node 负责同源页面与 API，生成任务将由独立 Worker 通过 Docker 内网调用 New API。

## 开发状态

当前分支已切换到 SvelteKit Node adapter，并完成用户工作台、异步任务、历史图片、配额、管理员控制台、PostgreSQL/Redis 独立服务和 New API rc.20 overlay。完整部署使用根目录 `Dockerfile` 与 `compose.yaml`。

规格与设计入口：

- [需求规格](docs/requirements.md)
- [系统架构](docs/architecture.md)
- [API 契约](docs/api-contracts.md)
- [数据模型](docs/data-model.md)
- [实施计划](docs/implementation-plan.md)
- [决策记录](docs/decisions.md)

## 安全边界

- 不提供视频生成。
- 不允许用户在浏览器输入或保存真实 API Key。
- 浏览器最终只会提交 New API `token_id`；真实 Key 只允许在 Worker 内存中短暂存在。
- Svelte 与 New API 使用独立的 PostgreSQL、Redis、session 和文件卷。

## 本地开发

工具链：

- Node.js `>=22.12.0`
- Bun `1.3.13`

```bash
bun install --frozen-lockfile
bun run dev
```

## Docker 部署

文生图平台可以先于 New API 独立启动。Compose 会创建本项目专用的 PostgreSQL、Redis、图片存储和服务密钥卷；不需要宿主机 Secret 文件、预先创建的 Docker 网络或 New API bootstrap 地址。

```bash
cp docker-compose.example.env .env
docker compose --env-file .env config --quiet
docker compose --env-file .env build
docker compose --env-file .env up -d
```

1Panel 编排部署时，将 `docker-compose.example.env` 中的变量填入项目环境变量或 `.env`：

- `IMAGE_PUBLIC_ORIGIN`：用户访问文生图平台的完整 origin，正式环境使用 HTTPS 子域名。
- `IMAGE_POSTGRES_PASSWORD`：替换为随机强密码。
- `IMAGE_BIND_ADDRESS` 和 `IMAGE_PORT`：通常保持绑定 `127.0.0.1`，由 1Panel 反向代理公开。

`image-key-init` 会自动生成两把不同的 256-bit Web/Worker 密钥，并保存在相互隔离的命名卷中。已配对的密钥缺失时服务会 fail closed，不会生成与 New API 不一致的替代密钥。

### 首次配对

1. 从 `image-web` 日志取得一次性初始化令牌：

   ```bash
   docker compose --env-file .env logs image-web
   ```

2. 打开文生图平台首页，输入令牌，再配置 New API 公网地址、Web 服务地址和 Worker 服务地址。测试环境允许三个字段使用同一个私网 IP 和端口；正式环境通常使用 New API 公网域名 + 两个 Docker IP。
3. 在初始化页面一次查看 Web/Worker 服务密钥。使用 New API `SUPER_ADMIN = 100` 账户，在 New API 的文生图集成配置中填入文生图平台公网地址和两把密钥。
4. 返回初始化页面点击“验证并启用”。平台完成公网入口、Web HMAC 和 Worker HMAC 探测，再通过 `prepare -> commit -> ack` 激活同一 integration revision。

文生图平台和 New API 可以继续使用各自的 Compose 网络，不强制共享 Docker 网络。前提是 Web/Worker 容器能访问已配置的 New API Docker IP。New API 重建导致 IP 变化时，由 `SUPER_ADMIN` 保存新地址草稿并重新验证。两套系统不共享 PostgreSQL、Redis、session 或文件卷。

### 恢复登录闭锁

如果 New API Docker IP 失效导致无法 SSO，显式运行一次 recovery profile：

```bash
docker compose --env-file .env --profile recovery run --rm image-recovery
```

该命令只向数据库写入一个短期、一次性恢复凭据，并在日志中输出 `/recovery#token=...` 链接。恢复页面只能修改三个 New API 地址。普通 `docker compose up` 不会创建 recovery 容器或签发恢复令牌。

### New API rc.20 overlay

New API 完整源码位于 `integrations/new-api/source/`。它来自官方仓库
`QuantumNous/new-api` 的 `v1.0.0-rc.20` commit
`6ce7305cd36f16506fb6a2c3c524a5a318539ba7`，并已经包含本项目 0001-0007
二开内容。该目录是后续 New API 开发和构建的工作树；
`integrations/new-api/source-upstream.conf` 记录其上游基线和当前集成树，
`UPSTREAM` 与补丁目录继续用于从干净官方源码复现和验收。

查看完整源码：

```bash
cd integrations/new-api/source
go test ./controller ./middleware ./model ./relay ./service ./router
```

从官方新 tag 或 commit 合并上游更新：

```bash
./integrations/new-api/update-source.sh <new-api-tag-or-commit>
```

脚本要求主仓库工作树干净，然后执行 `git subtree pull`。如果官方改动与本地
二开冲突，Git 会停在冲突状态，按源码逐项合并并完成提交；不会重置、覆盖或
删除本地二开。合并完成后，重新检查元数据、New API Go/前端测试和 Docker
镜像构建。`0001-0007` 补丁仍然是 rc.20 的可复现基线，不要在已应用的
`source/` 目录上再次执行 `apply.sh`。

从干净官方源码复现当前二开 overlay：

```bash
./integrations/new-api/prepare.sh /tmp/new-api-image-integration
```

`prepare.sh` 要求目标路径不存在，会抓取固定 commit、应用本地 overlay，并校验 result tree。`verify.sh` 用于契约验收，故意要求另一个未修改的 rc.20 checkout；不要把上面的已应用目录直接传给它：

```bash
git clone https://github.com/QuantumNous/new-api.git /tmp/new-api-image-integration-pristine
git -C /tmp/new-api-image-integration-pristine fetch --depth 1 origin 6ce7305cd36f16506fb6a2c3c524a5a318539ba7
git -C /tmp/new-api-image-integration-pristine checkout --detach 6ce7305cd36f16506fb6a2c3c524a5a318539ba7
IMAGE_TEST_REDIS_ADDR=127.0.0.1:6379 ./integrations/new-api/verify.sh /tmp/new-api-image-integration-pristine
```

本项目不会创建或更新上游 Issue。

基础验证：

```bash
bun run check
bun run lint
bun run test
bun run build
bun run test:acceptance
```

健康端点：

- `GET /health/live`：进程存活检查。
- `GET /health/ready`：依赖就绪检查；在 PostgreSQL、Redis 和文件存储接入前会返回 `503`。

身份端点：

- `GET /auth/start`、`GET /auth/callback`：New API 两阶段 SSO 入口与回调。
- `GET /auth/logout`、`POST /api/v1/auth/logout`：联动退出与同源 CSRF 保护退出。
- `GET /api/v1/me`：当前 Svelte 会话、角色、CSRF token 和存储摘要。

## License

本项目使用 [MIT License](LICENSE)。
