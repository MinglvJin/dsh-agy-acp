import assert from "node:assert/strict";
import {
	AgyAcpLlmAdapter,
	buildAcpPromptBlocks,
	extractLatestUserMessages,
	resolveEffectivePermissionMode,
	syncRecoveredRunToChildSession,
} from "../lib/agy-llm-adapter.js";

async function collectStream(iterable) {
	const chunks = [];
	for await (const chunk of iterable) {
		chunks.push(chunk);
	}
	return chunks;
}

async function runTests() {
	console.log("[Phase 3] 开始运行 test-llm-adapter.mjs...");

	let brokerCalled = false;
	const capturedStarts = [];
	const mockBrokerClient = {
		async streamRun(startParams, { onEvent }) {
			brokerCalled = true;
			capturedStarts.push(startParams);

			if (startParams.promptBlocks.some((b) => b.type === "text" && b.text.includes("[EMPTY_TEXT]"))) {
				onEvent({ kind: "thought", text: "只执行命令不说话" });
				onEvent({ kind: "tool_start", name: "run_command", inputSummary: "touch a" });
				onEvent({ kind: "tool_end", name: "run_command", status: "completed", outputSummary: "exit=0" });
				return {
					runId: startParams.runId,
					status: "completed",
					result: { usage: { inputTokens: 10, outputTokens: 2, totalTokens: 12 } },
				};
			}

			onEvent({ kind: "thought", text: "先分析问题。" });
			onEvent({ kind: "status", text: "切换到备用模型" });
			onEvent({ kind: "tool_start", name: "run_command", title: "echo ok", inputSummary: "echo ok" });
			onEvent({ kind: "tool_end", name: "run_command", status: "completed", outputSummary: "exit=0 · ok" });
			onEvent({ kind: "text", text: "第一段正文。" });
			onEvent({ kind: "text", text: "第二段正文。" });
			return {
				runId: startParams.runId,
				status: "completed",
				result: {
					usage: {
						inputTokens: 120,
						outputTokens: 30,
						cachedReadTokens: 40,
						cachedWriteTokens: 0,
						thoughtTokens: 15,
						totalTokens: 190,
					},
				},
			};
		},
	};

	const allowedSessions = new Map();
	allowedSessions.set("sub-sess-1", { cwd: "/tmp/work", parentId: "main-sess-1" });

	const mockAttachments = {
		async readImageRequest(ref) {
			return {
				data: Uint8Array.from([137, 80, 78, 71]),
				mediaType: ref.mediaType || "image/png",
			};
		},
	};

	const adapter = new AgyAcpLlmAdapter({
		brokerClient: mockBrokerClient,
		getConfig: () => ({
			model: "gemini-4-hydrogen-high",
			fallbackModels: ["gemini-4-neon-high"],
			reasoningEffort: "high",
			maxConcurrency: 2,
			stallTimeoutSeconds: 90,
			turnTimeoutSeconds: 0,
		}),
		allowedSessions,
		getAttachments: () => mockAttachments,
	});

	// 1. 锁 1：listModels 恒返回 []
	assert.deepEqual(await adapter.listModels("agy-acp"), [], "listModels() 必须恒返回空数组");

	// resolveModel 必须声明 image 输入能力以通过 dsh-subagent assertImageCapable 校验
	const resolvedModel = await adapter.resolveModel("agy-acp", "configured");
	assert.deepEqual(resolvedModel.inputModalities, ["text", "image"]);
	assert.equal(resolvedModel.context.contextWindow, 1048576);

	// 2. 锁 2：未登记的主会话 sessionId 调用 stream() 必须立即拒绝且不触发 Broker
	await assert.rejects(
		async () => {
			await collectStream(
				adapter.stream({
					sessionId: "main-session-unauthorized",
					messages: [{ role: "user", content: [{ type: "text", text: "偷跑" }] }],
				}),
			);
		},
		(err) => err.code === "INVALID_REQUEST" && err.message.includes("禁止在主会话"),
	);
	assert.equal(brokerCalled, false, "未授权会话绝不能触发 Broker");

	// 3. 多轮提取与多模态图片解码
	const messages = [
		{ role: "system", content: [{ type: "text", text: "DSH 系统提示词（应忽略）" }] },
		{ role: "user", content: [{ type: "text", text: "第1轮问题（应忽略）" }] },
		{ role: "assistant", content: [{ type: "text", text: "第1轮回答（应忽略）" }] },
		{
			role: "user",
			content: [
				{ type: "text", text: "第2轮看图" },
				{
					type: "image",
					offloaded: false,
					attachment: { id: "att-1", width: 800, height: 600, bytes: 1024, mediaType: "image/png" },
				},
			],
		},
		{ role: "user", content: [{ type: "text", text: "补充要求" }] },
	];

	const extracted = extractLatestUserMessages(messages);
	assert.equal(extracted.length, 2, "应合并最后一个 assistant 之后的连续 user 消息");
	const promptBlocks = await buildAcpPromptBlocks(extracted, mockAttachments);
	assert.equal(promptBlocks.length, 3);
	assert.deepEqual(promptBlocks[0], { type: "text", text: "第2轮看图" });
	assert.equal(promptBlocks[1].type, "image");
	assert.equal(promptBlocks[1].mimeType, "image/png");
	assert.equal(promptBlocks[1].data, Buffer.from([137, 80, 78, 71]).toString("base64"));
	assert.deepEqual(promptBlocks[2], { type: "text", text: "补充要求" });

	// 4 & 5. 流式 chunk 顺序、禁止 tool-call、BlockAssembler 兼容结构验证
	const chunks = await collectStream(
		adapter.stream({
			sessionId: "sub-sess-1",
			messages,
		}),
	);

	assert.equal(brokerCalled, true);
	assert.equal(capturedStarts[0].dshSessionId, "sub-sess-1");
	assert.equal(capturedStarts[0].cwd, "/tmp/work");
	assert.equal(capturedStarts[0].model, "gemini-4-hydrogen-high");

	assert.ok(
		!chunks.some((c) => c.type === "tool-call" || c.type === "tool-call-delta"),
		"严禁发出 tool-call / tool-call-delta chunk",
	);

	const reasoningText = chunks
		.filter((c) => c.type === "reasoning-delta")
		.map((c) => c.text)
		.join("");
	assert.ok(reasoningText.includes("先分析问题。"));
	assert.ok(reasoningText.includes("⚙ [run_command] echo ok"));
	assert.ok(reasoningText.includes("└ ✔ exit=0 · ok"));
	assert.ok(reasoningText.includes("· 切换到备用模型"));

	const bodyText = chunks
		.filter((c) => c.type === "text-delta")
		.map((c) => c.text)
		.join("");
	assert.equal(bodyText, "第一段正文。第二段正文。");

	const usageChunk = chunks.find((c) => c.type === "usage");
	assert.deepEqual(usageChunk, {
		type: "usage",
		usage: {
			inputTokens: 120,
			outputTokens: 30,
			totalTokens: 190,
			cacheReadTokens: 40,
		},
	});

	const finishChunk = chunks.at(-1);
	assert.deepEqual(finishChunk, { type: "finish", reason: { kind: "stop" } });

	// 6. 空正文兜底测试（防止 DSH 触发 EMPTY_RESPONSE）
	const emptyFallbackChunks = await collectStream(
		adapter.stream({
			sessionId: "sub-sess-1",
			messages: [{ role: "user", content: [{ type: "text", text: "[EMPTY_TEXT]" }] }],
		}),
	);
	const fallbackText = emptyFallbackChunks
		.filter((c) => c.type === "text-delta")
		.map((c) => c.text)
		.join("");
	assert.equal(fallbackText, "（agy 已完成操作）");

	// 7. 父会话 sandboxPolicy / planMode 权限收紧测试
	assert.equal(
		resolveEffectivePermissionMode("bypass_permissions", { parentPlanMode: true }),
		"plan",
		"父会话开启 planMode 时必须收紧为 plan",
	);
	assert.equal(
		resolveEffectivePermissionMode("bypass_permissions", { parentSandboxMode: "read-only" }),
		"read_only",
		"父会话处于 read-only 沙箱时必须收紧为 read_only",
	);
	assert.equal(
		resolveEffectivePermissionMode("bypass_permissions", { parentSandboxMode: "workspace-write" }),
		"accept_edits",
		"父会话处于 workspace-write 沙箱时应收紧为 accept_edits",
	);
	assert.equal(
		resolveEffectivePermissionMode("bypass_permissions", { parentSandboxMode: "danger-full-access" }),
		"bypass_permissions",
	);

	// 验证动态父会话策略透传给 Broker
	allowedSessions.set("sub-sess-ro", {
		cwd: "/tmp/ro",
		parentId: "main-ro",
		parentSandboxMode: "read-only",
		parentPlanMode: false,
	});
	await collectStream(
		adapter.stream({
			sessionId: "sub-sess-ro",
			messages: [{ role: "user", content: [{ type: "text", text: "只读检查" }] }],
		}),
	);
	assert.equal(capturedStarts.at(-1).permissionMode, "read_only", "stream() 必须把收紧后的 permissionMode 传给 Broker");

	// 8. 重启恢复补齐子代理 DSH Session JSONL 历史（未闭环 turn + 已中断 turn + 幂等）
	const openSession = {
		events: [
			{ type: "turn/start", data: { turn: 1 } },
			{ type: "step/start", data: { turn: 1, step: 1 } },
		],
		append(type, data) {
			this.events.push({ type, data });
		},
	};
	const fakeCreateAssistant = (input) => ({ role: "assistant", ...input });
	const synced1 = syncRecoveredRunToChildSession({
		session: openSession,
		run: { status: "completed", finalText: "补齐完成正文", usage: { inputTokens: 5, outputTokens: 3, totalTokens: 8 } },
		events: [
			{ kind: "thought", text: "后台思考过程" },
			{ kind: "tool_start", name: "run_command", inputSummary: "ls" },
			{ kind: "tool_end", name: "run_command", status: "completed", outputSummary: "exit=0" },
			{ kind: "text", text: "补齐完成正文" },
		],
		createAssistantMessageFn: fakeCreateAssistant,
	});
	assert.equal(synced1, true, "未闭环 turn 应成功补齐");
	assert.equal(openSession.events.at(-1).type, "turn/end");
	assert.equal(openSession.events.at(-1).data.reason.kind, "completed");
	const appendedMsg = openSession.events.find((e) => e.type === "assistant/message");
	assert.ok(appendedMsg.data.message.content.some((b) => b.type === "reasoning" && b.text.includes("后台思考过程")));
	assert.ok(appendedMsg.data.message.content.some((b) => b.type === "text" && b.text === "补齐完成正文"));

	// 再次补齐同一结果应幂等跳过
	const syncedDup = syncRecoveredRunToChildSession({
		session: openSession,
		run: { status: "completed", finalText: "补齐完成正文" },
		events: [{ kind: "text", text: "补齐完成正文" }],
		createAssistantMessageFn: fakeCreateAssistant,
	});
	assert.equal(syncedDup, false, "重复补齐应保持幂等不重复写入");

	// 已由 interruptedTurnClosers 闭合的会话应开启新 turn 补齐
	const interruptedSession = {
		events: [
			{ type: "turn/start", data: { turn: 1 } },
			{ type: "step/start", data: { turn: 1, step: 1 } },
			{ type: "step/end", data: { turn: 1, step: 1 } },
			{ type: "turn/end", data: { turn: 1, reason: { kind: "interrupted" } } },
		],
		append(type, data) {
			this.events.push({ type, data });
		},
	};
	const synced2 = syncRecoveredRunToChildSession({
		session: interruptedSession,
		run: { status: "completed", finalText: "恢复后的结果" },
		events: [],
		createAssistantMessageFn: fakeCreateAssistant,
	});
	assert.equal(synced2, true);
	assert.ok(interruptedSession.events.some((e) => e.type === "turn/start" && e.data.turn === 2));
	assert.equal(interruptedSession.events.at(-1).type, "turn/end");

	console.log("test-llm-adapter.mjs 全部通过!");
}

runTests().catch((err) => {
	console.error("test-llm-adapter.mjs 失败:", err);
	process.exit(1);
});
