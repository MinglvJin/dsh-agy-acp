import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { BrokerClient } from "../lib/broker-client.js";
import { isNamedPipePath, pidPath, runEventsPath, socketPath } from "../lib/paths.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const MOCK_BIN = join(__dirname, "mock-acp-server.mjs");
chmodSync(MOCK_BIN, 0o755);

async function runTests() {
	console.log("[Phase 2] 开始运行 test-broker.mjs...");
	// macOS Unix Socket 路径上限为 104 字节，POSIX 下优先使用短路径 /tmp
	const tempHome =
		process.platform === "win32"
			? mkdtempSync(join(tmpdir(), "dsh-agy-"))
			: mkdtempSync("/tmp/dsh-agy-");
	const prevDshHome = process.env.DSH_HOME;
	process.env.DSH_HOME = tempHome;

	try {
		// 1. 按需自动拉起 detached Broker & Unix Socket 0600 权限
		const client = new BrokerClient({ env: { DSH_AGY_BROKER_IDLE_MS: "1200" } });
		assert.equal(await client.pingIfRunning(), null, "未启动时 pingIfRunning 应返回 null");

		const ping = await client.ensureBroker();
		assert.ok(ping.pid > 0, "Broker 应返回有效 PID");
		assert.ok(existsSync(pidPath()), "应创建 broker.pid");
		if (!isNamedPipePath(socketPath())) {
			assert.ok(existsSync(socketPath()), "应创建 broker.sock");
			const sockMode = statSync(socketPath()).mode & 0o777;
			assert.equal(sockMode, 0o600, `broker.sock 权限应为 0600，实际为 ${sockMode.toString(8)}`);
		}

		const probeRes = await client.probe({ binary: MOCK_BIN });
		assert.equal(probeRes.exists, true);
		assert.equal(probeRes.tier.name, "Google AI Pro");

		// 2. 同一 dshSessionId 第 1 轮与第 2 轮复用同一 acpSessionId 并保持上下文
		const dshSessionId = "dsh-sess-multiturn-1";
		const r1 = await client.streamRun({
			dshSessionId,
			parentId: "parent-1",
			cwd: process.cwd(),
			promptBlocks: [{ type: "text", text: "记住暗号:蓝鲸42" }],
			model: "gemini-4-neon-high",
			reasoningEffort: "high",
			binary: MOCK_BIN,
		});
		assert.equal(r1.status, "completed");
		assert.ok(r1.result.acpSessionId, "第 1 轮应分配 acpSessionId");
		assert.ok(r1.result.finalText.includes("turn=1|"), r1.result.finalText);

		const r2 = await client.streamRun({
			dshSessionId,
			parentId: "parent-1",
			cwd: process.cwd(),
			promptBlocks: [{ type: "text", text: "暗号是什么" }],
			model: "gemini-4-neon-high",
			reasoningEffort: "high",
			binary: MOCK_BIN,
		});
		assert.equal(r2.status, "completed");
		assert.equal(r2.result.acpSessionId, r1.result.acpSessionId, "第 2 轮必须复用同一 acpSessionId");
		assert.ok(r2.result.finalText.includes("turn=2|"), r2.result.finalText);
		assert.ok(r2.result.finalText.includes("记住暗号:蓝鲸42"), "第 2 轮应保留第 1 轮历史");

		// 3. 核心验收：客户端中途强制断开 Socket，Broker 任务不断开，新客户端按 afterSeq 续订拿全量结果
		const disconnectRunId = "run-disconnect-resume-1";
		await client.request("run/start", {
			runId: disconnectRunId,
			dshSessionId: "dsh-sess-disconnect",
			parentId: "parent-1",
			cwd: process.cwd(),
			promptBlocks: [{ type: "text", text: "[DELAY_MS:1200] keep going" }],
			binary: MOCK_BIN,
		});

		// 手动建立原始 Socket 订阅，收到第 1 条事件后强制 destroy() 模拟 DSH 崩溃/重启
		let lastSeqBeforeCrash = 0;
		const receivedBeforeCrash = [];
		await new Promise((resolve, reject) => {
			const rawSock = net.createConnection(socketPath());
			let buf = "";
			rawSock.on("error", reject);
			rawSock.on("connect", () => {
				rawSock.write(
					`${JSON.stringify({ id: 1, method: "run/subscribe", params: { runId: disconnectRunId, afterSeq: 0 } })}\n`,
				);
			});
			rawSock.on("data", (chunk) => {
				buf += chunk.toString("utf8");
				let idx;
				while ((idx = buf.indexOf("\n")) !== -1) {
					const line = buf.slice(0, idx).trim();
					buf = buf.slice(idx + 1);
					if (!line) continue;
					const msg = JSON.parse(line);
					if (msg.event === "run/event") {
						receivedBeforeCrash.push(msg);
						lastSeqBeforeCrash = msg.seq;
						if (receivedBeforeCrash.length >= 2) {
							rawSock.destroy();
							resolve();
							return;
						}
					}
				}
			});
		});

		assert.ok(lastSeqBeforeCrash >= 2, "断线前应至少收到 2 条事件");

		// 模拟新宿主（新 BrokerClient）在短暂重启窗口后按 afterSeq 续订
		await new Promise((r) => setTimeout(r, 400));
		const client2 = new BrokerClient({ env: { DSH_AGY_BROKER_IDLE_MS: "1200" } });
		const resumedEvents = [];
		const resumedDone = await client2.subscribeRun(disconnectRunId, {
			afterSeq: lastSeqBeforeCrash,
			onEvent: (data, seq) => resumedEvents.push({ seq, data }),
		});
		assert.equal(resumedDone.status, "completed", "断线后 Broker 应继续跑完至 completed");
		assert.ok(resumedEvents.length > 0, "续订应补收到后续增量事件");
		assert.ok(
			resumedEvents.every((e) => e.seq > lastSeqBeforeCrash),
			"续订事件序号应严格大于 lastSeqBeforeCrash，无重复推送",
		);
		assert.ok(resumedDone.result.finalText.includes("[step-1]"), "应完整拿到最终输出");
		assert.ok(resumedDone.result.finalText.includes("keep going"), "应完整拿到最终输出");

		await client2.ackRun(disconnectRunId);
		const runsAfterAck = await client2.listRuns();
		const targetSummary = runsAfterAck.runs.find((r) => r.runId === disconnectRunId);
		assert.equal(targetSummary?.delivered, true, "ackRun 后 delivered 应为 true");

		// 4. 并发上限排队 + 首事件卡死触发模型回退链
		const tStart = Date.now();
		const [q1, q2] = await Promise.all([
			client2.streamRun({
				dshSessionId: "dsh-queue-1",
				cwd: process.cwd(),
				promptBlocks: [{ type: "text", text: "[DELAY_MS:400] q1" }],
				maxConcurrency: 1,
				binary: MOCK_BIN,
			}),
			client2.streamRun({
				dshSessionId: "dsh-queue-2",
				cwd: process.cwd(),
				promptBlocks: [{ type: "text", text: "[DELAY_MS:400] q2" }],
				maxConcurrency: 1,
				binary: MOCK_BIN,
			}),
		]);
		const elapsed = Date.now() - tStart;
		assert.equal(q1.status, "completed");
		assert.equal(q2.status, "completed");
		assert.ok(elapsed >= 700, `maxConcurrency=1 应串行排队执行（实测 ${elapsed}ms）`);

		const fallbackEvents = [];
		const fbRes = await client2.streamRun(
			{
				dshSessionId: "dsh-fallback-1",
				cwd: process.cwd(),
				promptBlocks: [{ type: "text", text: "[STALL_ON_MODEL:gemini-4-neon-high] recover me" }],
				model: "gemini-4-neon-high",
				fallbackModels: ["gemini-4-hydrogen-high"],
				stallTimeoutSeconds: 1,
				binary: MOCK_BIN,
			},
			{ onEvent: (ev) => fallbackEvents.push(ev) },
		);
		assert.equal(fbRes.status, "completed", "首模型卡死应回退到第二个模型并成功");
		assert.ok(
			fallbackEvents.some((ev) => ev.kind === "status" && ev.text.includes("gemini-4-hydrogen-high")),
			"应发出模型切换状态事件",
		);
		assert.ok(
			fbRes.result.finalText.includes("model=gemini-4-hydrogen-high"),
			`最终结果应来自回退模型: ${fbRes.result.finalText}`,
		);

		// 4.5 验证只读权限模式透传 + 逐条事件 jsonl 落盘在 Broker 重启后仍可完整回放
		const roRun = await client2.streamRun({
			dshSessionId: "dsh-readonly-1",
			cwd: process.cwd(),
			promptBlocks: [{ type: "text", text: "[NEED_PERMISSION][NEED_PERMISSION_READ] inspect" }],
			permissionMode: "read_only",
			binary: MOCK_BIN,
		});
		assert.equal(roRun.status, "completed");
		assert.ok(roRun.result.finalText.includes("permission:reject_once"), roRun.result.finalText);
		assert.ok(roRun.result.finalText.includes("read_perm:allow_once"), roRun.result.finalText);
		assert.ok(roRun.result.finalText.includes("mode=plan"), roRun.result.finalText);
		assert.ok(existsSync(runEventsPath(roRun.runId)), "应为运行创建持久化 events/<runId>.jsonl");

		// 主动关闭 Broker 再重新拉起，验证重启后仍能按 afterSeq 回放历史事件
		await client2.request("broker/shutdown", {}, { timeoutMs: 2000 });
		await new Promise((r) => setTimeout(r, 250));
		const clientAfterRestart = new BrokerClient({ env: { DSH_AGY_BROKER_IDLE_MS: "1200" } });
		await clientAfterRestart.ensureBroker();
		const replayedAfterRestart = [];
		const replayDone = await clientAfterRestart.subscribeRun(roRun.runId, {
			afterSeq: 0,
			onEvent: (data, seq) => replayedAfterRestart.push({ seq, data }),
		});
		assert.equal(replayDone.status, "completed");
		assert.ok(
			replayedAfterRestart.some((e) => e.data?.kind === "thought"),
			"Broker 重启后应从 events/<runId>.jsonl 完整回放 thought 事件",
		);
		assert.ok(
			replayedAfterRestart.some((e) => e.data?.kind === "text"),
			"Broker 重启后应从 events/<runId>.jsonl 完整回放 text 事件",
		);

		// 5. 空闲超期自动优雅退出（DSH_AGY_BROKER_IDLE_MS = 1200）
		await new Promise((r) => setTimeout(r, 2200));
		assert.equal(await clientAfterRestart.pingIfRunning(500), null, "空闲超期后 Broker 应自动退出");
		if (!isNamedPipePath(socketPath())) {
			assert.equal(existsSync(socketPath()), false, "Broker 自动退出后应清理 broker.sock");
		}

		console.log("test-broker.mjs 全部通过!");
	} finally {
		// 保险清理测试 Broker（若测试失败残留）
		try {
			const cleanupClient = new BrokerClient();
			if (await cleanupClient.pingIfRunning(300)) {
				await cleanupClient.request("broker/shutdown", {}, { timeoutMs: 1000 });
			}
		} catch {}
		if (prevDshHome === undefined) delete process.env.DSH_HOME;
		else process.env.DSH_HOME = prevDshHome;
		rmSync(tempHome, { recursive: true, force: true });
	}
}

runTests().catch((err) => {
	console.error("test-broker.mjs 失败:", err);
	process.exit(1);
});
