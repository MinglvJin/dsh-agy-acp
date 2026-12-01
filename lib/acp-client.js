import { spawn, spawnSync } from "node:child_process";

const MAX_STDERR_BYTES = 8192;
/** 单行 NDJSON 帧上限（默认 16MB），防止超大异常行导致 OOM 或阻塞事件循环。 */
export const DEFAULT_MAX_LINE_BYTES = 16 * 1024 * 1024;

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
 * 判断 `session/request_permission` 对应的工具调用类别（读取 / 编辑 / 执行 / 其他）。
 * @param {Record<string, any> | undefined} params
 * @returns {"read" | "edit" | "execute" | "other"}
 */
function classifyPermissionTool(params) {
	const tc = params?.toolCall ?? {};
	const kind = String(tc.kind ?? params?.kind ?? "").toLowerCase();
	const name = String(tc.name ?? tc.title ?? params?.title ?? "").toLowerCase();
	if (kind === "read" || kind === "search" || kind === "fetch" || /^(read|list|glob|grep|search|view|find)/.test(name)) {
		return "read";
	}
	if (kind === "edit" || kind === "write" || /^(edit|write|patch|replace|create_file|multi_replace)/.test(name)) {
		return "edit";
	}
	if (kind === "execute" || kind === "shell" || /^(run_command|bash|sh|shell|exec|terminal|command)/.test(name)) {
		return "execute";
	}
	return "other";
}

/**
 * 按会话权限策略决定 `session/request_permission` 的回复选项。
 * - `plan` / `read_only`：仅放行明确只读操作（`allow_once`），其余全部拒绝（`reject_once`）；
 * - `accept_edits`：放行只读与编辑操作（`allow_once`），拒绝命令执行类操作；
 * - `bypass_permissions`：兜底放行但优先 `allow_once`，避免无脑扩大到 `allow_always`。
 *
 * @param {Record<string, any> | undefined} params
 * @param {string} policy
 * @returns {{ outcome: { outcome: "selected", optionId: string } } | { outcome: { outcome: "cancelled" } }}
 */
export function decidePermissionOutcome(params, policy = "bypass_permissions") {
	const options = Array.isArray(params?.options) ? params.options : [];
	const findKind = (kinds) => {
		for (const k of kinds) {
			const hit = options.find((opt) => opt && opt.kind === k && typeof opt.optionId === "string");
			if (hit) return hit.optionId;
		}
		return null;
	};

	const category = classifyPermissionTool(params);
	let allow = false;
	if (policy === "plan" || policy === "read_only") {
		allow = category === "read";
	} else if (policy === "accept_edits") {
		allow = category === "read" || category === "edit";
	} else {
		allow = true;
	}

	if (allow) {
		const optionId =
			findKind(["allow_once", "allow_always"]) ??
			options.find((opt) => opt && typeof opt.optionId === "string" && String(opt.kind ?? "").startsWith("allow"))
				?.optionId ??
			"allow_once";
		return { outcome: { outcome: "selected", optionId } };
	}

	const rejectId =
		findKind(["reject_once", "reject_always", "deny_once", "deny"]) ??
		options.find((opt) => opt && typeof opt.optionId === "string" && /(reject|deny)/i.test(String(opt.kind ?? "")))
			?.optionId;
	if (rejectId) {
		return { outcome: { outcome: "selected", optionId: rejectId } };
	}
	return { outcome: { outcome: "cancelled" } };
}

/**
 * 零依赖 JSON-RPC 2.0 over stdio 客户端，包装单个 `agy acp` 子进程。
 * 支持跨平台进程树整树回收（POSIX 进程组 + Windows `taskkill /T /F`）与单行帧上限防御。
 */
export class AcpClient {
	#binary;
	#extraArgs;
	#skipPermissions;
	#maxLineBytes;
	#env;
	#onClosed;
	#onDebug;
	#child = null;
	#posixProcessGroup = false;
	#nextId = 1;
	#pending = new Map();
	#sessionListeners = new Map();
	#sessionPermissionPolicies = new Map();
	#stdoutBuffer = "";
	#discardingOversizedLine = false;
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
	 *   skipPermissions?: boolean,
	 *   maxLineBytes?: number,
	 *   env?: NodeJS.ProcessEnv,
	 *   onClosed?: (info: { code: number | null, signal: NodeJS.Signals | null, stderr: string }) => void,
	 *   onDebug?: (line: string) => void,
	 * }} options
	 */
	constructor(options) {
		this.#binary = options.binary;
		this.#extraArgs = Array.isArray(options.extraArgs) ? [...options.extraArgs] : [];
		this.#skipPermissions = options.skipPermissions !== false;
		this.#maxLineBytes = Math.max(1024, Number(options.maxLineBytes) || DEFAULT_MAX_LINE_BYTES);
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
	 * 为指定会话设置权限审批策略（影响 `session/request_permission` 的响应）。
	 * @param {string} sessionId
	 * @param {string} policy
	 */
	setSessionPermissionPolicy(sessionId, policy) {
		if (sessionId) {
			this.#sessionPermissionPolicies.set(sessionId, policy || "bypass_permissions");
		}
	}

	/**
	 * 启动底层 `agy acp` 子进程并建立带上限防御的行缓冲通信。
	 */
	start() {
		if (this.#child) return;
		const args = ["acp", "--stdio"];
		if (this.#skipPermissions) {
			args.push("--dangerously-skip-permissions");
		}
		args.push(...this.#extraArgs);

		const isWin = process.platform === "win32";
		// Windows 下 .cmd / .bat 包装脚本不能直接 exec，需经由 cmd.exe 包装启动
		const isWinBatch = isWin && /\.(cmd|bat)$/i.test(this.#binary);
		const quoteWin = (val) => (/[ \t"&|<>^()]/.test(val) ? `"${val.replace(/"/g, '\\"')}"` : val);

		// POSIX 下通过 detached 建立独立进程组，便于销毁时按负 PID 整组回收孙进程
		this.#posixProcessGroup = !isWin;
		const child = isWinBatch
			? spawn(quoteWin(this.#binary), args.map(quoteWin), {
					stdio: ["pipe", "pipe", "pipe"],
					shell: true,
					windowsHide: true,
					env: this.#env ?? process.env,
				})
			: spawn(this.#binary, args, {
					stdio: ["pipe", "pipe", "pipe"],
					detached: this.#posixProcessGroup,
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
	 * 切换会话运行模式（如 `plan` / `accept-edits` / `auto` / `default`）。
	 * @param {string} sessionId
	 * @param {string} modeId
	 * @param {number} [timeoutMs=10000]
	 */
	async setMode(sessionId, modeId, timeoutMs = 10000) {
		return this.#request("session/set_mode", { sessionId, modeId }, timeoutMs);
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
		this.#sessionPermissionPolicies.delete(sessionId);
		if (this.closed) return;
		try {
			await this.#request("session/close", { sessionId }, timeoutMs);
		} catch {}
	}

	/**
	 * 优雅销毁子进程并整树回收孙进程：
	 * 先关闭 stdin 等待 2s → POSIX 按进程组 SIGTERM/SIGKILL，Windows 使用 `taskkill /T /F`。
	 */
	async dispose() {
		if (this.#disposed) return;
		this.#disposed = true;
		this.#rejectAllPending(new Error("ACP 客户端已销毁"));
		this.#sessionListeners.clear();
		this.#sessionPermissionPolicies.clear();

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
			this.#killTree("SIGTERM");
			await waitExit(2000);
		}
		if (!this.#closed) {
			this.#killTree("SIGKILL");
			await waitExit(500);
		}
	}

	/**
	 * 整树终止子进程及其派生的孙进程，避免 Windows/POSIX 孤儿进程泄漏。
	 * @param {"SIGTERM" | "SIGKILL"} signal
	 */
	#killTree(signal) {
		const child = this.#child;
		if (!child?.pid) return;
		if (process.platform === "win32") {
			try {
				spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
					stdio: "ignore",
					windowsHide: true,
					timeout: 5000,
				});
			} catch {
				try {
					child.kill();
				} catch {}
			}
			return;
		}
		if (this.#posixProcessGroup) {
			try {
				process.kill(-child.pid, signal);
				return;
			} catch {}
		}
		try {
			child.kill(signal);
		} catch {}
	}

	#onStdoutData(chunk) {
		let text = chunk;
		while (text.length > 0) {
			if (this.#discardingOversizedLine) {
				const nl = text.indexOf("\n");
				if (nl === -1) return;
				this.#discardingOversizedLine = false;
				text = text.slice(nl + 1);
				continue;
			}

			const nl = text.indexOf("\n");
			if (nl === -1) {
				if (this.#stdoutBuffer.length + text.length > this.#maxLineBytes) {
					this.#stdoutBuffer = "";
					this.#discardingOversizedLine = true;
					this.#onDebug?.(`丢弃超过 ${this.#maxLineBytes} 字节的异常 ACP 输出行`);
					return;
				}
				this.#stdoutBuffer += text;
				return;
			}

			const head = text.slice(0, nl);
			text = text.slice(nl + 1);
			if (this.#stdoutBuffer.length + head.length > this.#maxLineBytes) {
				this.#stdoutBuffer = "";
				this.#onDebug?.(`丢弃超过 ${this.#maxLineBytes} 字节的异常 ACP 输出行`);
				continue;
			}

			const rawLine = (this.#stdoutBuffer + head).replace(/\r$/, "");
			this.#stdoutBuffer = "";
			const line = rawLine.trim();
			if (!line) continue;
			let msg;
			try {
				msg = JSON.parse(line);
			} catch {
				this.#onDebug?.(line.slice(0, 200));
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
				const sessionId = msg.params?.sessionId ?? "";
				const policy =
					this.#sessionPermissionPolicies.get(sessionId) ??
					(this.#skipPermissions ? "bypass_permissions" : "read_only");
				const result = decidePermissionOutcome(msg.params, policy);
				this.#sendRaw({
					jsonrpc: "2.0",
					id: msg.id,
					result,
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
