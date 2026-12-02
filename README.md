# dsh-agy-acp

通过官方 **Antigravity ACP (`agy acp --stdio`)** 协议，将本机 Google Antigravity CLI 集成为 DeepSeek Harness（DSH）原生一等公民子代理，支持 macOS、Linux 与 Windows。

## 核心特性

1. **100% 原生子代理体验**：基于 DSH 原生 `prepareContinuable`（`startLocal`）机制，直接复用 DSH 原生顶部子代理血缘栏、思考折叠流、Markdown 正文、JSONL 会话持久化、`list_agents` / `send_message` 多轮协作、原生界面追问输入框与停止按钮。
2. **独立常驻 Broker（断线不断开 + 事件持久化）**：`agy-acp-broker` 以 `detached` 守护进程托管常驻热态 `agy acp` 连接池（macOS/Linux 使用 `0600` 权限 Unix Domain Socket，Windows 使用按数据目录哈希隔离的 Named Pipe），逐条追加落盘 `events/<runId>.jsonl`。DSH 重启或插件热重载时后台任务继续执行，恢复后同步补齐子代理 DSH 会话历史并向父 Agent 补发完成通知。
3. **物理级防误用双锁**：
   - `listModels()` 恒返回 `[]`，主会话模型选择器不可见 `agy-acp`；
   - `stream()` 入口硬校验 `sessionId` 必须是 `agy` 子代理会话，拒绝任何主会话直接调用。
4. **父会话权限约束与进程树清理**：
   - 支持配置子代理权限模式（`bypass_permissions` / `accept_edits` / `plan` / `read_only`），并自动感知父会话的 `sandboxPolicy` 与 `planMode`——父会话处于只读沙箱或 Plan 模式时强制收紧子代理权限，不无脑 `allow_always`；
   - 传输层内置 16MB 单行帧防御上限，销毁子进程时按平台整树回收孙进程（POSIX 进程组信号 + Windows `taskkill /T /F`）。
5. **精准委派路由策略**：不劫持原生 `subagent` / `subagent_fork`，并列注册 `agy` 工具与 `/sub_agy` 指令，仅在用户指定、高质量写作、精确多模态视觉、深度审查或复杂疑难代码攻坚时启用 `agy`。
6. **模型回退与思考强度覆盖**：支持设置页实时调整默认模型、有序备用回退链与 `thought_level`（`auto` / `low` / `medium` / `high` / `xhigh`），保存后即时生效，无需重载插件。

## 前置要求

- DeepSeek Harness `>= 0.2.1-rc.2 < 0.3.0`
- Node.js `^22.19.0 || >= 24.0.0`
- 已安装并登录 Google Antigravity CLI（`agy` 支持 `agy acp --stdio`）

## 目录结构

- `lib/paths.js`：跨平台 DSH 存储路径、IPC 端点、事件日志目录与 `agy` 可执行路径探测
- `lib/acp-client.js`：零依赖 JSON-RPC 2.0 over stdio 客户端（权限策略回调、单行帧上限防御、跨平台整树回收）
- `lib/acp-pool.js`：按权限与启动指纹隔离的热态连接池、并发初始化去重与 5 分钟 TTL 探测缓存
- `lib/broker-server.js`：独立 `detached` 守护进程（并发队列、会话映射、模型回退、`events/<runId>.jsonl` 持久化、空闲自退）
- `lib/broker-client.js`：宿主侧无状态 IPC 客户端（按需拉起、断线重连续订）
- `lib/agy-llm-adapter.js`：虚拟 `LlmAdapter`（双锁隔离、父会话权限收紧、附件图片解码、`BlockAssembler` 流式转换、子会话重启补齐）
- `lib/policy-prompt.js`：父 Agent 委派路由策略系统提示词
- `lib/index.js`：插件入口（`Config`、`AgyContinuableProvider`、`ToolSubagentPlugin`、`/sub_agy`、重启恢复、RPC）
- `src/client.js` / `lib/client.js`：极简设置页

## 安装

### 方式一：通过 npm 直接安装（推荐）

```sh
dsh plugin --profile desktop add @ander_kim/dsh-agy-acp
```

### 方式二：通过源码链接安装（开发调试）

```sh
git clone git@github.com:MinglvJin/dsh-agy-acp.git
cd dsh-agy-acp
npm install --legacy-peer-deps
npm run build
dsh plugin --profile desktop add link:$(pwd)
```

> 卸载插件：
> ```sh
> dsh plugin --profile desktop remove @ander_kim/dsh-agy-acp
> ```

## 开发与测试

```sh
npm run build       # 构建浏览器端设置页 lib/client.js
npm test            # 运行全部离线单测与集成测试（无需真实 agy 账号）
npm run test:live   # 调用本机 agy acp 执行真机冒烟测试
```

## License

MIT
