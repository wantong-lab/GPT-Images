# 文生图平台

这个项目正在从纯浏览器 GPT-Images 改造为与 QuantumNous/new-api `v1.0.0-rc.20` 集成的全栈文生图平台。SvelteKit/Node 负责同源页面与 API，生成任务将由独立 Worker 通过 Docker 内网调用 New API。

## 开发状态

当前分支已切换到 SvelteKit Node adapter，并建立了应用壳、结构化错误、日志、健康检查、PostgreSQL 迁移、Redis/BullMQ 队列基础和私有文件存储。SSO、New API 集成和生成工作流仍在开发中，页面不会伪装这些功能已可用。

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

## License

本项目使用 [MIT License](LICENSE)。
