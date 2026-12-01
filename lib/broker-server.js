import {
	appendFileSync,
	chmodSync,
	existsSync,
	mkdirSync,
	readFileSync,
	renameSync,
	rmSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import net from "node:net";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { DEFAULT_MAX_LINE_BYTES } from "./acp-client.js";
import { AcpConnectionPool, applyModelAndEffort, applyPermissionMode } from "./acp-pool.js";
import { eventsDir, isNamedPipePath, pidPath, runEventsPath, socketPath, statePath, storageDir } from "./paths.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const PKG_VERSION = (() => {
	try {
		return JSON.parse(readFileSync(join(__dirname, "..", "package.json"), "utf8")).version ?? "0.1.0";
	} catch {
		return "0.1.0";
	}
})();

const MAX_SESSION_MAP = 100;
const MAX_RUN_RECORDS = 40;
const MAX_EVENTS_PER_RUN = 2000;
const MAX_EVENT_TEXT_CHARS = 256 * 1024;

/**
 * 裁剪超长单条文本字段，防止单个超大工具输出撑爆事件缓冲与 IPC。
 * @param {string} text
 * @returns {string}
 */
function clampEventText(text) {
	if (typeof text !== "string" || text.length <= MAX_EVENT_TEXT_CHARS) return text;
	return `${text.slice(0, MAX_EVENT_TEXT_CHARS)}\n…（内容过长，已截断 ${text.length - MAX_EVENT_TEXT_CHARS} 字符）`;
}

/**
 * 从磁盘加载指定运行的逐条事件日志（`events/<runId>.jsonl`）。
 * @param {string} runId
 * @returns {Array<{ seq: number, data: Record<string, any> }>}
 */
function loadPersistedRunEvents(runId) {
	const file = runEventsPath(runId);
	if (!existsSync(file)) return [];
	try {
		const raw = readFileSync(file, "utf8");
		const list = [];
		for (const line of raw.split("\n")) {
			const trimmed = line.trim();
			if (!trimmed) continue;
			try {
				const parsed = JSON.parse(trimmed);
				if (typeof parsed?.seq === "number" && parsed?.data) {
					list.push({ seq: parsed.seq, data: parsed.data });
				}
			} catch {}
		}
		return list.slice(-MAX_EVENTS_PER_RUN);
	} catch {
		return [];
	}
}

/**
 * 将对象原子写入磁盘（tmp + rename），避免意外中断导致 JSON 损坏。
 * @param {string} filePath
 * @param {unknown} data
 */
function writeJsonAtomic(filePath, data) {
	const dir = dirname(filePath);
	mkdirSync(dir, { recursive: true });
	const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
	writeFileSync(tmp, JSON.stringify(data, null, 2), "utf8");
	renameSync(tmp, filePath);
}

/**
 * 尝试向既有 Unix Socket 发送一次 `ping`，判断已有 Broker 是否存活。
 * @param {string} sock
 * @param {number} [timeoutMs=1000]
 */
function probeExistingSocket(sock, timeoutMs = 1000) {
	return new Promise((resolve) => {
		const client = net.createConnection(sock);
		let buf = "";
		let settled = false;
		const finish = (alive) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			client.destroy();
			resolve(alive);
		};
		const timer = setTimeout(() => finish(false), timeoutMs);
		timer.unref?.();
		client.on("error", () => finish(false));
		client.on("connect", () => {
			client.write(`${JSON.stringify({ id: 1, method: "ping", params: {} })}\n`);
		});
		client.on("data", (chunk) => {
			buf += chunk.toString("utf8");
			const idx = buf.indexOf("\n");
			if (idx === -1) return;
			try {
				const msg = JSON.parse(buf.slice(0, idx));
				finish(Boolean(msg?.ok));
			} catch {
				finish(false);
			}
		});
	});
}

/**
 * 格式化工具输入摘要，便于在 DSH 思考区折叠展示。
 * @param {Record<string, any>} update
 */
function summarizeToolInput(update) {
	const raw = update?.rawInput ?? update?.args;
	if (raw && typeof raw === "object") {
		if (typeof raw.CommandLine === "string") return raw.CommandLine.slice(0, 160);
		if (typeof raw.command === "string") return raw.command.slice(0, 160);
		if (typeof raw.AbsolutePath === "string") return raw.AbsolutePath.slice(0, 160);
		if (typeof raw.TargetFile === "string") return raw.TargetFile.slice(0, 160);
		if (typeof raw.path === "string") return raw.path.slice(0, 160);
		if (typeof raw.Query === "string") return raw.Query.slice(0, 160);
		try {
			return JSON.stringify(raw).slice(0, 160);
		} catch {}
	}
	return typeof update?.title === "string" ? update.title.slice(0, 160) : "";
}

/**
 * 格式化工具输出摘要。
 * @param {Record<string, any>} update
 */
function summarizeToolOutput(update) {
	const raw = update?.rawOutput;
	if (raw && typeof raw === "object") {
		if (typeof raw.exit_code === "number") {
			const out = typeof raw.output === "string" ? raw.output.trim().replace(/\s+/g, " ").slice(0, 120) : "";
			return out ? `exit=${raw.exit_code} · ${out}` : `exit=${raw.exit_code}`;
		}
		if (typeof raw.output === "string") {
			return raw.output.trim().replace(/\s+/g, " ").slice(0, 120);
		}
	}
	const contentText = Array.isArray(update?.content)
		? update.content
				.map((item) => item?.content?.text ?? item?.text ?? "")
				.filter(Boolean)
				.join(" ")
				.trim()
				.replace(/\s+/g, " ")
		: "";
	if (contentText) return contentText.slice(0, 120);
	return String(update?.status ?? "completed");
}

/**
 * 构造向客户端写入 NDJSON 行数据的安全发送器。
 * @param {net.Socket} socket
 */
function sendLine(socket, payload) {
	if (socket.destroyed || !socket.writable) return false;
	try {
		socket.write(`${JSON.stringify(payload)}\n`);
		return true;
	} catch {
		return false;
	}
}

/**
 * 运行管理器：负责会话映射、全局并发排队、同会话串行锁、模型回退链与事件落盘。
 */
export class BrokerRunManager {
	#pool;
	#stateFile;
	#onActivity;
	/** @type {Map<string, any>} */
	#sessionMap = new Map();
	/** @type {Map<string, any>} */
	#runs = new Map();
	/** @type {Array<{ run: any, params: any }>} */
	#queue = [];
	/** @type {Set<string>} */
	#activeRunIds = new Set();
	/** @type {Map<string, Promise<void>>} */
	#sessionLocks = new Map();
	#maxConcurrency = 2;

	/**
	 * @param {{ pool: AcpConnectionPool, stateFile?: string, onActivity?: () => void }} options
	 */
	constructor(options) {
		this.#pool = options.pool;
		this.#stateFile = options.stateFile ?? statePath();
		this.#onActivity = options.onActivity;
		this.#loadState();
	}

	get activeCount() {
		return this.#activeRunIds.size;
	}

	get queuedCount() {
		return this.#queue.length;
	}

	/**
	 * 提交并排队执行一次子代理轮次。
	 * @param {Record<string, any>} params
	 */
	startRun(params) {
		const runId = String(params?.runId || "");
		if (!runId) throw new Error("run/start 缺少 runId");
		this.#onActivity?.();

		const existing = this.#runs.get(runId);
		if (existing) {
			return { runId: existing.runId, status: existing.status };
		}

		const maxConcurrency = Math.max(1, Math.min(16, Number(params.maxConcurrency) || 2));
		this.#maxConcurrency = maxConcurrency;

		const run = {
			runId,
			dshSessionId: String(params.dshSessionId || runId),
			parentId: params.parentId ?? null,
			cwd: String(params.cwd || process.cwd()),
			acpSessionId: null,
			status: "queued",
			delivered: false,
			startedAt: Date.now(),
			endedAt: null,
			finalText: "",
			usage: null,
			error: null,
			events: [],
			nextSeq: 1,
			subscribers: new Set(),
			cancelRequested: false,
			abortController: null,
			activeClient: null,
			activeAcpSessionId: null,
		};

		this.#runs.set(runId, run);
		this.#pruneRuns();
		this.#queue.push({ run, params });
		this.#saveState();
		this.#drainQueue();

		return { runId: run.runId, status: run.status };
	}

	/**
	 * 订阅某次运行的事件流（重放 `seq > afterSeq` 历史事件，随后实时推送）。
	 * @param {string} runId
	 * @param {number} afterSeq
	 * @param {net.Socket} socket
	 */
	subscribeRun(runId, afterSeq, socket) {
		const run = this.#runs.get(runId);
		if (!run) {
			throw new Error(`未找到 runId: ${runId}`);
		}
		const cursor = Number(afterSeq) || 0;
		for (const ev of run.events) {
			if (ev.seq > cursor) {
				sendLine(socket, { event: "run/event", runId, seq: ev.seq, data: ev.data });
			}
		}
		if (run.status === "completed" || run.status === "error" || run.status === "aborted") {
			sendLine(socket, {
				event: "run/done",
				runId,
				status: run.status,
				result: {
					acpSessionId: run.acpSessionId,
					finalText: run.finalText,
					usage: run.usage,
					stopReason: run.stopReason ?? (run.status === "aborted" ? "cancelled" : "end_turn"),
				},
				error: run.error,
			});
			return;
		}
		run.subscribers.add(socket);
		socket.once("close", () => {
			run.subscribers.delete(socket);
		});
	}

	/**
	 * 取消排队中或运行中的任务。
	 * @param {string} runId
	 */
	async cancelRun(runId) {
		this.#onActivity?.();
		const run = this.#runs.get(runId);
		if (!run) return { ok: false, reason: "not_found" };

		if (run.status === "completed" || run.status === "error" || run.status === "aborted") {
			return { ok: true, status: run.status };
		}

		run.cancelRequested = true;

		// 1. 仍在排队中则直接移出队列并完结
		const qIdx = this.#queue.findIndex((item) => item.run.runId === runId);
		if (qIdx !== -1) {
			this.#queue.splice(qIdx, 1);
			this.#finishRun(run, "aborted", { stopReason: "cancelled" });
			return { ok: true, status: "aborted" };
		}

		// 2. 正在运行中：触发 AbortController（AcpClient 会发 session/cancel 并等待 3s 宽限期）
		run.abortController?.abort();
		if (run.activeClient && run.activeAcpSessionId) {
			run.activeClient.cancel(run.activeAcpSessionId);
		}
		return { ok: true, status: "cancelling" };
	}

	/**
	 * 列出最近运行摘要，供 DSH 重启恢复检查未确认完成的结果。
	 */
	listRuns() {
		return [...this.#runs.values()]
			.sort((a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0))
			.map((run) => ({
				runId: run.runId,
				dshSessionId: run.dshSessionId,
				parentId: run.parentId,
				acpSessionId: run.acpSessionId,
				status: run.status,
				delivered: Boolean(run.delivered),
				startedAt: run.startedAt,
				endedAt: run.endedAt,
				finalText: run.finalText,
				usage: run.usage,
				error: run.error,
			}));
	}

	/**
	 * 确认宿主已完成消费/补发结果。
	 * @param {string} runId
	 */
	ackRun(runId) {
		const run = this.#runs.get(runId);
		if (!run) return { ok: false };
		run.delivered = true;
		this.#saveState();
		return { ok: true };
	}

	#drainQueue() {
		while (this.#activeRunIds.size < this.#maxConcurrency && this.#queue.length > 0) {
			const next = this.#queue.shift();
			if (!next) break;
			const { run, params } = next;
			if (run.cancelRequested) {
				this.#finishRun(run, "aborted", { stopReason: "cancelled" });
				continue;
			}
			run.status = "running";
			this.#activeRunIds.add(run.runId);
			this.#saveState();

			// 同一个 dshSessionId 串行执行，避免并发写乱同一个 ACP 会话
			const prevLock = this.#sessionLocks.get(run.dshSessionId) ?? Promise.resolve();
			const execPromise = prevLock
				.catch(() => {})
				.then(() => this.#executeRun(run, params))
				.finally(() => {
					this.#activeRunIds.delete(run.runId);
					if (this.#sessionLocks.get(run.dshSessionId) === execPromise) {
						this.#sessionLocks.delete(run.dshSessionId);
					}
					this.#onActivity?.();
					this.#drainQueue();
				});
			this.#sessionLocks.set(run.dshSessionId, execPromise);
		}
	}

	async #executeRun(run, params) {
		const promptBlocks = Array.isArray(params.promptBlocks) ? params.promptBlocks : [];
		const model = typeof params.model === "string" ? params.model.trim() : "";
		const fallbackModels = Array.isArray(params.fallbackModels)
			? params.fallbackModels.map((m) => String(m ?? "").trim()).filter(Boolean)
			: [];
		const reasoningEffort = typeof params.reasoningEffort === "string" ? params.reasoningEffort.trim() : "auto";
		const stallTimeoutSeconds = Math.max(0, Number(params.stallTimeoutSeconds ?? 90));
		const turnTimeoutSeconds = Math.max(0, Number(params.turnTimeoutSeconds ?? 0));
		const permissionMode = typeof params.permissionMode === "string" && params.permissionMode.trim()
			? params.permissionMode.trim()
			: "bypass_permissions";
		const poolConfig = {
			binary: params.binary,
			extraArgs: Array.isArray(params.extraArgs) ? params.extraArgs : [],
			skipPermissions: permissionMode === "bypass_permissions",
		};

		const runAbort = new AbortController();
		run.abortController = runAbort;
		if (run.cancelRequested) {
			this.#finishRun(run, "aborted", { stopReason: "cancelled" });
			return;
		}

		try {
			const existingBinding = this.#sessionMap.get(run.dshSessionId);
			if (existingBinding?.acpSessionId) {
				await this.#executeContinuationTurn(run, existingBinding, {
					poolConfig,
					promptBlocks,
					model,
					reasoningEffort,
					permissionMode,
					turnTimeoutSeconds,
					runAbort,
				});
			} else {
				await this.#executeFirstTurnWithFallback(run, {
					poolConfig,
					promptBlocks,
					model,
					fallbackModels,
					reasoningEffort,
					permissionMode,
					stallTimeoutSeconds,
					turnTimeoutSeconds,
					runAbort,
				});
			}
		} catch (err) {
			if (run.cancelRequested || runAbort.signal.aborted || err?.name === "AbortError") {
				this.#finishRun(run, "aborted", { stopReason: "cancelled" });
			} else {
				this.#finishRun(run, "error", { error: String(err?.message ?? err) });
			}
		}
	}

	/**
	 * 第 1 轮执行：支持有序模型回退链与首实质事件超时切换（在同一个热态 AcpClient 上切换）。
	 */
	async #executeFirstTurnWithFallback(run, opts) {
		const {
			poolConfig,
			promptBlocks,
			model,
			fallbackModels,
			reasoningEffort,
			permissionMode,
			stallTimeoutSeconds,
			turnTimeoutSeconds,
			runAbort,
		} = opts;

		const rawCandidates = [model, ...fallbackModels].filter(Boolean);
		const candidates = rawCandidates.length > 0 ? [...new Set(rawCandidates)] : [""];
		let lastError = null;

		for (let i = 0; i < candidates.length; i++) {
			if (run.cancelRequested || runAbort.signal.aborted) {
				this.#finishRun(run, "aborted", { stopReason: "cancelled" });
				return;
			}
			const candidateModel = candidates[i];
			const hasNext = i + 1 < candidates.length;
			const entry = await this.#pool.acquire(poolConfig);
			this.#pool.retainSession(entry);

			let acpSessionId = null;
			let stallTimer = null;
			let stalled = false;
			const attemptAbort = new AbortController();
			const forwardAbort = () => attemptAbort.abort();
			runAbort.signal.addEventListener("abort", forwardAbort, { once: true });

			try {
				const sessionMeta = await entry.client.newSession(run.cwd);
				acpSessionId = sessionMeta.sessionId;
				run.acpSessionId = acpSessionId;
				run.activeClient = entry.client;
				run.activeAcpSessionId = acpSessionId;

				const applied = await applyModelAndEffort(entry.client, acpSessionId, sessionMeta, {
					model: candidateModel,
					reasoningEffort,
				});
				const modeApplied = await applyPermissionMode(entry.client, acpSessionId, sessionMeta, permissionMode);
				for (const w of [...applied.warnings, ...modeApplied.warnings]) {
					this.#emitEvent(run, { kind: "status", text: w });
				}

				const resolvedModelName =
					applied.modelApplied || candidateModel || sessionMeta.models?.currentModelId || "";
				this.#emitEvent(run, {
					kind: "meta",
					acpSessionId,
					model: resolvedModelName,
					effort: applied.effortApplied ?? reasoningEffort,
					tier: sessionMeta?._meta?.antigravity?.tier ?? null,
				});

				if (stallTimeoutSeconds > 0) {
					stallTimer = setTimeout(() => {
						stalled = true;
						attemptAbort.abort();
					}, stallTimeoutSeconds * 1000);
					stallTimer.unref?.();
				}

				const clearStallTimer = () => {
					if (stallTimer) {
						clearTimeout(stallTimer);
						stallTimer = null;
					}
				};

				const promptRes = await entry.client.prompt(
					acpSessionId,
					promptBlocks,
					(update) => {
						if (this.#isSubstantiveUpdate(update)) {
							clearStallTimer();
						}
						this.#handleAcpUpdate(run, update);
					},
					{
						signal: attemptAbort.signal,
						timeoutMs: turnTimeoutSeconds > 0 ? turnTimeoutSeconds * 1000 : 0,
					},
				);
				clearStallTimer();

				if (run.cancelRequested || runAbort.signal.aborted) {
					await entry.client.closeSession(acpSessionId);
					this.#finishRun(run, "aborted", { stopReason: "cancelled" });
					return;
				}
				if (stalled) {
					throw new Error(`模型 ${candidateModel || "默认"} 首实质输出超时（${stallTimeoutSeconds}s）`);
				}
				if (promptRes?.stopReason === "cancelled") {
					await entry.client.closeSession(acpSessionId);
					this.#finishRun(run, "aborted", { stopReason: "cancelled" });
					return;
				}

				// 成功：登记映射并在连接池标记活跃会话
				entry.liveSessions.add(acpSessionId);
				this.#sessionMap.set(run.dshSessionId, {
					acpSessionId,
					cwd: run.cwd,
					model: resolvedModelName,
					reasoningEffort: applied.effortApplied ?? reasoningEffort,
					sessionMeta,
					updatedAt: Date.now(),
				});
				this.#pruneSessionMap();

				if (promptRes?.usage) {
					this.#emitEvent(run, { kind: "usage", ...promptRes.usage });
				}
				this.#finishRun(run, "completed", {
					usage: promptRes?.usage ?? null,
					stopReason: promptRes?.stopReason ?? "end_turn",
				});
				return;
			} catch (err) {
				if (stallTimer) clearTimeout(stallTimer);
				if (run.cancelRequested || runAbort.signal.aborted) {
					if (acpSessionId) await entry.client.closeSession(acpSessionId);
					this.#finishRun(run, "aborted", { stopReason: "cancelled" });
					return;
				}

				lastError = stalled
					? new Error(`模型 ${candidateModel || "默认"} 首实质输出超时（${stallTimeoutSeconds}s）`)
					: err;

				if (acpSessionId) {
					await entry.client.closeSession(acpSessionId);
				}

				if (hasNext) {
					const nextLabel = candidates[i + 1];
					this.#emitEvent(run, {
						kind: "status",
						text: `${lastError.message}，自动切换至备用模型 ${nextLabel}`,
					});
					// 重置当前轮次文本缓冲，避免前一个失败模型的半截残留拼进新模型输出
					run.finalText = "";
					continue;
				}
				throw lastError;
			} finally {
				runAbort.signal.removeEventListener("abort", forwardAbort);
				run.activeClient = null;
				run.activeAcpSessionId = null;
				this.#pool.releaseSession(entry);
			}
		}

		if (lastError) throw lastError;
	}

	/**
	 * 第 2+ 轮续接：优先复用同一 `acpSessionId`（如池内无热会话则先 `session/load` 恢复）。
	 * 注意：续接不启用回退链偷偷新建空白会话，避免丢失前文记忆。
	 */
	async #executeContinuationTurn(run, binding, opts) {
		const { poolConfig, promptBlocks, model, reasoningEffort, permissionMode, turnTimeoutSeconds, runAbort } = opts;

		let acpSessionId = binding.acpSessionId;
		let entry = this.#pool.findEntryBySession(acpSessionId);
		const wantSkip = poolConfig.skipPermissions !== false;
		// 若热连接权限级别与本轮要求不一致，不跨权限复用，改为按本轮权限池 loadSession 续接
		if (entry && entry.key !== AcpConnectionPool.fingerprint(poolConfig).key) {
			entry = undefined;
		}
		let sessionMeta = binding.sessionMeta ?? {};

		if (!entry) {
			entry = await this.#pool.acquire(poolConfig);
			this.#pool.retainSession(entry);
			try {
				const loaded = await entry.client.loadSession(acpSessionId, binding.cwd || run.cwd);
				if (loaded && typeof loaded === "object") {
					sessionMeta = {
						...sessionMeta,
						...(loaded.models ? { models: loaded.models } : {}),
						...(loaded.modes ? { modes: loaded.modes } : {}),
						...(loaded.configOptions ? { configOptions: loaded.configOptions } : {}),
					};
				}
				entry.liveSessions.add(acpSessionId);
				this.#emitEvent(run, { kind: "status", text: "已恢复历史 ACP 会话上下文" });
			} catch (loadErr) {
				// 极端情况（如远端会话过期不可 load）：明确提示并重建新会话
				this.#emitEvent(run, {
					kind: "status",
					text: `历史 ACP 会话恢复失败（${loadErr?.message ?? loadErr}），已新建会话继续`,
				});
				sessionMeta = await entry.client.newSession(run.cwd);
				acpSessionId = sessionMeta.sessionId;
				entry.liveSessions.add(acpSessionId);
			}
		} else {
			this.#pool.retainSession(entry, acpSessionId);
		}

		run.acpSessionId = acpSessionId;
		run.activeClient = entry.client;
		run.activeAcpSessionId = acpSessionId;

		try {
			const modeApplied = await applyPermissionMode(entry.client, acpSessionId, sessionMeta, permissionMode);
			for (const w of modeApplied.warnings) {
				this.#emitEvent(run, { kind: "status", text: w });
			}
			// 若用户在设置页改了模型或思考强度，续接前实时应用到当前会话
			const modelChanged = model && model !== binding.model;
			const effortChanged = reasoningEffort && reasoningEffort !== binding.reasoningEffort;
			if (modelChanged || effortChanged) {
				const applied = await applyModelAndEffort(entry.client, acpSessionId, sessionMeta, {
					model: modelChanged ? model : "",
					reasoningEffort: effortChanged ? reasoningEffort : "auto",
				});
				for (const w of applied.warnings) {
					this.#emitEvent(run, { kind: "status", text: w });
				}
				if (applied.modelApplied) binding.model = applied.modelApplied;
				if (applied.effortApplied) binding.reasoningEffort = applied.effortApplied;
			}
			void wantSkip;

			this.#emitEvent(run, {
				kind: "meta",
				acpSessionId,
				model: binding.model || "",
				effort: binding.reasoningEffort || reasoningEffort,
				tier: sessionMeta?._meta?.antigravity?.tier ?? null,
			});

			const promptRes = await entry.client.prompt(
				acpSessionId,
				promptBlocks,
				(update) => this.#handleAcpUpdate(run, update),
				{
					signal: runAbort.signal,
					timeoutMs: turnTimeoutSeconds > 0 ? turnTimeoutSeconds * 1000 : 0,
				},
			);

			if (run.cancelRequested || runAbort.signal.aborted || promptRes?.stopReason === "cancelled") {
				this.#finishRun(run, "aborted", { stopReason: "cancelled" });
				return;
			}

			binding.acpSessionId = acpSessionId;
			binding.sessionMeta = sessionMeta;
			binding.updatedAt = Date.now();
			this.#sessionMap.set(run.dshSessionId, binding);

			if (promptRes?.usage) {
				this.#emitEvent(run, { kind: "usage", ...promptRes.usage });
			}
			this.#finishRun(run, "completed", {
				usage: promptRes?.usage ?? null,
				stopReason: promptRes?.stopReason ?? "end_turn",
			});
		} finally {
			run.activeClient = null;
			run.activeAcpSessionId = null;
			this.#pool.releaseSession(entry);
		}
	}

	/**
	 * 判断通知是否为实质模型输出（用于解除首事件卡死计时器）。
	 * `available_commands_update` / `config_option_update` / `usage_update(used=0)` 不算实质事件。
	 * @param {Record<string, any>} update
	 */
	#isSubstantiveUpdate(update) {
		const kind = update?.sessionUpdate;
		return kind === "agent_thought_chunk" || kind === "agent_message_chunk" || kind === "tool_call";
	}

	/**
	 * 将 ACP `session/update` 标准化为 Broker 内部事件序列。
	 * @param {any} run
	 * @param {Record<string, any>} update
	 */
	#handleAcpUpdate(run, update) {
		if (!update || typeof update !== "object") return;
		const kind = update.sessionUpdate;
		if (kind === "agent_thought_chunk") {
			const text = clampEventText(update.content?.text ?? "");
			if (text) this.#emitEvent(run, { kind: "thought", text });
		} else if (kind === "tool_call") {
			this.#emitEvent(run, {
				kind: "tool_start",
				toolCallId: update.toolCallId ?? "",
				name: update.name ?? "tool",
				title: update.title ?? "",
				kindType: update.kind ?? "",
				inputSummary: summarizeToolInput(update),
			});
		} else if (kind === "tool_call_update") {
			if (update.status === "completed" || update.status === "failed") {
				this.#emitEvent(run, {
					kind: "tool_end",
					toolCallId: update.toolCallId ?? "",
					name: update.name ?? "tool",
					status: update.status,
					outputSummary: summarizeToolOutput(update),
				});
			}
		} else if (kind === "agent_message_chunk") {
			const text = clampEventText(update.content?.text ?? "");
			if (text) {
				run.finalText += text;
				this.#emitEvent(run, { kind: "text", text });
			}
		}
	}

	#emitEvent(run, data) {
		if (run.events.length >= MAX_EVENTS_PER_RUN) return;
		const seq = run.nextSeq++;
		const record = { seq, data };
		run.events.push(record);
		// 逐条追加落盘到 events/<runId>.jsonl，Broker 重启后仍可按 afterSeq 完整回放
		try {
			mkdirSync(eventsDir(), { recursive: true });
			appendFileSync(runEventsPath(run.runId), `${JSON.stringify(record)}\n`, "utf8");
		} catch {}
		for (const socket of run.subscribers) {
			sendLine(socket, { event: "run/event", runId: run.runId, seq, data });
		}
	}

	#finishRun(run, status, extra = {}) {
		if (run.status === "completed" || run.status === "error" || run.status === "aborted") {
			return;
		}
		run.status = status;
		run.endedAt = Date.now();
		if (extra.usage !== undefined) run.usage = extra.usage;
		if (extra.error !== undefined) run.error = extra.error;
		if (extra.stopReason !== undefined) run.stopReason = extra.stopReason;
		this.#saveState();

		const doneMsg = {
			event: "run/done",
			runId: run.runId,
			status: run.status,
			result: {
				acpSessionId: run.acpSessionId,
				finalText: run.finalText,
				usage: run.usage,
				stopReason: run.stopReason ?? "end_turn",
			},
			error: run.error,
		};
		for (const socket of run.subscribers) {
			sendLine(socket, doneMsg);
		}
		run.subscribers.clear();
	}

	#pruneSessionMap() {
		if (this.#sessionMap.size <= MAX_SESSION_MAP) return;
		const entries = [...this.#sessionMap.entries()].sort(
			(a, b) => (a[1]?.updatedAt ?? 0) - (b[1]?.updatedAt ?? 0),
		);
		while (entries.length > MAX_SESSION_MAP) {
			const [oldestKey] = entries.shift();
			this.#sessionMap.delete(oldestKey);
		}
	}

	#pruneRuns() {
		if (this.#runs.size <= MAX_RUN_RECORDS) return;
		const settled = [...this.#runs.values()]
			.filter((r) => r.status === "completed" || r.status === "error" || r.status === "aborted")
			.sort((a, b) => (a.endedAt ?? a.startedAt) - (b.endedAt ?? b.startedAt));
		while (this.#runs.size > MAX_RUN_RECORDS && settled.length > 0) {
			const victim = settled.shift();
			this.#runs.delete(victim.runId);
			try {
				rmSync(runEventsPath(victim.runId), { force: true });
			} catch {}
		}
	}

	#loadState() {
		if (!existsSync(this.#stateFile)) return;
		try {
			const raw = JSON.parse(readFileSync(this.#stateFile, "utf8"));
			if (raw?.sessionMap && typeof raw.sessionMap === "object") {
				for (const [k, v] of Object.entries(raw.sessionMap)) {
					if (v?.acpSessionId) this.#sessionMap.set(k, v);
				}
			}
			if (Array.isArray(raw?.runs)) {
				for (const item of raw.runs) {
					if (!item?.runId) continue;
					// 之前 Broker 若意外崩溃导致处于 running/queued 的历史记录，恢复为 error 状态
					const stale = item.status === "running" || item.status === "queued";
					const restoredEvents = loadPersistedRunEvents(item.runId);
					const lastSeq = restoredEvents.at(-1)?.seq ?? 0;
					this.#runs.set(item.runId, {
						...item,
						status: stale ? "error" : item.status,
						error: stale ? item.error ?? "Broker 进程重启，前次运行中断" : item.error,
						endedAt: stale ? item.endedAt ?? Date.now() : item.endedAt,
						events: restoredEvents,
						nextSeq: lastSeq + 1,
						subscribers: new Set(),
						cancelRequested: false,
						abortController: null,
						activeClient: null,
						activeAcpSessionId: null,
					});
				}
			}
		} catch {}
	}

	#saveState() {
		try {
			const runsSummary = [...this.#runs.values()]
				.sort((a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0))
				.slice(0, MAX_RUN_RECORDS)
				.map((r) => ({
					runId: r.runId,
					dshSessionId: r.dshSessionId,
					parentId: r.parentId,
					cwd: r.cwd,
					acpSessionId: r.acpSessionId,
					status: r.status,
					delivered: Boolean(r.delivered),
					startedAt: r.startedAt,
					endedAt: r.endedAt,
					finalText: r.finalText,
					usage: r.usage,
					error: r.error,
				}));
			writeJsonAtomic(this.#stateFile, {
				sessionMap: Object.fromEntries(this.#sessionMap),
				runs: runsSummary,
			});
		} catch {}
	}
}

/**
 * 启动 `agy-acp-broker` 后台守护进程（POSIX 使用 Unix Socket，Windows 使用 Named Pipe）。
 * @param {{ idleMs?: number }} [options]
 */
export async function startBrokerServer(options = {}) {
	const dir = storageDir();
	const sock = socketPath();
	const isPipe = isNamedPipePath(sock);
	const pidFile = pidPath();
	mkdirSync(dir, { recursive: true });

	const alreadyAlive = await probeExistingSocket(sock, 1000);
	if (alreadyAlive) {
		process.exit(0);
	}
	if (!isPipe && existsSync(sock)) {
		try {
			unlinkSync(sock);
		} catch {}
	}

	const startedAt = Date.now();
	let lastActivityAt = startedAt;
	const touchActivity = () => {
		lastActivityAt = Date.now();
	};

	const envIdleMs = Number(process.env.DSH_AGY_BROKER_IDLE_MS);
	const idleMs = Number.isFinite(options.idleMs)
		? options.idleMs
		: Number.isFinite(envIdleMs) && envIdleMs > 0
			? envIdleMs
			: 15 * 60 * 1000;

	const pool = new AcpConnectionPool();
	const manager = new BrokerRunManager({ pool, onActivity: touchActivity });
	let shuttingDown = false;

	let server;
	const shutdown = async () => {
		if (shuttingDown) return;
		shuttingDown = true;
		clearInterval(idleTimer);
		try {
			server?.close();
		} catch {}
		await pool.disposeAll();
		if (!isPipe) {
			try {
				if (existsSync(sock)) unlinkSync(sock);
			} catch {}
		}
		try {
			if (existsSync(pidFile)) unlinkSync(pidFile);
		} catch {}
		process.exit(0);
	};

	const handleRpc = async (socket, msg) => {
		const { id, method, params = {} } = msg;
		const replyOk = (result) => sendLine(socket, { id, ok: true, result });
		const replyErr = (err) =>
			sendLine(socket, {
				id,
				ok: false,
				error: { message: String(err?.message ?? err), code: err?.code ?? "INTERNAL" },
			});

		try {
			if (method === "ping") {
				return replyOk({
					pid: process.pid,
					version: PKG_VERSION,
					uptimeMs: Date.now() - startedAt,
					activeRuns: manager.activeCount,
					queuedRuns: manager.queuedCount,
					poolSize: pool.size,
					idleMs: Date.now() - lastActivityAt,
				});
			}

			touchActivity();

			if (method === "probe") {
				const result = await pool.probe(
					{ binary: params.binary, extraArgs: params.extraArgs },
					{ forceRefresh: Boolean(params.forceRefresh) },
				);
				return replyOk(result);
			}

			if (method === "run/start") {
				const result = manager.startRun(params);
				return replyOk(result);
			}

			if (method === "run/subscribe") {
				const runId = String(params.runId ?? "");
				const afterSeq = Number(params.afterSeq ?? 0);
				replyOk({ runId, subscribed: true });
				manager.subscribeRun(runId, afterSeq, socket);
				return;
			}

			if (method === "run/cancel") {
				const result = await manager.cancelRun(String(params.runId ?? ""));
				return replyOk(result);
			}

			if (method === "run/list") {
				return replyOk({ runs: manager.listRuns() });
			}

			if (method === "run/ack") {
				return replyOk(manager.ackRun(String(params.runId ?? "")));
			}

			if (method === "broker/restart") {
				const force = Boolean(params.force);
				if (!force && manager.activeCount > 0) {
					return replyOk({
						restarted: false,
						activeRuns: manager.activeCount,
						message: `当前有 ${manager.activeCount} 个子代理任务正在运行，未强制清理连接池`,
					});
				}
				await pool.clear({ force });
				return replyOk({ restarted: true, activeRuns: manager.activeCount });
			}

			if (method === "broker/shutdown") {
				replyOk({ ok: true });
				setImmediate(() => void shutdown());
				return;
			}

			throw new Error(`未知 Broker 方法: ${method}`);
		} catch (err) {
			replyErr(err);
		}
	};

	server = net.createServer((socket) => {
		let buf = "";
		let discarding = false;
		socket.setEncoding("utf8");
		socket.on("error", () => {});
		socket.on("data", (chunk) => {
			let text = chunk;
			while (text.length > 0) {
				if (discarding) {
					const idx = text.indexOf("\n");
					if (idx === -1) return;
					discarding = false;
					text = text.slice(idx + 1);
					continue;
				}
				const idx = text.indexOf("\n");
				if (idx === -1) {
					if (buf.length + text.length > DEFAULT_MAX_LINE_BYTES) {
						buf = "";
						discarding = true;
						sendLine(socket, {
							id: null,
							ok: false,
							error: { code: "FRAME_TOO_LARGE", message: `请求单行超过上限 (${DEFAULT_MAX_LINE_BYTES} 字节)` },
						});
						return;
					}
					buf += text;
					return;
				}
				const head = text.slice(0, idx);
				text = text.slice(idx + 1);
				if (buf.length + head.length > DEFAULT_MAX_LINE_BYTES) {
					buf = "";
					sendLine(socket, {
						id: null,
						ok: false,
						error: { code: "FRAME_TOO_LARGE", message: `请求单行超过上限 (${DEFAULT_MAX_LINE_BYTES} 字节)` },
					});
					continue;
				}
				const line = (buf + head).replace(/\r$/, "").trim();
				buf = "";
				if (!line) continue;
				let msg;
				try {
					msg = JSON.parse(line);
				} catch {
					continue;
				}
				if (msg && typeof msg.method === "string") {
					void handleRpc(socket, msg);
				}
			}
		});
	});

	await new Promise((resolve, reject) => {
		server.once("error", reject);
		server.listen(sock, () => {
			if (!isPipe) {
				try {
					chmodSync(sock, 0o600);
				} catch {}
			}
			try {
				writeJsonAtomic(pidFile, { pid: process.pid, startedAt, version: PKG_VERSION });
			} catch {}
			resolve();
		});
	});

	const checkIntervalMs = Math.min(60_000, Math.max(100, Math.floor(idleMs / 2)));
	const idleTimer = setInterval(() => {
		if (
			manager.activeCount === 0 &&
			manager.queuedCount === 0 &&
			Date.now() - lastActivityAt >= idleMs
		) {
			void shutdown();
		}
	}, checkIntervalMs);
	idleTimer.unref?.();

	process.on("SIGINT", () => void shutdown());
	process.on("SIGTERM", () => void shutdown());

	return { server, pool, manager, shutdown };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	startBrokerServer().catch((err) => {
		console.error("[agy-acp-broker] 启动失败:", err);
		process.exit(1);
	});
}
