import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync } from "node:fs";
import net from "node:net";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_MAX_LINE_BYTES } from "./acp-client.js";
import { brokerLogPath, dshHome, isNamedPipePath, socketPath, storageDir } from "./paths.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const BROKER_SERVER_PATH = join(__dirname, "broker-server.js");
const PKG_VERSION = (() => {
	try {
		return JSON.parse(readFileSync(join(__dirname, "..", "package.json"), "utf8")).version ?? "0.1.0";
	} catch {
		return "0.1.0";
	}
})();

/**
 * 宿主侧无状态 Broker 客户端：负责按需 detached 拉起守护进程、断线重连与流式订阅。
 */
export class BrokerClient {
	#ensurePromise = null;
	#extraEnv;

	/**
	 * @param {{ env?: NodeJS.ProcessEnv }} [options]
	 */
	constructor(options = {}) {
		this.#extraEnv = options.env ?? {};
	}

	/**
	 * 若当前已有活跃 Broker IPC 端点则直接 ping，不主动拉起空 Broker。
	 * @param {number} [timeoutMs=1500]
	 */
	async pingIfRunning(timeoutMs = 1500) {
		return this.#tryPing(timeoutMs);
	}

	/**
	 * 确保本机 `agy-acp-broker` 守护进程已就绪；版本落后且无活跃任务时平滑重启。
	 * @param {{ timeoutMs?: number }} [options]
	 */
	async ensureBroker(options = {}) {
		if (this.#ensurePromise) return this.#ensurePromise;
		this.#ensurePromise = this.#doEnsureBroker(options).finally(() => {
			this.#ensurePromise = null;
		});
		return this.#ensurePromise;
	}

	async #doEnsureBroker({ timeoutMs = 8000 } = {}) {
		const existing = await this.#tryPing(1500);
		if (existing) {
			if (existing.version === PKG_VERSION || existing.activeRuns > 0 || existing.queuedRuns > 0) {
				return existing;
			}
			// 版本落后且无活跃任务：优雅关闭旧 Broker 后拉起新版本
			try {
				await this.request("broker/shutdown", {}, { timeoutMs: 1500 });
			} catch {}
			await new Promise((r) => setTimeout(r, 120));
		}

		mkdirSync(storageDir(), { recursive: true });
		const logFd = openSync(brokerLogPath(), "a");
		try {
			const child = spawn(process.execPath, [BROKER_SERVER_PATH], {
				detached: true,
				stdio: ["ignore", logFd, logFd],
				windowsHide: true,
				env: {
					...process.env,
					DSH_HOME: dshHome(),
					...this.#extraEnv,
				},
			});
			child.unref();
		} finally {
			try {
				closeSync(logFd);
			} catch {}
		}

		const deadline = Date.now() + timeoutMs;
		while (Date.now() < deadline) {
			const ping = await this.#tryPing(1000);
			if (ping) return ping;
			await new Promise((r) => setTimeout(r, 100));
		}
		throw new Error(`启动 agy-acp-broker 超时（${timeoutMs}ms）`);
	}

	/**
	 * 发送单次 JSON-RPC 请求到 Broker。
	 * @param {string} method
	 * @param {Record<string, any>} [params]
	 * @param {{ timeoutMs?: number }} [options]
	 */
	request(method, params = {}, { timeoutMs = 15000 } = {}) {
		const sock = socketPath();
		return new Promise((resolve, reject) => {
			const client = net.createConnection(sock);
			let buf = "";
			let settled = false;
			const done = (err, res) => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				client.destroy();
				if (err) reject(err);
				else resolve(res);
			};

			const timer = timeoutMs > 0
				? setTimeout(() => done(new Error(`Broker RPC 超时: ${method}`)), timeoutMs)
				: null;
			timer?.unref?.();

			client.on("error", (err) => done(err));
			client.on("connect", () => {
				client.write(`${JSON.stringify({ id: 1, method, params })}\n`);
			});
			client.on("data", (chunk) => {
				buf += chunk.toString("utf8");
				if (buf.length > DEFAULT_MAX_LINE_BYTES) {
					done(new Error(`Broker 响应超过单行上限 (${DEFAULT_MAX_LINE_BYTES} 字节)`));
					return;
				}
				const idx = buf.indexOf("\n");
				if (idx === -1) return;
				try {
					const msg = JSON.parse(buf.slice(0, idx));
					if (msg.ok) done(null, msg.result);
					else done(new Error(msg.error?.message || `Broker 错误: ${method}`));
				} catch (err) {
					done(err);
				}
			});
		});
	}

	/**
	 * 探测本机 `agy` 版本、订阅等级与可用模型列表（自动拉起 Broker）。
	 * @param {Record<string, any>} [params]
	 */
	async probe(params = {}) {
		await this.ensureBroker();
		return this.request("probe", params, { timeoutMs: 45000 });
	}

	/**
	 * 列出 Broker 近期运行记录。
	 */
	async listRuns() {
		return this.request("run/list", {}, { timeoutMs: 5000 });
	}

	/**
	 * 确认完成通知已被消费。
	 * @param {string} runId
	 */
	async ackRun(runId) {
		return this.request("run/ack", { runId }, { timeoutMs: 5000 });
	}

	/**
	 * 重启 Broker 连接池。
	 * @param {{ force?: boolean }} [options]
	 */
	async restartBroker({ force = false } = {}) {
		await this.ensureBroker();
		return this.request("broker/restart", { force }, { timeoutMs: 10000 });
	}

	/**
	 * 订阅一个已存在的 run（用于断线重连或 DSH 重启恢复）。
	 * @param {string} runId
	 * @param {{ afterSeq?: number, signal?: AbortSignal, onEvent?: (event: any) => void }} [options]
	 */
	async subscribeRun(runId, options = {}) {
		let lastSeq = Number(options.afterSeq ?? 0);
		const { signal, onEvent } = options;

		const onAbort = () => {
			void this.request("run/cancel", { runId }, { timeoutMs: 5000 }).catch(() => {});
		};
		signal?.addEventListener("abort", onAbort, { once: true });

		try {
			// 若订阅流因 Socket 抖动断开且未收到 run/done，自动重连按 lastSeq 续订
			for (let attempt = 0; attempt < 5; attempt++) {
				const outcome = await this.#subscribeOnce(runId, lastSeq, (ev) => {
					if (typeof ev.seq === "number" && ev.seq > lastSeq) {
						lastSeq = ev.seq;
					}
					onEvent?.(ev.data, ev.seq);
				});
				if (outcome.done) {
					return outcome.done;
				}
				if (signal?.aborted) {
					return { runId, status: "aborted", result: null, error: null };
				}
				await new Promise((r) => setTimeout(r, 300));
				await this.ensureBroker();
			}
			throw new Error(`订阅 Broker 任务 ${runId} 多次重连失败`);
		} finally {
			signal?.removeEventListener("abort", onAbort);
		}
	}

	/**
	 * 发起并流式执行一次子代理轮次，支持断线按 `afterSeq` 自动续订与 AbortSignal 取消。
	 * @param {Record<string, any>} startParams
	 * @param {{ signal?: AbortSignal, onEvent?: (data: any, seq: number) => void }} [options]
	 */
	async streamRun(startParams, options = {}) {
		const { signal, onEvent } = options;
		if (signal?.aborted) {
			return { runId: startParams.runId ?? "", status: "aborted", result: null, error: null };
		}

		await this.ensureBroker();
		const runId = startParams.runId ?? randomUUID();
		await this.request("run/start", { ...startParams, runId }, { timeoutMs: 15000 });

		const done = await this.subscribeRun(runId, { afterSeq: 0, signal, onEvent });
		try {
			await this.ackRun(runId);
		} catch {}
		return done;
	}

	#subscribeOnce(runId, afterSeq, onStreamEvent) {
		const sock = socketPath();
		return new Promise((resolve, reject) => {
			const client = net.createConnection(sock);
			let buf = "";
			let discarding = false;
			let subscribed = false;
			let settled = false;

			const finish = (err, val) => {
				if (settled) return;
				settled = true;
				client.destroy();
				if (err) reject(err);
				else resolve(val);
			};

			client.on("error", (err) => {
				if (!subscribed) finish(err);
				else finish(null, { done: null });
			});
			client.on("end", () => {
				if (!settled) finish(null, { done: null });
			});
			client.on("connect", () => {
				client.write(`${JSON.stringify({ id: 1, method: "run/subscribe", params: { runId, afterSeq } })}\n`);
			});
			client.on("data", (chunk) => {
				let text = chunk.toString("utf8");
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
							return;
						}
						buf += text;
						return;
					}
					const head = text.slice(0, idx);
					text = text.slice(idx + 1);
					if (buf.length + head.length > DEFAULT_MAX_LINE_BYTES) {
						buf = "";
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
					if (msg.id === 1) {
						if (!msg.ok) {
							finish(new Error(msg.error?.message || "订阅 run/subscribe 失败"));
							return;
						}
						subscribed = true;
						continue;
					}
					if (msg.event === "run/event") {
						onStreamEvent?.(msg);
					} else if (msg.event === "run/done") {
						finish(null, { done: msg });
						return;
					}
				}
			});
		});
	}

	async #tryPing(timeoutMs) {
		const sock = socketPath();
		if (!isNamedPipePath(sock) && !existsSync(sock)) return null;
		try {
			return await this.request("ping", {}, { timeoutMs });
		} catch {
			return null;
		}
	}
}
