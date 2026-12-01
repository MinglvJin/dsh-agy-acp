#!/usr/bin/env node
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";

const STATE_FILE = process.env.MOCK_ACP_STATE_FILE || "";

const BASE_MODELS = [
	{ value: "gemini-4-neon", name: "Gemini 4 Neon" },
	{ value: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen" },
	{ value: "claude-opus-5-5", name: "Claude Opus 5.5" },
];

const THOUGHT_LEVELS = [
	{ value: "low", name: "Low" },
	{ value: "medium", name: "Medium" },
	{ value: "high", name: "High" },
	{ value: "xhigh", name: "Extra" },
];

const AVAILABLE_MODELS = [
	{ modelId: "gemini-4-neon-high", name: "Gemini 4 Neon (High)" },
	{ modelId: "gemini-4-neon-xhigh", name: "Gemini 4 Neon (XHigh)" },
	{ modelId: "gemini-4-hydrogen-high", name: "Gemini 4 Hydrogen (High)" },
	{ modelId: "claude-opus-5-5-high", name: "Claude Opus 5.5 (High)" },
];

/**
 * 读取/保存跨进程持久化会话状态（用于测试 session/load 历史回放与续话）。
 */
function loadPersistedSessions() {
	if (!STATE_FILE || !existsSync(STATE_FILE)) return new Map();
	try {
		const raw = JSON.parse(readFileSync(STATE_FILE, "utf8"));
		return new Map(Object.entries(raw));
	} catch {
		return new Map();
	}
}

function savePersistedSessions(map) {
	if (!STATE_FILE) return;
	try {
		writeFileSync(STATE_FILE, JSON.stringify(Object.fromEntries(map)), "utf8");
	} catch {}
}

const sessions = loadPersistedSessions();
const activePrompts = new Map();
const pendingServerRequests = new Map();
let nextServerReqId = 900000;

function send(msg) {
	process.stdout.write(`${JSON.stringify(msg)}\n`);
}

function sendUpdate(sessionId, update) {
	send({
		jsonrpc: "2.0",
		method: "session/update",
		params: { sessionId, update },
	});
}

function requestClient(method, params) {
	const id = nextServerReqId++;
	return new Promise((resolve, reject) => {
		pendingServerRequests.set(id, { resolve, reject });
		send({ jsonrpc: "2.0", id, method, params });
	});
}

function buildConfigOptions(session) {
	return [
		{
			id: "model",
			category: "model",
			type: "select",
			currentValue: session.baseModel,
			options: BASE_MODELS,
		},
		{
			id: "thought_level",
			category: "thought_level",
			type: "select",
			currentValue: session.thoughtLevel,
			options: THOUGHT_LEVELS,
		},
	];
}

async function handlePrompt(msg) {
	const { id, params } = msg;
	const sessionId = params?.sessionId;
	const session = sessions.get(sessionId);
	if (!session) {
		send({ jsonrpc: "2.0", id, error: { code: -32004, message: `未知会话: ${sessionId}` } });
		return;
	}

	const blocks = Array.isArray(params?.prompt) ? params.prompt : [];
	const text = blocks.filter((b) => b?.type === "text").map((b) => b.text).join("\n");
	const imageCount = blocks.filter((b) => b?.type === "image").length;

	if (text.includes("[CRASH]")) {
		process.stderr.write("mock acp simulated crash\n");
		process.exit(1);
	}

	// 先发送非实质元数据通知，验证客户端/Broker 不会误判为实质首输出
	sendUpdate(sessionId, { sessionUpdate: "available_commands_update", availableCommands: [] });
	sendUpdate(sessionId, { sessionUpdate: "usage_update", used: 0, size: 1048576 });

	const cancelCtrl = new AbortController();
	activePrompts.set(sessionId, { id, cancelCtrl });

	try {
		// 检查模型卡死模拟指令
		const stallMatch = /\[STALL_ON_MODEL:([^\]]+)\]/.exec(text);
		if (stallMatch && (session.model === stallMatch[1] || session.baseModel === stallMatch[1])) {
			await new Promise((resolve) => {
				cancelCtrl.signal.addEventListener("abort", resolve, { once: true });
			});
			send({
				jsonrpc: "2.0",
				id,
				result: { stopReason: "cancelled", usage: { inputTokens: 1, outputTokens: 0, totalTokens: 1 } },
			});
			return;
		}

		// 检查模拟错误指令
		const errMatch = /\[FAIL_ON_MODEL:([^\]]+)\]/.exec(text);
		if (errMatch && (session.model === errMatch[1] || session.baseModel === errMatch[1])) {
			send({
				jsonrpc: "2.0",
				id,
				error: { code: -32000, message: `模拟模型错误: ${errMatch[1]}` },
			});
			return;
		}

		if (text.includes("[OVERSIZED_LINE]")) {
			// 发送超过测试单行帧上限（2KB）的超长行，验证客户端安全丢弃而不影响后续正常帧
			process.stdout.write(`${JSON.stringify({ noise: "x".repeat(4096) })}\n`);
		}

		if (text.includes("[NEED_PERMISSION]")) {
			const permRes = await requestClient("session/request_permission", {
				sessionId,
				toolCall: { toolCallId: "perm-1", kind: "execute", name: "run_command", title: "Run echo" },
				options: [
					{ optionId: "reject_once", kind: "reject_once", name: "Reject" },
					{ optionId: "allow_once", kind: "allow_once", name: "Allow once" },
					{ optionId: "allow_always", kind: "allow_always", name: "Allow always" },
				],
			});
			sendUpdate(sessionId, {
				sessionUpdate: "agent_message_chunk",
				content: { type: "text", text: `permission:${permRes?.outcome?.optionId ?? permRes?.outcome?.outcome ?? "none"} ` },
			});
		}

		if (text.includes("[NEED_PERMISSION_READ]")) {
			const permRes = await requestClient("session/request_permission", {
				sessionId,
				toolCall: { toolCallId: "perm-read-1", kind: "read", name: "read_file", title: "Read README" },
				options: [
					{ optionId: "reject_once", kind: "reject_once", name: "Reject" },
					{ optionId: "allow_once", kind: "allow_once", name: "Allow once" },
					{ optionId: "allow_always", kind: "allow_always", name: "Allow always" },
				],
			});
			sendUpdate(sessionId, {
				sessionUpdate: "agent_message_chunk",
				content: { type: "text", text: `read_perm:${permRes?.outcome?.optionId ?? "none"} ` },
			});
		}

		if (text.includes("[UNKNOWN_REQ]")) {
			try {
				await requestClient("custom/unknown_method", { ping: true });
			} catch (err) {
				sendUpdate(sessionId, {
					sessionUpdate: "agent_message_chunk",
					content: { type: "text", text: `unknown_err:${err.code} ` },
				});
			}
		}

		sendUpdate(sessionId, {
			sessionUpdate: "agent_thought_chunk",
			content: { type: "text", text: `思考中(model=${session.model}, effort=${session.thoughtLevel})` },
		});

		const delayMatch = /\[DELAY_MS:(\d+)\]/.exec(text);
		const delayMs = delayMatch ? Number(delayMatch[1]) : 0;
		if (delayMs > 0) {
			const chunkCount = Math.max(1, Math.floor(delayMs / 250));
			const stepMs = Math.floor(delayMs / chunkCount);
			for (let i = 0; i < chunkCount; i++) {
				if (cancelCtrl.signal.aborted) break;
				await new Promise((resolve) => {
					const t = setTimeout(resolve, stepMs);
					cancelCtrl.signal.addEventListener("abort", () => {
						clearTimeout(t);
						resolve();
					}, { once: true });
				});
				if (!cancelCtrl.signal.aborted) {
					sendUpdate(sessionId, {
						sessionUpdate: "agent_message_chunk",
						content: { type: "text", text: `[step-${i + 1}]` },
					});
				}
			}
			if (cancelCtrl.signal.aborted) {
				send({
					jsonrpc: "2.0",
					id,
					result: { stopReason: "cancelled", usage: { inputTokens: 10, outputTokens: 2, totalTokens: 12 } },
				});
				return;
			}
		}

		sendUpdate(sessionId, {
			sessionUpdate: "tool_call",
			toolCallId: "call_mock_1",
			name: "run_command",
			status: "in_progress",
			kind: "execute",
			title: "echo hello_acp",
			rawInput: { CommandLine: "echo hello_acp" },
		});

		sendUpdate(sessionId, {
			sessionUpdate: "tool_call_update",
			toolCallId: "call_mock_1",
			name: "run_command",
			status: "completed",
			kind: "execute",
			title: "echo hello_acp",
			rawOutput: { output: "hello_acp\n", exit_code: 0 },
		});

		const turnNo = session.history.length + 1;
		session.history.push(text);
		savePersistedSessions(sessions);

		const reply = `turn=${turnNo}|model=${session.model}|effort=${session.thoughtLevel}|mode=${session.mode ?? "default"}|images=${imageCount}|prev=${session.history.slice(0, -1).join(";")}|echo=${text}`;
		sendUpdate(sessionId, {
			sessionUpdate: "agent_message_chunk",
			content: { type: "text", text: reply },
		});

		send({
			jsonrpc: "2.0",
			id,
			result: {
				stopReason: "end_turn",
				usage: {
					inputTokens: 100,
					outputTokens: 25,
					cachedReadTokens: 10,
					cachedWriteTokens: 0,
					thoughtTokens: 15,
					totalTokens: 150,
				},
			},
		});
	} finally {
		activePrompts.delete(sessionId);
	}
}

let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
	buf += chunk;
	let idx;
	while ((idx = buf.indexOf("\n")) !== -1) {
		const line = buf.slice(0, idx).replace(/\r$/, "").trim();
		buf = buf.slice(idx + 1);
		if (!line) continue;
		let msg;
		try {
			msg = JSON.parse(line);
		} catch {
			continue;
		}
		if (msg.id !== undefined && !msg.method && ("result" in msg || "error" in msg)) {
			const pending = pendingServerRequests.get(msg.id);
			if (pending) {
				pendingServerRequests.delete(msg.id);
				if (msg.error) pending.reject(msg.error);
				else pending.resolve(msg.result);
			}
			continue;
		}

		if (msg.method === "initialize") {
			send({
				jsonrpc: "2.0",
				id: msg.id,
				result: {
					protocolVersion: 1,
					agentCapabilities: {
						loadSession: true,
						promptCapabilities: { image: true, audio: false, embeddedContext: true },
						sessionCapabilities: { resume: {}, close: {}, load: {}, list: {} },
					},
					agentInfo: { name: "Antigravity ACP Server", version: "1.5.20-mock" },
				},
			});
		} else if (msg.method === "session/new") {
			const sessionId = randomUUID();
			const session = {
				sessionId,
				cwd: msg.params?.cwd ?? process.cwd(),
				model: "gemini-4-neon-high",
				baseModel: "gemini-4-neon",
				thoughtLevel: "high",
				mode: "default",
				history: [],
			};
			sessions.set(sessionId, session);
			savePersistedSessions(sessions);
			send({
				jsonrpc: "2.0",
				id: msg.id,
				result: {
					sessionId,
					models: { currentModelId: session.model, availableModels: AVAILABLE_MODELS },
					modes: {
						currentModeId: session.mode,
						availableModes: [
							{ id: "default", name: "Default" },
							{ id: "accept-edits", name: "Accept edits" },
							{ id: "auto", name: "Auto" },
							{ id: "plan", name: "Plan" },
						],
					},
					configOptions: buildConfigOptions(session),
					_meta: { antigravity: { tier: { name: "Google AI Pro", id: "g1-pro-tier" } } },
				},
			});
		} else if (msg.method === "session/set_mode") {
			const sid = msg.params?.sessionId;
			const session = sessions.get(sid);
			if (session && msg.params?.modeId) {
				session.mode = msg.params.modeId;
				savePersistedSessions(sessions);
			}
			send({ jsonrpc: "2.0", id: msg.id, result: { currentModeId: session?.mode ?? "default" } });
		} else if (msg.method === "session/load") {
			const sid = msg.params?.sessionId;
			const session = sessions.get(sid);
			if (!session) {
				send({ jsonrpc: "2.0", id: msg.id, error: { code: -32004, message: "session not found" } });
				continue;
			}
			// 回放历史消息通知，验证调用方会静默吸收回放而不污染新一轮输出
			sendUpdate(sid, {
				sessionUpdate: "agent_message_chunk",
				content: { type: "text", text: "[REPLAY_HISTORY_SHOULD_BE_IGNORED]" },
			});
			send({
				jsonrpc: "2.0",
				id: msg.id,
				result: {
					sessionId: sid,
					models: { currentModelId: session.model, availableModels: AVAILABLE_MODELS },
					configOptions: buildConfigOptions(session),
				},
			});
		} else if (msg.method === "session/set_model") {
			const sid = msg.params?.sessionId;
			const session = sessions.get(sid);
			if (session) {
				session.model = msg.params.modelId;
				session.baseModel = msg.params.modelId.replace(/-(low|medium|high|xhigh)$/, "");
				savePersistedSessions(sessions);
			}
			send({
				jsonrpc: "2.0",
				id: msg.id,
				result: { configOptions: session ? buildConfigOptions(session) : [] },
			});
		} else if (msg.method === "session/set_config_option") {
			const sid = msg.params?.sessionId;
			const session = sessions.get(sid);
			if (session) {
				if (msg.params.configId === "model") {
					session.baseModel = msg.params.value;
					session.model = `${msg.params.value}-${session.thoughtLevel}`;
				} else if (msg.params.configId === "thought_level") {
					session.thoughtLevel = msg.params.value;
				}
				savePersistedSessions(sessions);
			}
			send({
				jsonrpc: "2.0",
				id: msg.id,
				result: { configOptions: session ? buildConfigOptions(session) : [] },
			});
		} else if (msg.method === "session/prompt") {
			void handlePrompt(msg);
		} else if (msg.method === "session/cancel") {
			const active = activePrompts.get(msg.params?.sessionId);
			active?.cancelCtrl?.abort();
		} else if (msg.method === "session/close") {
			sessions.delete(msg.params?.sessionId);
			savePersistedSessions(sessions);
			send({ jsonrpc: "2.0", id: msg.id, result: {} });
		}
	}
});
