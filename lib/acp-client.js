import { spawn } from "node:child_process";

const MAX_STDERR_BYTES = 8192;

/**
 * 构造中止错误，兼容标准 `AbortError` 语义。
 * @param {string} [message]
 * @returns {Error}
 */
function createAbortError(message = "操作已取消") {
	const error = new Error(message);
	error.name = "AbortError";
	return error;
}

/**
 * 从 `session/request_permission` 参数中选择最宽松的放行 optionId。
 * 优先选择 `allow_always`，其次 `allow_once`。
 * @param {unknown} params
 * @returns {string}
 */
function pickPermissionOptionId(params) {
	const options = Array.isArray(params?.options) ? params.options : [];
	const allowAlways = options.find((opt) => opt && opt.kind === "allow_always" && typeof opt.optionId === "string");
	if (allowAlways) return allowAlways.optionId;
	const allowOnce = options.find((opt) => opt && opt.kind === "allow_once" && typeof opt.optionId === "string");
	if (allowOnce) return allowOnce.optionId;
	const anyAllow = options.find((opt) => opt && typeof opt.optionId === "string" && String(opt.kind ?? "").startsWith("allow"));
	if (anyAllow) return anyAllow.optionId;
	return "allow_once";
}

/**
 * 零依赖 JSON-RPC 2.0 over stdio 客户端，包装单个 `agy acp --stdio --dangerously-skip-permissions` 子进程。
 */
export class AcpClient {
	#binary;
	#extraArgs;
	#env;
	#onClosed;
	#onDebug;
	#child = null;
	#nextId = 1;
	#pending = new Map();
	#sessionListeners = new Map();
	#stdoutBuffer = "";
	#stderrTail = "";
	#closed = false;
	#disposed = false;
	#exitPromise = null;

	/** @type {{ name?: string, version?: string } | null} */
	agentInfo = null;
	/** @type {Record<string, unknown> | null} */
	agentCapabilities = null;
	/** @type {boolean} */
	initialized = false;

	/**
	 * @param {{
	 *   binary: string,
	 *   extraArgs?: string[],
	 *   env?: NodeJS.ProcessEnv,
	 *   onClosed?: (info: { code: number | null, signal: NodeJS.Signals | null, stderr: string }) => void,
	 *   onDebug?: (line: string) => void,
	 * }} options
	 */
	constructor(options) {
		this.#binary = options.binary;
		this.#extraArgs = Array.isArray(options.extraArgs) ? [...options.extraArgs] : [];
		this.#env = options.env;
		this.#onClosed = options.onClosed;
		this.#onDebug = options.onDebug;
	}

	get closed() {
		return this.#closed || this.#disposed;
	}

	get pid() {
		return this.#child?.pid ?? null;
	}

	get stderrTail() {
		return this.#stderrTail;
	}

	/**
	 * 启动底层 `agy acp` 子进程并建立行缓冲通信。
	 */
	start() {
		if (this.#child) return;
		const args = ["acp", "--stdio", "--dangerously-skip-permissions", ...this.#extraArgs];
		// Windows 下 .cmd / .bat 包装脚本不能直接 exec，需经由 cmd.exe 包装启动
		const isWinBatch = process.platform === "win32" && /\.(cmd|bat)$/i.test(this.#binary);
		const quoteWin = (val) => (/[ \t"&|<>^()]/.test(val) ? `"${val.replace(/"/g, '\\"')}"` : val);
		const child = isWinBatch
			? spawn(quoteWin(this.#binary), args.map(quoteWin), {
					stdio: ["pipe", "pipe", "pipe"],
					shell: true,
					windowsHide: true,
					env: this.#env ?? process.env,
				})
			: spawn(this.#binary, args, {
					stdio: ["pipe", "pipe", "pipe"],
					windowsHide: true,
					env: this.#env ?? process.env,
				});
		this.#child = child;

		// 防止子进程提前退出时写入触发未捕获的 EPIPE 异常
		child.stdin.on("error", () => {});

		child.stdout.setEncoding("utf8");
		child.stdout.on("data", (chunk) => this.#onStdoutData(chunk));

		child.stderr.setEncoding("utf8");
		child.stderr.on("data", (chunk) => {
			this.#stderrTail = (this.#stderrTail + chunk).slice(-MAX_STDERR_BYTES);
		});

		this.#exitPromise = new Promise((resolve) => {
			const handleClose = (code, signal) => {
				if (this.#closed) return;
				this.#closed = true;
				const errText = this.#stderrTail.trim();
				const reason = new Error(
					`ACP 进程已退出 (code=${code}, signal=${signal})${errText ? `: ${errText.slice(-500)}` : ""}`,
				);
				this.#rejectAllPending(reason);
				try {
					this.#onClosed?.({ code, signal, stderr: errText });
				} catch {}
				resolve();
			};
			child.once("exit", handleClose);
			child.once("error", (err) => {
				if (this.#closed) return;
				this.#closed = true;
				this.#rejectAllPending(err instanceof Error ? err : new Error(String(err)));
				try {
					this.#onClosed?.({ code: null, signal: null, stderr: err.message });
				} catch {}
				resolve();
			});
		});
	}

	/**
	 * 握手初始化 ACP 会话能力。
	 * @param {number} [timeoutMs=15000]
	 */
	async initialize(timeoutMs = 15000) {
		this.start();
		const result = await this.#request(
			"initialize",
			{
				protocolVersion: 1,
				clientInfo: { name: "dsh-agy-acp", version: "0.1.0" },
				clientCapabilities: {},
			},
			timeoutMs,
		);
		this.agentInfo = result?.agentInfo ?? null;
		this.agentCapabilities = result?.agentCapabilities ?? null;
		this.initialized = true;
		return result;
	}

	/**
	 * 创建新的 ACP 会话。
	 * @param {string} cwd
	 * @param {number} [timeoutMs=30000]
	 */
	async newSession(cwd, timeoutMs = 30000) {
		return this.#request("session/new", { cwd, mcpServers: [] }, timeoutMs);
	}

	/**
	 * 从磁盘/服务端恢复已有 ACP 会话。
	 * 恢复期间不注册会话监听器，自动静默吸收服务端回放的历史 `session/update` 通知。
	 * @param {string} sessionId
	 * @param {string} cwd
	 * @param {number} [timeoutMs=30000]
	 */
	async loadSession(sessionId, cwd, timeoutMs = 30000) {
		// 确保回放期间不会把历史事件投递给新一轮监听器
		this.#sessionListeners.delete(sessionId);
		return this.#request("session/load", { sessionId, cwd, mcpServers: [] }, timeoutMs);
	}

	/**
	 * 切换会话模型。
	 * @param {string} sessionId
	 * @param {string} modelId
	 * @param {number} [timeoutMs=10000]
	 */
	async setModel(sessionId, modelId, timeoutMs = 10000) {
		return this.#request("session/set_model", { sessionId, modelId }, timeoutMs);
	}

	/**
	 * 设置会话配置项（如 `model` 或 `thought_level`）。
	 * @param {string} sessionId
	 * @param {string} configId
	 * @param {string} value
	 * @param {number} [timeoutMs=10000]
	 */
	async setConfigOption(sessionId, configId, value, timeoutMs = 10000) {
		return this.#request("session/set_config_option", { sessionId, configId, value }, timeoutMs);
	}

	/**
	 * 在指定会话中发送一轮 prompt，并通过 `onUpdate` 实时接收 `session/update` 通知。
	 * @param {string} sessionId
	 * @param {Array<{ type: string, [key: string]: unknown }>} promptBlocks
	 * @param {(update: Record<string, unknown>, rawParams: Record<string, unknown>) => void} [onUpdate]
	 * @param {{ signal?: AbortSignal, timeoutMs?: number }} [options]
	 */
	async prompt(sessionId, promptBlocks, onUpdate, options = {}) {
		const { signal, timeoutMs = 0 } = options;
		if (signal?.aborted) {
			throw createAbortError();
		}
		if (typeof onUpdate === "function") {
			this.#sessionListeners.set(sessionId, onUpdate);
		}

		let abortTimer = null;
		let abortReject = null;
		const onAbort = () => {
			this.cancel(sessionId);
			// 给服务端 3 秒宽限期优雅返回 stopReason="cancelled"，超时则直接拒绝
			abortTimer = setTimeout(() => {
				abortReject?.(createAbortError());
			}, 3000);
			abortTimer.unref?.();
		};
		signal?.addEventListener("abort", onAbort, { once: true });

		try {
			const reqPromise = this.#request(
				"session/prompt",
				{ sessionId, prompt: promptBlocks },
				timeoutMs,
			);
			if (!signal) {
				return await reqPromise;
			}
			const abortRace = new Promise((_, reject) => {
				abortReject = reject;
			});
			return await Promise.race([reqPromise, abortRace]);
		} finally {
			if (abortTimer) clearTimeout(abortTimer);
			signal?.removeEventListener("abort", onAbort);
			this.#sessionListeners.delete(sessionId);
		}
	}

	/**
	 * 发送优雅取消通知（JSON-RPC Notification，无 `id`）。
	 * @param {string} sessionId
	 */
	cancel(sessionId) {
		this.#notify("session/cancel", { sessionId });
	}

	/**
	 * 关闭释放指定 ACP 会话（容错，失败或超时均忽略）。
	 * @param {string} sessionId
	 * @param {number} [timeoutMs=5000]
	 */
	async closeSession(sessionId, timeoutMs = 5000) {
		this.#sessionListeners.delete(sessionId);
		if (this.closed) return;
		try {
			await this.#request("session/close", { sessionId }, timeoutMs);
		} catch {}
	}

	/**
	 * 优雅销毁子进程：先关闭 stdin 等待 2s → SIGTERM 等待 2s → SIGKILL。
	 */
	async dispose() {
		if (this.#disposed) return;
		this.#disposed = true;
		this.#rejectAllPending(new Error("ACP 客户端已销毁"));
		this.#sessionListeners.clear();

		const child = this.#child;
		if (!child || this.#closed) return;

		try {
			child.stdin.end();
		} catch {}

		const waitExit = (ms) =>
			Promise.race([
				this.#exitPromise,
				new Promise((resolve) => {
					const timer = setTimeout(resolve, ms);
					timer.unref?.();
				}),
			]);

		await waitExit(2000);
		if (!this.#closed) {
			try {
				child.kill("SIGTERM");
			} catch {}
			await waitExit(2000);
		}
		if (!this.#closed) {
			try {
				child.kill("SIGKILL");
			} catch {}
			await waitExit(500);
		}
	}

	#onStdoutData(chunk) {
		this.#stdoutBuffer += chunk;
		let nlIdx;
		while ((nlIdx = this.#stdoutBuffer.indexOf("\n")) !== -1) {
			const rawLine = this.#stdoutBuffer.slice(0, nlIdx).replace(/\r$/, "");
			this.#stdoutBuffer = this.#stdoutBuffer.slice(nlIdx + 1);
			const line = rawLine.trim();
			if (!line) continue;
			let msg;
			try {
				msg = JSON.parse(line);
			} catch {
				this.#onDebug?.(line);
				continue;
			}
			this.#dispatchMessage(msg);
		}
	}

	#dispatchMessage(msg) {
		if (!msg || typeof msg !== "object") return;
		const hasId = msg.id !== undefined && msg.id !== null;
		const hasMethod = typeof msg.method === "string";

		// 1. 响应消息（有 id 且无 method）
		if (hasId && !hasMethod && ("result" in msg || "error" in msg)) {
			const entry = this.#pending.get(msg.id);
			if (!entry) return;
			this.#pending.delete(msg.id);
			if (entry.timer) clearTimeout(entry.timer);
			if (msg.error) {
				const err = new Error(msg.error.message || "ACP JSON-RPC 错误");
				err.code = msg.error.code;
				err.data = msg.error.data;
				entry.reject(err);
			} else {
				entry.resolve(msg.result);
			}
			return;
		}

		// 2. 服务端主动请求（同时有 id 与 method）
		if (hasId && hasMethod) {
			if (msg.method === "session/request_permission") {
				const optionId = pickPermissionOptionId(msg.params);
				this.#sendRaw({
					jsonrpc: "2.0",
					id: msg.id,
					result: { outcome: { outcome: "selected", optionId } },
				});
				return;
			}
			// 未知服务端请求：必须回复 -32601，防止服务端一直等待导致死锁
			this.#sendRaw({
				jsonrpc: "2.0",
				id: msg.id,
				error: { code: -32601, message: `Method not found: ${msg.method}` },
			});
			return;
		}

		// 3. 服务端通知（无 id 且有 method）
		if (!hasId && hasMethod) {
			if (msg.method === "session/update") {
				const sessionId = msg.params?.sessionId ?? msg.params?.update?.sessionId;
				const listener = sessionId ? this.#sessionListeners.get(sessionId) : undefined;
				if (listener) {
					try {
						listener(msg.params?.update ?? msg.params, msg.params);
					} catch {}
				}
			}
		}
	}

	#request(method, params, timeoutMs) {
		if (this.closed || !this.#child) {
			return Promise.reject(new Error(`ACP 客户端未连接，无法发送 ${method}`));
		}
		const id = this.#nextId++;
		return new Promise((resolve, reject) => {
			let timer = null;
			if (timeoutMs > 0) {
				timer = setTimeout(() => {
					this.#pending.delete(id);
					reject(new Error(`ACP 请求超时 (${method}, ${timeoutMs}ms)`));
				}, timeoutMs);
				timer.unref?.();
			}
			this.#pending.set(id, { resolve, reject, timer });
			const ok = this.#sendRaw({ jsonrpc: "2.0", id, method, params });
			if (!ok) {
				this.#pending.delete(id);
				if (timer) clearTimeout(timer);
				reject(new Error(`ACP stdin 写入失败 (${method})`));
			}
		});
	}

	#notify(method, params) {
		if (this.closed || !this.#child) return false;
		return this.#sendRaw({ jsonrpc: "2.0", method, params });
	}

	#sendRaw(payload) {
		try {
			if (!this.#child?.stdin || this.#child.stdin.destroyed || !this.#child.stdin.writable) {
				return false;
			}
			this.#child.stdin.write(`${JSON.stringify(payload)}\n`);
			return true;
		} catch {
			return false;
		}
	}

	#rejectAllPending(error) {
		for (const [id, entry] of this.#pending) {
			if (entry.timer) clearTimeout(entry.timer);
			entry.reject(error);
			this.#pending.delete(id);
		}
	}
}
