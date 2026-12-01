import { randomUUID } from "node:crypto";

/**
 * 离线单测兜底错误类（在 DSH 宿主内会被替换为真实的 `@deepseek-ai/dsh-llm` `LlmError`）。
 */
class FallbackLlmError extends Error {
	/**
	 * @param {string} message
	 * @param {string} [code="UNKNOWN"]
	 */
	constructor(message, code = "UNKNOWN") {
		super(message);
		this.name = "LlmError";
		this.code = code;
	}
}

/**
 * 从 DSH `messages` 数组中仅提取最后一个 `assistant` 之后的 `user` 消息列表，
 * 忽略 `system` 与历史轮次（历史上下文由 `agy acp` 同一 `acpSessionId` 维护）。
 * @param {Array<Record<string, any>>} messages
 */
export function extractLatestUserMessages(messages) {
	if (!Array.isArray(messages) || messages.length === 0) return [];
	let lastAssistantIdx = -1;
	for (let i = messages.length - 1; i >= 0; i--) {
		if (messages[i]?.role === "assistant") {
			lastAssistantIdx = i;
			break;
		}
	}
	const tailUsers = [];
	for (let i = lastAssistantIdx + 1; i < messages.length; i++) {
		if (messages[i]?.role === "user") {
			tailUsers.push(messages[i]);
		}
	}
	if (tailUsers.length > 0) return tailUsers;

	for (let i = messages.length - 1; i >= 0; i--) {
		if (messages[i]?.role === "user") return [messages[i]];
	}
	return [];
}

/**
 * 将提取出的用户消息解码为 ACP `session/prompt` 的 `prompt` 块数组（支持文本与附件图片）。
 * @param {Array<Record<string, any>>} userMessages
 * @param {{ readImageRequest?: Function } | undefined} attachments
 * @param {AbortSignal | undefined} signal
 */
export async function buildAcpPromptBlocks(userMessages, attachments, signal) {
	const promptBlocks = [];
	for (const message of userMessages) {
		const content = message?.content;
		if (typeof content === "string") {
			if (content) promptBlocks.push({ type: "text", text: content });
			continue;
		}
		if (!Array.isArray(content)) continue;
		for (const block of content) {
			if (!block || typeof block !== "object") continue;
			if (block.type === "text" && block.text) {
				promptBlocks.push({ type: "text", text: String(block.text) });
			} else if (block.type === "image" && block.offloaded !== true && block.attachment) {
				if (attachments && typeof attachments.readImageRequest === "function") {
					const ref = block.attachment;
					const version = await attachments.readImageRequest(
						ref,
						{ width: ref.width, height: ref.height, maxBytes: ref.bytes },
						signal,
					);
					if (version?.data) {
						promptBlocks.push({
							type: "image",
							data: Buffer.from(version.data).toString("base64"),
							mimeType: version.mediaType || ref.mediaType || "image/png",
						});
					}
				}
			}
		}
	}
	if (promptBlocks.length === 0) {
		promptBlocks.push({ type: "text", text: "请继续执行任务。" });
	}
	return promptBlocks;
}

/**
 * 将 Broker 标准化事件格式化为写入 DSH `reasoning-delta` 块的文本片段。
 * 严禁发出 `tool-call` / `tool-call-delta` chunk，避免被 DSH 工具执行器重跑。
 * @param {Record<string, any>} ev
 * @returns {string}
 */
export function formatReasoningEvent(ev) {
	if (!ev || typeof ev !== "object") return "";
	if (ev.kind === "thought") {
		return typeof ev.text === "string" ? ev.text : "";
	}
	if (ev.kind === "tool_start") {
		const detail = ev.inputSummary || ev.title || "";
		return `\n⚙ [${ev.name || "tool"}]${detail ? ` ${detail}` : ""}\n`;
	}
	if (ev.kind === "tool_end") {
		const mark = ev.status === "completed" ? "✔" : "✘";
		return `  └ ${mark} ${ev.outputSummary || ev.status || "done"}\n`;
	}
	if (ev.kind === "status") {
		return ev.text ? `\n· ${ev.text}\n` : "";
	}
	return "";
}

/**
 * 生成 `AgyAcpLlmAdapter` 类：在 DSH 内继承 `@deepseek-ai/dsh-llm` 的 `LlmAdapter`，
 * 在离线单元测试中可无依赖直接实例化运行。
 *
 * @param {any} [BaseClass]
 * @param {any} [ErrorClass]
 */
export function createAgyLlmAdapterClass(BaseClass = class {}, ErrorClass = FallbackLlmError) {
	return class AgyAcpLlmAdapter extends BaseClass {
		#brokerClient;
		#getConfig;
		#allowedSessions;
		#getAttachments;
		#resolvePersistedSession;

		/**
		 * @param {{
		 *   brokerClient: import("./broker-client.js").BrokerClient,
		 *   getConfig: () => Record<string, any>,
		 *   allowedSessions: Map<string, { cwd?: string, parentId?: string | null }>,
		 *   getAttachments?: () => any,
		 *   resolvePersistedSession?: (sessionId: string) => { cwd?: string, parentId?: string | null } | null,
		 * }} deps
		 */
		constructor(deps) {
			super();
			this.#brokerClient = deps.brokerClient;
			this.#getConfig = deps.getConfig;
			this.#allowedSessions = deps.allowedSessions;
			this.#getAttachments = deps.getAttachments ?? (() => undefined);
			this.#resolvePersistedSession = deps.resolvePersistedSession ?? (() => null);
		}

		/**
		 * 描述虚拟 Provider 元数据。
		 * @param {string} provider
		 */
		providerInfo(provider) {
			return {
				id: provider,
				name: "Antigravity ACP (Subagent Only)",
			};
		}

		/**
		 * 物理防误用锁 1（GUI 隐身）：恒返回空数组，主会话模型选择器不可见 `agy-acp`。
		 * @param {string} _provider
		 */
		listModels(_provider) {
			return Promise.resolve([]);
		}

		/**
		 * 返回精确模型能力描述，`inputModalities: ["text", "image"]` 用于放行多模态图片委派。
		 * @param {string} provider
		 * @param {string} model
		 */
		resolveModel(provider, model, _signal) {
			const cfg = this.#getConfig() ?? {};
			const displayModel = cfg.model || "CLI 默认模型";
			return Promise.resolve({
				provider,
				id: model,
				name: `Antigravity (${displayModel})`,
				inputModalities: ["text", "image"],
				context: { contextWindow: 1048576 },
			});
		}

		/**
		 * 绑定单次调用的模型元数据与流式入口。
		 * @param {string} provider
		 * @param {string} model
		 * @param {AbortSignal} [signal]
		 */
		async prepareCall(provider, model, signal) {
			return {
				model: await this.resolveModel(provider, model, signal),
				stream: (options) => this.stream(options),
			};
		}

		/**
		 * 核心流式执行：执行防误用锁 2 校验、解码用户输入、向 Broker 发起并实时转发流式 Chunk。
		 * @param {Record<string, any>} options
		 */
		async *stream(options) {
			const sessionId = options?.sessionId;
			const sessionMeta = this.#authorizeSession(sessionId);
			if (!sessionMeta) {
				throw new ErrorClass(
					"agy-acp 仅允许由 agy 子代理工具调用，禁止在主会话中直接使用。",
					"INVALID_REQUEST",
				);
			}

			const userMessages = extractLatestUserMessages(options?.messages);
			const promptBlocks = await buildAcpPromptBlocks(
				userMessages,
				this.#getAttachments(),
				options?.signal,
			);

			const cfg = this.#getConfig() ?? {};
			const startParams = {
				runId: randomUUID(),
				dshSessionId: sessionId,
				parentId: sessionMeta.parentId ?? null,
				cwd: sessionMeta.cwd || process.cwd(),
				promptBlocks,
				model: typeof cfg.model === "string" ? cfg.model : "",
				fallbackModels: Array.isArray(cfg.fallbackModels) ? cfg.fallbackModels : [],
				reasoningEffort: typeof cfg.reasoningEffort === "string" ? cfg.reasoningEffort : "auto",
				maxConcurrency: Number(cfg.maxConcurrency) || 2,
				stallTimeoutSeconds: Number(cfg.stallTimeoutSeconds ?? 90),
				turnTimeoutSeconds: Number(cfg.turnTimeoutSeconds ?? 0),
				binary: typeof cfg.binary === "string" ? cfg.binary : "",
				extraArgs: Array.isArray(cfg.extraArgs) ? cfg.extraArgs : [],
			};

			// 实时异步队列：将 Broker 推送回调转为无缓冲延迟的 async generator yield
			const eventQueue = [];
			let notify = null;
			let settled = false;
			let donePayload = null;
			let streamErr = null;

			const wake = () => {
				if (notify) {
					const fn = notify;
					notify = null;
					fn();
				}
			};

			const runPromise = this.#brokerClient
				.streamRun(startParams, {
					signal: options?.signal,
					onEvent: (ev) => {
						eventQueue.push(ev);
						wake();
					},
				})
				.then((done) => {
					donePayload = done;
				})
				.catch((err) => {
					streamErr = err;
				})
				.finally(() => {
					settled = true;
					wake();
				});

			let nextBlockIndex = 0;
			let currentBlock = null;
			let hasTextOutput = false;

			const closeCurrentBlock = function* () {
				if (!currentBlock) return;
				yield {
					type: "block-end",
					index: currentBlock.index,
					block: {
						type: currentBlock.type,
						text: currentBlock.text,
					},
				};
				currentBlock = null;
			};

			const emitReasoning = function* (delta) {
				if (!delta) return;
				if (currentBlock && currentBlock.type !== "reasoning") {
					yield* closeCurrentBlock();
				}
				if (!currentBlock) {
					currentBlock = { type: "reasoning", index: nextBlockIndex++, text: "" };
					yield { type: "block-start", index: currentBlock.index, blockType: "reasoning" };
				}
				currentBlock.text += delta;
				yield { type: "reasoning-delta", index: currentBlock.index, text: delta };
			};

			const emitText = function* (delta) {
				if (!delta) return;
				if (currentBlock && currentBlock.type !== "text") {
					yield* closeCurrentBlock();
				}
				if (!currentBlock) {
					currentBlock = { type: "text", index: nextBlockIndex++, text: "" };
					yield { type: "block-start", index: currentBlock.index, blockType: "text" };
				}
				currentBlock.text += delta;
				hasTextOutput = true;
				yield { type: "text-delta", index: currentBlock.index, text: delta };
			};

			while (!settled || eventQueue.length > 0) {
				while (eventQueue.length > 0) {
					const ev = eventQueue.shift();
					if (!ev || typeof ev !== "object") continue;
					if (ev.kind === "text") {
						yield* emitText(ev.text);
					} else if (
						ev.kind === "thought" ||
						ev.kind === "tool_start" ||
						ev.kind === "tool_end" ||
						ev.kind === "status"
					) {
						yield* emitReasoning(formatReasoningEvent(ev));
					}
				}
				if (!settled) {
					await new Promise((resolve) => {
						notify = resolve;
					});
				}
			}

			await runPromise;

			if (streamErr) {
				yield* closeCurrentBlock();
				if (options?.signal?.aborted || streamErr?.name === "AbortError") {
					yield { type: "finish", reason: { kind: "aborted" } };
					return;
				}
				yield {
					type: "finish",
					reason: {
						kind: "error",
						failure: {
							message: String(streamErr?.message ?? streamErr ?? "agy acp 执行失败"),
							code: "SERVER",
						},
					},
				};
				return;
			}

			const done = donePayload ?? { status: "completed", result: {} };
			const usage = done.result?.usage ?? done.usage;

			if (
				!hasTextOutput &&
				done.status === "completed" &&
				!options?.signal?.aborted
			) {
				yield* emitText("（agy 已完成操作）");
			}
			yield* closeCurrentBlock();

			if (usage) {
				yield {
					type: "usage",
					usage: {
						inputTokens: usage.inputTokens ?? 0,
						outputTokens: usage.outputTokens ?? 0,
						totalTokens: usage.totalTokens ?? 0,
						...(usage.cachedReadTokens > 0 ? { cacheReadTokens: usage.cachedReadTokens } : {}),
						...(usage.cachedWriteTokens > 0 ? { cacheWriteTokens: usage.cachedWriteTokens } : {}),
					},
				};
			}

			if (done.status === "aborted" || options?.signal?.aborted) {
				yield { type: "finish", reason: { kind: "aborted" } };
			} else if (done.status === "error") {
				yield {
					type: "finish",
					reason: {
						kind: "error",
						failure: {
							message: done.error || "agy acp 执行失败",
							code: "SERVER",
						},
					},
				};
			} else {
				yield { type: "finish", reason: { kind: "stop" } };
			}
		}

		/**
		 * 运行时白名单校验（锁 2）：先查内存登记表，若为重启恢复的历史子代理则回查 Session 描述符。
		 * @param {string} sessionId
		 */
		#authorizeSession(sessionId) {
			if (typeof sessionId !== "string" || !sessionId) return null;
			const direct = this.#allowedSessions.get(sessionId);
			if (direct) return direct;
			const persisted = this.#resolvePersistedSession(sessionId);
			if (persisted) {
				this.#allowedSessions.set(sessionId, persisted);
				return persisted;
			}
			return null;
		}
	};
}

export const AgyAcpLlmAdapter = createAgyLlmAdapterClass();
