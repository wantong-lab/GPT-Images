---
status: accepted
---

# 文生图平台生成并向 New API 配对两把服务密钥

文生图平台首次启动时自动生成相互独立的 Web 服务密钥和 Worker 服务密钥，不再要求 1Panel 在宿主机预先创建密钥文件。一次性密钥初始化容器把 Web 密钥写入只供 `image-web` 挂载的持久卷，把 Worker 密钥写入只供 `image-worker` 挂载的另一持久卷，并把两者的临时配对副本写入初始化网页可访问的独立配对卷。初始化操作者通过受限网页取得一次性配对值，并在 New API 的 `SUPER_ADMIN` 文生图配置界面中与文生图平台公网地址一起写入；New API 后端把两把明文密钥写入自己专用 Secret 卷中的首次配对候选，数据库只保存候选状态、版本和不可逆指纹，保存响应和任何读取接口都不得回显明文。

候选密钥只在从未完成配对的安装中存在。候选 Web 密钥只能认证 candidate offer、Web 探测和配对 `prepare`、`commit`、`status`、`ack`，候选 Worker 密钥只能认证 Worker 探测；它们不能访问正常 SSO、Token、真实 Key、模型、图片或计费接口。New API 保存候选时以自己的 durable outbox 向 Svelte 候选公网 origin 投递仅含 installation ID、candidate version、URL、指纹和摘要的 HMAC offer，使 `image-web` 能持久化并组合双方候选而不暴露密钥。三项探测成功后由 `image-web` 协调可恢复的 `prepare -> commit -> ack`，每端只保证本地事务原子，通过同一 promotion ID、版本、候选摘要、nonce 和持久化回执在崩溃后幂等恢复。首次 commit decision 与初始化凭据/会话撤销及 setup 永久关闭在同一事务完成；取得 New API commit receipt 后删除并 fsync 临时配对副本；ACK 完成前侧边栏、登录和生成保持关闭。

首次 `prepare` 前，纠正密钥输入必须同时提交两把密钥并原子创建新的 draft Secret 版本；新版本 fsync 成功后才删除旧 draft。到达 `prepared` 后候选永久冻结，密钥字段返回 `409 PAIRING_CANDIDATE_FROZEN`。一旦存在 key high-water、commit decision 或 current key revision，任何密钥字段都返回 `409 SERVICE_KEY_ROTATION_UNSUPPORTED`，包括 committed-but-unacknowledged 窗口，且不修改候选、当前配置或指纹。配对后页面不再提供密钥输入，后续只能创建地址或 Svelte URL 候选，并使用已确认当前 revision 的 Web/Worker 密钥按原操作级权限完成探测和提升，不创建候选密钥身份。文生图平台和 New API 各自保存相同密钥值，但不共享 Secret 卷。Web 密钥只授权 SSO、用户复验及安全 Token 元数据调用，Worker 密钥才授权任务执行期间读取真实用户 Key 和查询扣费；两把密钥不得相同或互换。正常运行时 `image-web` 无法读取 Worker 密钥；正式密钥卷丢失时相关服务必须 fail closed，只能恢复匹配的原始卷或备份，不得重新打开初始化或自动生成新密钥。服务密钥替换、双密钥宽限和在线轮换另行设计。
