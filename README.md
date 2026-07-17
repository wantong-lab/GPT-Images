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

标准 Docker 部署：

```bash
cp docker-compose.example.env .env
mkdir -p secrets
openssl rand -base64 48 > secrets/image_sso_hmac
openssl rand -base64 48 > secrets/image_worker_hmac
docker network inspect new-api-private >/dev/null 2>&1 || docker network create new-api-private
docker compose --env-file .env config --quiet
docker compose --env-file .env build
docker compose --env-file .env run --rm image-migrate
docker compose --env-file .env up -d image-postgres image-redis image-web image-worker
```

`docker-compose.example.env` 只是示例，1Panel 编排部署时必须把同名变量填入项目环境变量或 `.env`；尤其要替换数据库占位密码，并确认两个 Secret 文件已经存在且不可被其他用户读取。`docker compose config --quiet` 用于在启动前检查插值和 Secret 路径。

`new-api-private` 是已有 New API 容器加入的外部 Docker 网络。Compose 不会自动把另一个编排项目的容器接入该网络，也不会自动创建 `new-api` DNS 别名。找到实际 New API Web 容器后，在宿主机执行一次：

```bash
docker network connect --alias new-api new-api-private <new-api-web-container>
```

如果容器已经在该网络中，只需确认网络别名和容器监听端口；不要把 New API 的 PostgreSQL、Redis 或文件卷挂载给本服务。公网反向代理只需要转发 `image-web`，Worker 通过内网地址调用 New API，浏览器不会等待上游生成。

部署后检查内网 DNS 和 HTTP：

```bash
docker exec gpt-images-image-worker-1 getent hosts new-api
docker exec gpt-images-image-worker-1 node -e "fetch('http://new-api:3000/').then(r=>{console.log(r.status);process.exit(r.ok?0:1)}).catch(()=>process.exit(1))"
```

首次登录使用 `NEW_API_BOOTSTRAP_INTERNAL_URL`；管理员登录后，在管理控制台保存并测试同一个可达的 Docker 内网 origin 到“New API Docker 内网地址”。该地址必须是共享网络中的容器别名和容器端口，不能填写公网域名、Cloudflare 地址或宿主机映射端口。生成服务在内网地址未配置或连接测试失败时会保持暂停，这是预期的 fail-closed 行为。

基础验证：

```bash
bun run check
bun run lint
bun run test
bun run build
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
