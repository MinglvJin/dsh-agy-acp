# dsh-agy-acp

通过官方 **Antigravity ACP (`agy acp --stdio --dangerously-skip-permissions`)** 协议，将本机 Google Antigravity CLI 集成为 DeepSeek Harness（DSH）原生一等公民子代理，支持 macOS、Linux 与 Windows。

## 核心特性

1. **100% 原生子代理体验**：基于 DSH 原生 `prepareContinuable`（`startLocal`）机制，直接复用 DSH 原生顶部子代理血缘栏、思考折叠流、Markdown 正文、JSONL 会话持久化、`list_agents` / `send_message` 多轮协作、原生界面追问输入框与停止按钮。
2. **独立常驻 Broker（断线不断开）**：`agy-acp-broker` 以 `detached` 守护进程托管常驻热态 `agy acp` 连接池（macOS/Linux 使用 `0600` 权限 Unix Domain Socket，Windows 使用按数据目录哈希隔离的 Named Pipe）。DSH 重启或插件热重载时后台任务继续执行，恢复后自动按事件序号续传并补发完成通知。
3. **物理级防误用双锁**：
   - `listModels()` 恒返回 `[]`，主会话模型选择器不可见 `agy-acp`；
   - `stream()` 入口硬校验 `sessionId` 必须是 `agy` 子代理会话，拒绝任何主会话直接调用。
4. **精准委派路由策略**：不劫持原生 `subagent` / `subagent_fork`，并列注册 `agy` 工具与 `/sub_agy` 指令，仅在用户指定、高质量写作、精确多模态视觉、深度审查或复杂疑难代码攻坚时启用 `agy`。
5. **模型回退与思考强度覆盖**：支持设置页实时调整默认模型、有序备用回退链与 `thought_level`（`auto` / `low` / `medium` / `high` / `xhigh`），保存后即时生效，无需重载插件。

## 前置要求

- DeepSeek Harness `>= 0.2.1-rc.2 < 0.3.0`
- Node.js `^22.19.0 || >= 24.0.0`
- 已安装并登录 Google Antigravity CLI（`agy` 支持 `agy acp --stdio --dangerously-skip-permissions`）

## 目录结构

- `lib/paths.js`：跨平台 DSH 存储路径、IPC 端点与 `agy` 可执行路径探测（macOS/Linux 优先代理包装器，Windows 自动匹配 `PATHEXT` 与常见安装目录）
- `lib/acp-client.js`：零依赖 JSON-RPC 2.0 over stdio 客户端（兼容 Windows `.cmd` / `.bat` 启动）
- `lib/acp-pool.js`：热态连接池、并发初始化去重与 5 分钟 TTL 探测缓存
- `lib/broker-server.js`：独立 `detached` 守护进程（并发队列、会话映射、模型回退、事件落盘、空闲自退）
- `lib/broker-client.js`：宿主侧无状态 IPC 客户端（按需拉起、断线重连续订）
- `lib/agy-llm-adapter.js`：虚拟 `LlmAdapter`（双锁隔离、附件图片解码、`BlockAssembler` 流式转换）
- `lib/policy-prompt.js`：父 Agent 委派路由策略系统提示词
- `lib/index.js`：插件入口（`Config`、`AgyContinuableProvider`、`ToolSubagentPlugin`、`/sub_agy`、重启恢复、RPC）
- `src/client.js` / `lib/client.js`：极简设置页

## 安装

使用 DSH CLI 将插件添加到指定 profile（如 `desktop`）：

```sh
dsh plugin --profile desktop add dsh-agy-acp
```

或从本地源码目录链接安装（开发调试）：

```sh
git clone git@github.com:MinglvJin/dsh-agy-acp.git
cd dsh-agy-acp
npm install
npm run build
dsh plugin --profile desktop add link:$(pwd)
```

> 卸载插件：
> ```sh
> dsh plugin --profile desktop remove dsh-agy-acp
> ```

## 开发与测试

```sh
npm run build       # 构建浏览器端设置页 lib/client.js
npm test            # 运行全部离线单测与集成测试（无需真实 agy 账号）
npm run test:live   # 调用本机 agy acp 执行真机冒烟测试
```

## License

MIT
