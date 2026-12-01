import z from "@deepseek-ai/schemastery";
import { LlmAdapter, LlmError, createAssistantMessage, createUserMessage } from "@deepseek-ai/dsh-llm";
import * as ToolSubagentPlugin from "@deepseek-ai/dsh-tool-subagent";
import { createAgyLlmAdapterClass, syncRecoveredRunToChildSession } from "./agy-llm-adapter.js";
import { BrokerClient } from "./broker-client.js";
import { resolveAgyBinary } from "./paths.js";
import { AGY_DELEGATION_POLICY } from "./policy-prompt.js";

const name = "dsh-agy-acp";
const inject = ["subagents", "llm", "commands"];

/**
 * 插件配置 Schema（必须使用 `@deepseek-ai/schemastery` 的 `z`，否则 `.volatile()` 写回会失效）。
 */
const Config = z.object({
	/** 默认模型 ID（空字符串表示跟随 agy CLI 自身默认模型） */
	model: z.string().default("").volatile(),
	/** 可选有序回退模型链（首模型卡死或报错时自动切换） */
	fallbackModels: z.array(z.string()).default([]).volatile(),
	/** 思考强度：auto | low | medium | high | xhigh */
	reasoningEffort: z.string().default("auto").volatile(),
	/** 权限模式：bypass_permissions | accept_edits | plan | read_only（父会话为只读或 Plan 时会自动收紧） */
	permissionMode: z.string().default("bypass_permissions").volatile(),
	/** 全局并发上限（由 Broker 统一管控） */
	maxConcurrency: z.number().min(1).max(8).default(2).volatile(),
	/** 单模型首实质输出等待超时（秒），0 关闭 */
	stallTimeoutSeconds: z.number().min(0).default(90).volatile(),
	/** 单轮总超时（秒），0 表示不限 */
	turnTimeoutSeconds: z.number().min(0).default(0).volatile(),
	/** Broker 无活跃任务后空闲自动退出时间（分钟） */
	idleShutdownMinutes: z.number().min(1).max(240).default(15).volatile(),
	/** 自定义 agy 可执行路径（留空自动探测，优先代理包装器） */
	binary: z.string().default("").volatile(),
	/** 透传给 agy acp 的额外参数 */
	extraArgs: z.array(z.string()).default([]).volatile(),
});

/**
 * 读取可能是 volatile 引用的配置字段。
 * @param {any} value
 * @param {any} fallback
 */
function readScalar(value, fallback) {
	const raw = typeof value?.get === "function" ? value.get() : value;
	return raw ?? fallback;
}

/**
 * 读取实时插件配置快照。
 * @param {any} config
 */
function snapshotConfig(config) {
	const rawFallback = readScalar(config?.fallbackModels, []);
	const rawExtraArgs = readScalar(config?.extraArgs, []);
	return {
		model: String(readScalar(config?.model, "")),
		fallbackModels: Array.isArray(rawFallback) ? [...rawFallback] : [],
		reasoningEffort: String(readScalar(config?.reasoningEffort, "auto")),
		permissionMode: String(readScalar(config?.permissionMode, "bypass_permissions")),
		maxConcurrency: Number(readScalar(config?.maxConcurrency, 2)) || 2,
		stallTimeoutSeconds: Number(readScalar(config?.stallTimeoutSeconds, 90)),
		turnTimeoutSeconds: Number(readScalar(config?.turnTimeoutSeconds, 0)),
		idleShutdownMinutes: Number(readScalar(config?.idleShutdownMinutes, 15)) || 15,
		binary: String(readScalar(config?.binary, "")),
		extraArgs: Array.isArray(rawExtraArgs) ? [...rawExtraArgs] : [],
	};
}

/**
 * 读取父会话当前的 `sandboxPolicy` 与 `planMode` 状态，用于约束子代理权限不高于父会话。
 * @param {any} ctx
 * @param {any} parentAgent
 * @returns {{ parentSandboxMode: string | null, parentPlanMode: boolean }}
 */
function readParentSessionPolicy(ctx, parentAgent) {
	const session = parentAgent?.session;
	if (!session) return { parentSandboxMode: null, parentPlanMode: false };
	let parentSandboxMode = null;
	let parentPlanMode = false;
	try {
		const sandboxSvc = ctx.get("sandboxPolicy") ?? parentAgent?.ctx?.get?.("sandboxPolicy");
		if (sandboxSvc && typeof sandboxSvc.resolve === "function") {
			parentSandboxMode = sandboxSvc.resolve({ session })?.mode ?? null;
		} else if (sandboxSvc && typeof sandboxSvc.overrideOf === "function") {
			parentSandboxMode = sandboxSvc.overrideOf(session) ?? null;
		}
	} catch {}
	try {
		const planSvc = ctx.get("planMode") ?? parentAgent?.ctx?.get?.("planMode");
		if (planSvc && typeof planSvc.selectedActive === "function") {
			parentPlanMode = Boolean(planSvc.selectedActive(session));
		}
	} catch {}
	return { parentSandboxMode, parentPlanMode };
}

/**
 * 原生可续话子代理 Provider：通过 DSH `startLocal` 创建真实子 Session，
 * 复用 DSH 原生顶部血缘栏、对话流、JSONL 持久化、`send_message` 与停止按钮。
 */
class AgyContinuableProvider {
	name = "agy";
	capabilities = {
		agentOptions: true,
		agentPreset: false,
		outputSchema: false,
		depthLimit: true,
	};
	inheritsParentContext = false;
	#ctx;
	#onRegisterSession;

	constructor(ctx, onRegisterSession) {
		this.#ctx = ctx;
		this.#onRegisterSession = onRegisterSession;
	}

	prepareContinuable(request) {
		const policy = readParentSessionPolicy(this.#ctx, request.parent);
		this.#onRegisterSession(request.sessionId, {
			cwd: request.cwd,
			parentId: request.parent?.id ?? null,
			...policy,
		});
		return Promise.resolve({});
	}
}

/**
 * 判断某个 DSH Session 是否为本插件创建的历史 `agy` 子代理会话（用于进程重启后恢复白名单放行）。
 * @param {any} ctx
 * @param {string} sessionId
 */
function resolvePersistedAgySession(ctx, sessionId) {
	try {
		const agent = ctx.get("agents")?.get?.(sessionId);
		const session = agent?.session;
		if (!session) return null;
		if (session.header?.origin !== "subagent") return null;
		const events = Array.isArray(session.events) ? session.events : [];
		const desc = events.find((ev) => ev?.type === "subagent/descriptor");
		const provider = desc?.data?.provider ?? desc?.provider;
		if (provider !== "agy") return null;
		return {
			cwd: session.header?.cwd || process.cwd(),
			parentId: session.header?.parentSession ?? null,
		};
	} catch {
		return null;
	}
}

/**
 * 注册设置页与诊断用的 HTTP RPC 路由（沿用 `/api/agy-acp/*` 与 `{ type, rpcId, result }` 信封）。
 */
function registerAgyRpcRoutes(connection, brokerClient, getConfig) {
	const route = (endpoint, handle) =>
		connection.fetch.register({
			path: `/api/agy-acp/${endpoint}`,
			methods: ["POST"],
			requestBody: "buffered",
			async fetch(request) {
				const method = `agy-acp/${endpoint}`;
				let envelope;
				try {
					envelope = await request.json();
				} catch {
					return Response.json({
						type: "server-response",
						rpcId: null,
						result: {
							ok: false,
							error: { code: "invalid", message: "invalid JSON", details: { issues: [] } },
						},
					});
				}
				let result;
				try {
					if (envelope?.method !== method) throw new Error("method mismatch");
					result = { ok: true, value: await handle(envelope.payload ?? {}, request.signal) };
				} catch (error) {
					result = {
						ok: false,
						error: {
							code: "internal",
							message: String(error?.message ?? error).slice(0, 256),
							details: { issues: [] },
						},
					};
				}
				return Response.json({ type: "server-response", rpcId: envelope?.rpcId ?? null, result });
			},
		});

	return [
		route("probe", async () => {
			const cfg = getConfig();
			return brokerClient.probe({
				binary: cfg.binary,
				extraArgs: cfg.extraArgs,
				forceRefresh: false,
			});
		}),
		route("refresh", async () => {
			const cfg = getConfig();
			return brokerClient.probe({
				binary: cfg.binary,
				extraArgs: cfg.extraArgs,
				forceRefresh: true,
			});
		}),
		route("broker-status", async () => {
			const cfg = getConfig();
			const ping = await brokerClient.pingIfRunning();
			return {
				running: Boolean(ping),
				resolvedBinary: resolveAgyBinary(cfg.binary) ?? null,
				...(ping ?? {}),
			};
		}),
		route("broker-restart", async (payload) => {
			const force = Boolean(payload?.force);
			return brokerClient.restartBroker({ force });
		}),
	];
}

/**
 * 尝试将后台已完成的结果补齐写回子代理自身的 DSH Session（含思考/工具折叠块与正文），
 * 避免父会话收到结果但子代理会话历史停留在中断态。
 */
async function backfillChildSession(ctx, run, settled, events) {
	if (!run?.dshSessionId) return;
	let session = ctx.get("sessions")?.get?.(run.dshSessionId) ?? ctx.get("agents")?.get?.(run.dshSessionId)?.session;
	let resumedHandle = null;
	try {
		if (!session) {
			const agents = ctx.get("agents");
			if (agents && typeof agents.resume === "function") {
				resumedHandle = await agents.resume({
					resumeSessionId: run.dshSessionId,
					agentOptions: { provider: "agy-acp", model: "configured" },
				});
				session = resumedHandle?.agent?.session ?? null;
			}
		}
		if (!session) return;
		syncRecoveredRunToChildSession({
			session,
			run: {
				status: settled.status,
				finalText: settled.finalText,
				usage: settled.usage ?? run.usage ?? null,
				error: settled.error ?? null,
			},
			events,
			createAssistantMessageFn: createAssistantMessage,
		});
	} catch (error) {
		ctx.logger?.warn?.(`dsh-agy-acp: 补齐子会话 ${run.dshSessionId} 历史失败: ${error?.message ?? error}`);
	} finally {
		if (resumedHandle && typeof resumedHandle.dispose === "function") {
			try {
				await resumedHandle.dispose();
			} catch {}
		}
	}
}

/**
 * DSH 重启恢复：仅当已有活跃 Broker 运行时连接检查（平时启动绝不主动拉起空 Broker），
 * 检查未确认完成的运行，同步补齐子代理 DSH Session 记录、向父 Agent 补发结果并标记 `run/ack`。
 */
async function recoverBrokerRuns(ctx, brokerClient, disposedRef) {
	const ping = await brokerClient.pingIfRunning(800);
	if (!ping) return;
	let listRes;
	try {
		listRes = await brokerClient.listRuns();
	} catch {
		return;
	}
	const runs = Array.isArray(listRes?.runs) ? listRes.runs : [];
	for (const run of runs) {
		if (disposedRef.current) return;
		if (!run || run.delivered || !run.parentId) continue;

		const deliverToParent = async (settled, events = []) => {
			if (disposedRef.current) return;
			await backfillChildSession(ctx, run, settled, events);
			const agents = ctx.get("agents");
			const parent = agents?.get?.(run.parentId);
			if (!parent || typeof parent.followup !== "function") return;

			const summaryText =
				settled.status === "error"
					? `子代理 agy（会话 ${run.dshSessionId}）在宿主重启期间执行失败：${settled.error || "未知错误"}`
					: settled.status === "aborted"
						? `子代理 agy（会话 ${run.dshSessionId}）在宿主重启期间已取消。`
						: `子代理 agy（会话 ${run.dshSessionId}）已在后台完成任务，你可以直接用 send_message("${run.dshSessionId}", ...) 继续多轮对话。\n\n结果：\n${settled.finalText || "（无文本输出）"}`;

			try {
				parent.followup(
					createUserMessage({
						content: [{ type: "text", text: summaryText }],
						source: { kind: "user" },
					}),
				);
				await brokerClient.ackRun(run.runId);
			} catch {}
		};

		if (run.status === "completed" || run.status === "error" || run.status === "aborted") {
			const replayed = [];
			try {
				await brokerClient.subscribeRun(run.runId, {
					afterSeq: 0,
					onEvent: (ev) => replayed.push(ev),
				});
			} catch {}
			await deliverToParent(run, replayed);
		} else if (run.status === "running" || run.status === "queued") {
			const streamed = [];
			void brokerClient
				.subscribeRun(run.runId, {
					afterSeq: 0,
					onEvent: (ev) => streamed.push(ev),
				})
				.then((done) =>
					deliverToParent(
						{
							status: done.status,
							finalText: done.result?.finalText ?? "",
							usage: done.result?.usage ?? null,
							error: done.error ?? null,
						},
						streamed,
					),
				)
				.catch(() => {});
		}
	}
}

function apply(ctx, config) {
	const getConfig = () => snapshotConfig(config);
	const brokerClient = new BrokerClient({
		env: {
			DSH_AGY_BROKER_IDLE_MS: String((getConfig().idleShutdownMinutes || 15) * 60 * 1000),
		},
	});
	const allowedSessions = new Map();

	const AgyAdapterClass = createAgyLlmAdapterClass(LlmAdapter, LlmError);
	const adapter = new AgyAdapterClass({
		brokerClient,
		getConfig,
		allowedSessions,
		getAttachments: () => ctx.get("attachments"),
		resolvePersistedSession: (sessionId) => resolvePersistedAgySession(ctx, sessionId),
		resolveParentPolicy: (parentId) => {
			if (!parentId) return {};
			const parentAgent = ctx.get("agents")?.get?.(parentId);
			return parentAgent ? readParentSessionPolicy(ctx, parentAgent) : {};
		},
	});

	// 1. 注册内部虚拟 LLM Adapter（agy-acp）
	ctx.effect(() => {
		const dispose = ctx.llm.registerAdapter(["agy-acp"], adapter);
		return () => {
			if (typeof dispose === "function") dispose();
			else dispose?.dispose?.();
		};
	}, "dsh-agy-acp: llm adapter");

	// 2. 注册原生可续话 SubagentProvider（agy）
	ctx.effect(() => {
		const dispose = ctx.subagents.registerProvider(
			new AgyContinuableProvider(ctx, (sessionId, meta) => {
				allowedSessions.set(sessionId, meta);
			}),
		);
		return () => {
			if (typeof dispose === "function") dispose();
			else dispose?.dispose?.();
		};
	}, "dsh-agy-acp: subagent provider");

	// 3. 挂载原生 ToolSubagentPlugin（toolName: agy，maxDepth: 1 允许主会话委派一步并禁止递归）
	ctx.plugin(ToolSubagentPlugin, {
		provider: "agy",
		toolName: "agy",
		modelSelection: false,
		agentOptions: {
			provider: "agy-acp",
			model: "configured",
		},
		maxDepth: 1,
	});

	// 4. 注册 /sub_agy 斜杠指令
	ctx.effect(() => {
		const dispose = ctx.commands.register({
			name: "sub_agy",
			description: "将任务委派给 Antigravity (agy) 原生可续话子代理",
			input: { hint: "任务描述" },
			handler(invocation) {
				const task = invocation.rawInput.trim();
				if (!task) return { kind: "error", text: "用法: /sub_agy <任务描述>" };
				try {
					invocation.agent.followup(
						createUserMessage({
							content: [
								{
									type: "text",
									text: `请调用 \`agy\` 工具将该任务委派给 Antigravity 子代理（不要自己执行，也不要改用原生 subagent），完成后把结果转述给我：\n\n${task}`,
								},
							],
							source: { kind: "user" },
						}),
					);
					return {
						kind: "success",
						text: "已交给会话：即将调用 agy 原生子代理执行，可在顶部子代理栏和原生子代理页查看实时输出。",
					};
				} catch (error) {
					return {
						kind: "error",
						text: `/sub_agy 指令失败: ${String(error?.message ?? error).slice(0, 300)}`,
					};
				}
			},
		});
		return () => {
			if (typeof dispose === "function") dispose();
			else dispose?.dispose?.();
		};
	}, "dsh-agy-acp: /sub_agy command");

	// 5. 注入父 Agent 委派路由策略系统提示词（仅对非 agy 子代理作用域生效）
	ctx.inject(["systemPrompt"], (scoped) => {
		scoped.effect(
			() =>
				scoped.systemPrompt.section({
					name: "agy-acp:delegation-policy",
					order: 2810,
					text: (context) => {
						const sid = context?.agent?.id;
						if (sid && allowedSessions.has(sid)) return "";
						return AGY_DELEGATION_POLICY;
					},
				}),
			"dsh-agy-acp: delegation policy",
		);
	});

	// 6. 注册设置页 HTTP RPC 路由
	ctx.inject(["connection"], (scoped) => {
		scoped.effect(() => {
			const disposers = registerAgyRpcRoutes(scoped.connection, brokerClient, getConfig);
			return () => disposers.forEach((dispose) => dispose?.());
		}, "dsh-agy-acp: rpc routes");
	});

	// 7. 启动 2 秒后探测已存在的 Broker 恢复未确认的后台任务（无活跃 Broker 时绝不主动拉起）
	ctx.effect(() => {
		const disposedRef = { current: false };
		const timer = setTimeout(() => {
			if (!disposedRef.current) {
				void recoverBrokerRuns(ctx, brokerClient, disposedRef);
			}
		}, 2000);
		timer.unref?.();
		return () => {
			disposedRef.current = true;
			clearTimeout(timer);
		};
	}, "dsh-agy-acp: broker recovery");
}

export { Config, apply, inject, name };
