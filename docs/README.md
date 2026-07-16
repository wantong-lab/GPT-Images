# 文生图平台二次开发文档

这套文档记录 GPT-Images 与 QuantumNous/new-api 的二次开发基线。它面向产品确认、前后端开发、测试和后续运维，不代表功能已经实现。

## 先从需求和架构开始

| 文档 | 用途 |
| --- | --- |
| [需求规格](./requirements.md) | 已确认的范围、权限、业务规则和验收标准 |
| [系统架构](./architecture.md) | 服务边界、信任关系、核心流程和故障处理 |
| [接口契约](./api-contracts.md) | Svelte 服务与 New API 的接口设计基线 |
| [数据模型](./data-model.md) | PostgreSQL 表、Redis 用途、配额与清理事务 |
| [决策记录](./decisions.md) | 已接受、延期和明确排除的方案 |
| [实施与验收计划](./implementation-plan.md) | 推荐开发顺序、测试范围、交付和回滚要求 |

## 当前基线

- GPT-Images 已切换为 SvelteKit/Node，并完成 PostgreSQL、Redis/BullMQ、私有文件存储，以及 Svelte session、CSRF、角色、HMAC 客户端和 SSRF 防护基础；New API overlay 与生成工作流仍在开发，SSO 尚未端到端启用。
- New API 集成基于 `QuantumNous/new-api v1.0.0-rc.20`，固定提交为 `6ce7305cd36f16506fb6a2c3c524a5a318539ba7`。
- 文生图服务使用独立的 SvelteKit/Node、Worker、PostgreSQL、Redis 和文件卷。
- New API 与文生图服务不共享数据库、Redis、会话或文件卷。
- 首期不包含 1Panel 专属编排步骤和异地备份实现。

## 变更这套基线

产品行为、角色权限、数据保留或安全边界发生变化时，先更新[决策记录](./decisions.md)，再同步修改相关契约。纯实现细节可以替换，但不能绕过已经确认的权限和隔离要求。
