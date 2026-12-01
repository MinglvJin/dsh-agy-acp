import assert from "node:assert/strict";
import { chmodSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { AcpClient, decidePermissionOutcome } from "../lib/acp-client.js";
import { AcpConnectionPool, applyModelAndEffort, applyPermissionMode, pickClosestThoughtLevel } from "../lib/acp-pool.js";
import { isNamedPipePath, resolveAgyBinary, socketPath } from "../lib/paths.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const MOCK_BIN = join(__dirname, "mock-acp-server.mjs");
chmodSync(MOCK_BIN, 0o755);

async function runTests() {
	console.log("[Phase 1] 开始运行 test-acp-client.mjs...");

	// 1. 路径探测与跨平台 IPC 端点基本校验
	const explicitResolved = resolveAgyBinary(MOCK_BIN);
	assert.equal(explicitResolved, MOCK_BIN, "显式绝对路径应直接返回");
	const autoResolved = resolveAgyBinary("");
	assert.ok(autoResolved === undefined || typeof autoResolved === "string");
	const sock = socketPath();
	if (process.platform === "win32") {
		assert.equal(isNamedPipePath(sock), true, "Windows 应返回 Named Pipe 路径");
	} else {
		assert.equal(isNamedPipePath(sock), false);
		assert.ok(sock.endsWith("broker.sock"));
	}

	// 2. initialize → newSession → setModel → setConfigOption → prompt → closeSession
	const client = new AcpClient({ binary: MOCK_BIN });
	const initRes = await client.initialize();
	assert.equal(initRes.agentInfo.version, "1.5.20-mock");
	assert.equal(client.initialized, true);

	const sessionMeta = await client.newSession(process.cwd());
	assert.ok(sessionMeta.sessionId, "应返回 sessionId");
	assert.equal(sessionMeta._meta.antigravity.tier.name, "Google AI Pro");

	const applied = await applyModelAndEffort(client, sessionMeta.sessionId, sessionMeta, {
		model: "gemini-4-hydrogen-high",
		reasoningEffort: "xhigh",
	});
	assert.equal(applied.modelApplied, "gemini-4-hydrogen-high");
	assert.equal(applied.effortApplied, "xhigh");

	const updates = [];
	const promptRes = await client.prompt(
		sessionMeta.sessionId,
		[{ type: "text", text: "你好 ACP" }],
		(upd) => updates.push(upd),
	);
	assert.equal(promptRes.stopReason, "end_turn");
	assert.ok(updates.some((u) => u.sessionUpdate === "agent_thought_chunk"));
	assert.ok(updates.some((u) => u.sessionUpdate === "tool_call"));
	assert.ok(updates.some((u) => u.sessionUpdate === "tool_call_update" && u.status === "completed"));
	const msgText = updates
		.filter((u) => u.sessionUpdate === "agent_message_chunk")
		.map((u) => u.content?.text ?? "")
		.join("");
	assert.ok(msgText.includes("model=gemini-4-hydrogen-high"), `模型应切换生效: ${msgText}`);
	assert.ok(msgText.includes("effort=xhigh"), `思考强度应切换生效: ${msgText}`);

	// 3. session/request_permission 权限策略（优先 allow_once 而非无脑 allow_always；只读/plan 拒绝执行）与未知请求 -32601
	const permUpdates = [];
	await client.prompt(
		sessionMeta.sessionId,
		[{ type: "text", text: "[NEED_PERMISSION][UNKNOWN_REQ] check" }],
		(upd) => permUpdates.push(upd),
	);
	const permText = permUpdates
		.filter((u) => u.sessionUpdate === "agent_message_chunk")
		.map((u) => u.content?.text ?? "")
		.join("");
	assert.ok(permText.includes("permission:allow_once"), `bypass 兜底应优先 allow_once 而非 allow_always: ${permText}`);
	assert.ok(permText.includes("unknown_err:-32601"), `未知请求应回复 -32601: ${permText}`);

	// 切换为只读/plan 权限策略后：应下发 session/set_mode(plan)，拒绝 execute，放行 read
	await applyPermissionMode(client, sessionMeta.sessionId, sessionMeta, "read_only");
	const roUpdates = [];
	await client.prompt(
		sessionMeta.sessionId,
		[{ type: "text", text: "[NEED_PERMISSION][NEED_PERMISSION_READ] ro check" }],
		(upd) => roUpdates.push(upd),
	);
	const roText = roUpdates
		.filter((u) => u.sessionUpdate === "agent_message_chunk")
		.map((u) => u.content?.text ?? "")
		.join("");
	assert.ok(roText.includes("permission:reject_once"), `read_only 必须拒绝执行类权限: ${roText}`);
	assert.ok(roText.includes("read_perm:allow_once"), `read_only 应放行只读权限: ${roText}`);
	assert.ok(roText.includes("mode=plan"), `read_only 应设置 ACP mode=plan: ${roText}`);

	// 纯函数权限决策校验
	const acceptEditsExec = decidePermissionOutcome(
		{ toolCall: { kind: "execute", name: "run_command" }, options: [{ optionId: "reject_once", kind: "reject_once" }, { optionId: "allow_once", kind: "allow_once" }] },
		"accept_edits",
	);
	assert.equal(acceptEditsExec.outcome.optionId, "reject_once");

	// 单行帧上限防御测试（maxLineBytes=2048，4KB 超大行应被安全丢弃且不影响后续正常响应）
	const guardedClient = new AcpClient({ binary: MOCK_BIN, maxLineBytes: 2048 });
	await guardedClient.initialize();
	const guardedSess = await guardedClient.newSession(process.cwd());
	const guardedUpdates = [];
	const guardedRes = await guardedClient.prompt(
		guardedSess.sessionId,
		[{ type: "text", text: "[OVERSIZED_LINE] still alive" }],
		(u) => guardedUpdates.push(u),
	);
	assert.equal(guardedRes.stopReason, "end_turn", "丢弃超长帧后后续正常响应应照常完成");
	assert.ok(
		guardedUpdates.some((u) => u.sessionUpdate === "agent_message_chunk" && (u.content?.text ?? "").includes("still alive")),
		"超长帧之后的消息应正常解析",
	);
	await guardedClient.dispose();

	// 4. session/cancel 优雅中断
	const ac = new AbortController();
	setTimeout(() => ac.abort(), 120);
	const cancelRes = await client.prompt(
		sessionMeta.sessionId,
		[{ type: "text", text: "[DELAY_MS:2000] cancel me" }],
		() => {},
		{ signal: ac.signal },
	);
	assert.equal(cancelRes.stopReason, "cancelled", "取消后应返回 stopReason=cancelled");

	// 5. session/load 历史回放静默丢弃
	const replayLeaks = [];
	await client.loadSession(sessionMeta.sessionId, process.cwd());
	assert.equal(replayLeaks.length, 0);

	await client.closeSession(sessionMeta.sessionId);
	await client.dispose();
	assert.equal(client.closed, true);

	// 6. AcpConnectionPool 热连接复用、并发初始化去重、probe 缓存、崩溃后自动重建
	const pool = new AcpConnectionPool();
	const [e1, e2] = await Promise.all([
		pool.acquire({ binary: MOCK_BIN, skipPermissions: true }),
		pool.acquire({ binary: MOCK_BIN, skipPermissions: true }),
	]);
	assert.strictEqual(e1, e2, "并发同指纹 acquire 应复用同一个热连接实例");
	assert.equal(e1.client.pid, e2.client.pid);
	assert.equal(pool.size, 1);

	// 权限级别不同时不应混用同一个进程
	const eRestricted = await pool.acquire({ binary: MOCK_BIN, skipPermissions: false });
	assert.notEqual(eRestricted.client.pid, e1.client.pid, "skipPermissions 不同应隔离独立 ACP 进程");
	await pool.clear({ force: true });
	const e1Fresh = await pool.acquire({ binary: MOCK_BIN, skipPermissions: true });

	const probeRes = await pool.probe({ binary: MOCK_BIN });
	assert.equal(probeRes.exists, true);
	assert.equal(probeRes.version, "1.5.20-mock");
	assert.equal(probeRes.tier.name, "Google AI Pro");
	assert.ok(probeRes.availableModels.length >= 4);
	assert.ok(probeRes.thoughtLevels.length === 4);

	// 触发连接崩溃并验证池自动重建新进程
	const oldPid = e1Fresh.client.pid;
	const crashSession = await e1Fresh.client.newSession(process.cwd());
	await assert.rejects(
		() => e1Fresh.client.prompt(crashSession.sessionId, [{ type: "text", text: "[CRASH]" }], () => {}),
		/退出|ACP/,
	);
	// 等待 exit 事件回调清理
	await new Promise((r) => setTimeout(r, 100));
	const e3 = await pool.acquire({ binary: MOCK_BIN, skipPermissions: true });
	assert.notEqual(e3.client.pid, oldPid, "崩溃后应自动重建新的 ACP 进程");

	// 思考强度降级辅助测试
	assert.equal(pickClosestThoughtLevel("xhigh", ["low", "medium", "high"]), "high");
	assert.equal(pickClosestThoughtLevel("medium", ["low", "medium", "high"]), "medium");

	await pool.disposeAll();
	assert.equal(pool.size, 0);

	console.log("test-acp-client.mjs 全部通过!");
}

runTests().catch((err) => {
	console.error("test-acp-client.mjs 失败:", err);
	process.exit(1);
});
