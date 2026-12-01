# AGENTS.md

本仓库是跨平台（macOS / Linux / Windows）的 DeepSeek Harness（DSH）插件 `dsh-agy-acp`，通过官方 `agy acp` 协议将本机 Antigravity 集成为 DSH 原生一等公民子代理。

## 完成改动后的固定动作

1. 如更新了前端设置页 `src/client.js`，重新构建客户端：
   ```sh
   npm run build
   ```
2. 运行全部离线单元与集成测试：
   ```sh
   npm test
   ```
3. 如涉及协议或路由改动，运行真机冒烟测试：
   ```sh
   npm run test:live
   ```
4. 清理临时产物（不要提交 `node_modules/`、`lib/client.raw.cjs`、`*.tgz`）。

## 注意事项

- **不要结束 DSH Desktop 进程树**：重启或重载插件由用户界面操作，或使用 DSH CLI 管理。
- **不要安装 `@deepseek-ai/*` 或公共 npm `schemastery` 到本地 `node_modules`**：由 DSH 宿主通过 `peerDependencies` 注入（特别是 `@deepseek-ai/schemastery`）。
- **所有人工注释、日志关键说明与 Git 提交信息统一使用中文**。
- **跨平台路径探测与进程启动**：
  - macOS / Linux 保持代理包装器路径优先（如 `/opt/homebrew/bin/agy` → `/usr/local/bin/agy` → `PATH` → `~/.local/bin/agy`），确保图形界面启动时代理环境变量不丢失；
  - Windows 须按 `PATHEXT` 探测 `agy.exe` / `agy.cmd` 及常见安装目录，`.cmd` / `.bat` 包装脚本需经 `shell: true` 启动，Broker IPC 使用哈希隔离的 Named Pipe（`\\.\pipe\dsh-agy-acp-<hash>`）。
- **严禁在 `AgyAcpLlmAdapter.stream()` 发出 `tool-call` / `tool-call-delta` chunk**，外部工具进度一律写入 `reasoning-delta`。
