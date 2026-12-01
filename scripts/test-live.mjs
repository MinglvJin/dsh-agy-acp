import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { BrokerClient } from "../lib/broker-client.js";
import { resolveAgyBinary } from "../lib/paths.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = join(__dirname, "..");

async function runLive() {
	const agyBin = resolveAgyBinary("");
	assert.ok(agyBin, "未找到本机 agy 可执行文件");
	console.log(`[Phase 5 --live] 使用 agy 二进制: ${agyBin}`);

	const tempHome =
		process.platform === "win32"
			? mkdtempSync(join(tmpdir(), "dsh-agy-live-"))
			: mkdtempSync("/tmp/dsh-agy-live-");
	const prevDshHome = process.env.DSH_HOME;
	process.env.DSH_HOME = tempHome;

	const client = new BrokerClient({ env: { DSH_AGY_BROKER_IDLE_MS: "120000" } });
	try {
		// 1. 真实 probe：版本、订阅等级、模型列表与思考档位
		console.log("1/3 正在执行真实 probe...");
		const probeRes = await client.probe({ binary: agyBin, forceRefresh: true });
		console.log("probe 结果:", {
			exists: probeRes.exists,
			binary: probeRes.binary,
			version: probeRes.version,
			tier: probeRes.tier,
			defaultModel: probeRes.defaultModel,
			availableModelCount: probeRes.availableModels?.length ?? 0,
			thoughtLevels: probeRes.thoughtLevels?.map((t) => t.value) ?? [],
		});
		assert.equal(probeRes.exists, true, `probe 失败: ${probeRes.error}`);
		assert.ok(probeRes.version, "应返回 agy 版本号");
		assert.ok((probeRes.availableModels?.length ?? 0) > 0, "应返回可用模型列表");
		assert.ok((probeRes.thoughtLevels?.length ?? 0) > 0, "应返回思考强度档位");

		// 2. 真实单轮 + 工具执行（echo hello_acp）+ 记忆暗号供第 2 轮验证
		console.log("2/3 正在执行第 1 轮真实问答与工具调用...");
		const dshSessionId = `live-test-session-${Date.now()}`;
		const turn1Events = [];
		const r1 = await client.streamRun(
			{
				dshSessionId,
				parentId: "live-parent",
				cwd: PLUGIN_ROOT,
				promptBlocks: [
					{
						type: "text",
						text: "请执行 shell 命令 `echo hello_acp` 并告诉我输出结果；同时请记住我设定的测试暗号是「极光7799」。",
					},
				],
				reasoningEffort: "low",
				stallTimeoutSeconds: 90,
				turnTimeoutSeconds: 120,
				binary: agyBin,
			},
			{
				onEvent: (ev) => {
					turn1Events.push(ev);
				},
			},
		);
		console.log("第 1 轮状态:", r1.status, "| acpSessionId:", r1.result?.acpSessionId);
		console.log("第 1 轮事件数:", turn1Events.length, "| usage:", r1.result?.usage);
		console.log("第 1 轮回复:", r1.result?.finalText);
		assert.equal(r1.status, "completed", `第 1 轮失败: ${r1.error}`);
		assert.ok(
			turn1Events.some((e) => e.kind === "tool_start"),
			"第 1 轮应观测到真实工具调用事件",
		);
		assert.ok(r1.result.finalText.includes("hello_acp"), "第 1 轮回复应包含命令输出 hello_acp");

		// 3. 同一 dshSessionId 第 2 轮追问验证上下文保持
		console.log("3/3 正在执行第 2 轮多轮追问...");
		const r2 = await client.streamRun({
			dshSessionId,
			parentId: "live-parent",
			cwd: PLUGIN_ROOT,
			promptBlocks: [
				{
					type: "text",
					text: "只回答我上一轮让你记住的测试暗号是什么？不要再执行工具。",
				},
			],
			reasoningEffort: "low",
			stallTimeoutSeconds: 90,
			turnTimeoutSeconds: 90,
			binary: agyBin,
		});
		console.log("第 2 轮状态:", r2.status, "| acpSessionId:", r2.result?.acpSessionId);
		console.log("第 2 轮回复:", r2.result?.finalText);
		assert.equal(r2.status, "completed", `第 2 轮失败: ${r2.error}`);
		assert.equal(r2.result.acpSessionId, r1.result.acpSessionId, "第 2 轮必须复用同一 acpSessionId");
		assert.ok(r2.result.finalText.includes("7799"), `第 2 轮未记住第 1 轮暗号: ${r2.result.finalText}`);

		console.log("[Phase 5 --live] 全部真机冒烟测试通过!");
	} finally {
		// 清理临时测试 Broker，绝不污染生产 ~/.dsh/storages/dsh-agy-acp
		try {
			if (await client.pingIfRunning(1000)) {
				await client.request("broker/shutdown", {}, { timeoutMs: 3000 });
			}
		} catch {}
		if (prevDshHome === undefined) delete process.env.DSH_HOME;
		else process.env.DSH_HOME = prevDshHome;
		rmSync(tempHome, { recursive: true, force: true });
	}
}

runLive().catch((err) => {
	console.error("[Phase 5 --live] 测试失败:", err);
	process.exit(1);
});
