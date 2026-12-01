import { homedir } from "node:os";
import { AcpClient } from "./acp-client.js";
import { resolveAgyBinary } from "./paths.js";

const PROBE_CACHE_TTL_MS = 5 * 60 * 1000;
const THOUGHT_LEVEL_ORDER = ["low", "medium", "high", "xhigh"];

/**
 * 在支持列表内挑选最接近的目标思考强度档位，避免切换模型后因不支持某档位而中断。
 * @param {string} target
 * @param {string[]} available
 * @returns {string | undefined}
 */
export function pickClosestThoughtLevel(target, available) {
	if (!Array.isArray(available) || available.length === 0) return target;
	if (available.includes(target)) return target;
	const targetIdx = THOUGHT_LEVEL_ORDER.indexOf(target);
	if (targetIdx === -1) return available[0];
	let best = available[0];
	let bestDist = Infinity;
	for (const candidate of available) {
		const idx = THOUGHT_LEVEL_ORDER.indexOf(candidate);
		const dist = idx === -1 ? 99 : Math.abs(idx - targetIdx);
		if (dist < bestDist) {
			bestDist = dist;
			best = candidate;
		}
	}
	return best;
}

/**
 * 严格按实测顺序设置模型与思考强度：
 * 1. 先设置模型（命中 `availableModels[].modelId` 用 `session/set_model`，命中 `configOptions[id="model"]` 用 `session/set_config_option`）；
 * 2. 若 `reasoningEffort !== "auto"`，再设置 `thought_level`（不在当前可用选项内则自动降级到最接近档位）。
 *
 * @param {AcpClient} client
 * @param {string} sessionId
 * @param {Record<string, any>} sessionMeta
 * @param {{ model?: string, reasoningEffort?: string }} options
 * @returns {Promise<{ modelApplied?: string, effortApplied?: string, warnings: string[] }>}
 */
export async function applyModelAndEffort(client, sessionId, sessionMeta, options = {}) {
	const warnings = [];
	let modelApplied;
	let effortApplied;
	const model = typeof options.model === "string" ? options.model.trim() : "";
	const effort = typeof options.reasoningEffort === "string" ? options.reasoningEffort.trim() : "auto";

	let currentConfigOptions = Array.isArray(sessionMeta?.configOptions) ? sessionMeta.configOptions : [];
	const availableModels = Array.isArray(sessionMeta?.models?.availableModels)
		? sessionMeta.models.availableModels
		: [];
	const baseModelOpt = currentConfigOptions.find((opt) => opt?.id === "model");
	const baseModelValues = Array.isArray(baseModelOpt?.options)
		? baseModelOpt.options.map((o) => o?.value).filter(Boolean)
		: [];

	if (model) {
		try {
			if (availableModels.some((m) => m?.modelId === model)) {
				const res = await client.setModel(sessionId, model);
				if (Array.isArray(res?.configOptions)) currentConfigOptions = res.configOptions;
				modelApplied = model;
			} else if (baseModelValues.includes(model)) {
				const res = await client.setConfigOption(sessionId, "model", model);
				if (Array.isArray(res?.configOptions)) currentConfigOptions = res.configOptions;
				modelApplied = model;
			} else {
				const res = await client.setModel(sessionId, model);
				if (Array.isArray(res?.configOptions)) currentConfigOptions = res.configOptions;
				modelApplied = model;
			}
		} catch (err) {
			warnings.push(`设置模型 ${model} 失败: ${err?.message ?? err}`);
		}
	}

	if (effort && effort !== "auto") {
		const thoughtOpt = currentConfigOptions.find((opt) => opt?.id === "thought_level");
		const availableEfforts = Array.isArray(thoughtOpt?.options)
			? thoughtOpt.options.map((o) => o?.value).filter(Boolean)
			: [];
		const targetEffort = pickClosestThoughtLevel(effort, availableEfforts);
		if (targetEffort) {
			try {
				await client.setConfigOption(sessionId, "thought_level", targetEffort);
				effortApplied = targetEffort;
				if (targetEffort !== effort) {
					warnings.push(`当前模型不支持思考强度 ${effort}，已自动调整为 ${targetEffort}`);
				}
			} catch (err) {
				warnings.push(`设置思考强度 ${targetEffort} 失败: ${err?.message ?? err}`);
			}
		}
	}

	return { modelApplied, effortApplied, warnings };
}

/**
 * 按会话权限策略绑定 ACP 客户端回调并同步下发 `session/set_mode`。
 * @param {AcpClient} client
 * @param {string} sessionId
 * @param {Record<string, any>} sessionMeta
 * @param {string} permissionMode
 * @returns {Promise<{ modeApplied?: string, warnings: string[] }>}
 */
export async function applyPermissionMode(client, sessionId, sessionMeta, permissionMode = "bypass_permissions") {
	const warnings = [];
	const policy = typeof permissionMode === "string" && permissionMode ? permissionMode : "bypass_permissions";
	client.setSessionPermissionPolicy(sessionId, policy);

	let desiredMode = null;
	if (policy === "plan" || policy === "read_only") {
		desiredMode = "plan";
	} else if (policy === "accept_edits") {
		desiredMode = "accept-edits";
	}

	if (!desiredMode) {
		return { modeApplied: undefined, warnings };
	}

	const availableModes = Array.isArray(sessionMeta?.modes?.availableModes)
		? sessionMeta.modes.availableModes
		: [];
	if (availableModes.length > 0 && !availableModes.some((m) => m?.id === desiredMode)) {
		return { modeApplied: undefined, warnings };
	}

	try {
		await client.setMode(sessionId, desiredMode);
		return { modeApplied: desiredMode, warnings };
	} catch (err) {
		warnings.push(`设置 ACP 模式 ${desiredMode} 失败: ${err?.message ?? err}`);
		return { modeApplied: undefined, warnings };
	}
}

/**
 * 常驻 `agy acp` 连接池：按启动参数指纹复用热态进程，支持并发初始化去重、
 * 崩溃摘除与优雅退休回收，以及 5 分钟 TTL 元数据探测缓存。
 */
export class AcpConnectionPool {
	/** @type {Map<string, any>} */
	#entries = new Map();
	/** @type {Set<any>} */
	#retiring = new Set();
	/** @type {Map<string, { at: number, value: any }>} */
	#probeCache = new Map();
	#clientFactory;
	#env;

	/**
	 * @param {{
	 *   clientFactory?: (opts: { binary: string, extraArgs: string[], env?: NodeJS.ProcessEnv, onClosed: () => void }) => AcpClient,
	 *   env?: NodeJS.ProcessEnv,
	 * }} [options]
	 */
	constructor(options = {}) {
		this.#clientFactory = options.clientFactory ?? ((opts) => new AcpClient(opts));
		this.#env = options.env;
	}

	/**
	 * 计算配置指纹键（将 `skipPermissions` 纳入指纹，避免全放行进程与受限只读进程混用）。
	 * @param {{ binary?: string, extraArgs?: string[], skipPermissions?: boolean }} config
	 */
	static fingerprint(config = {}) {
		const binary = resolveAgyBinary(config.binary) ?? "";
		const extraArgs = Array.isArray(config.extraArgs) ? config.extraArgs.map(String) : [];
		const skipPermissions = config.skipPermissions !== false;
		return { binary, extraArgs, skipPermissions, key: JSON.stringify({ binary, extraArgs, skipPermissions }) };
	}

	/** 当前活跃连接数（不含已关闭连接）。 */
	get size() {
		let count = 0;
		for (const entry of this.#entries.values()) {
			if (!entry.client.closed) count += 1;
		}
		for (const entry of this.#retiring) {
			if (!entry.client.closed) count += 1;
		}
		return count;
	}

	/**
	 * 获取或初始化指定指纹的热态 `AcpClient` 连接条目。
	 * 并发同指纹调用共享同一个 `initPromise`，避免重复拉起多个子进程。
	 * @param {{ binary?: string, extraArgs?: string[] }} [config]
	 */
	async acquire(config = {}) {
		const { binary, extraArgs, skipPermissions, key } = AcpConnectionPool.fingerprint(config);
		if (!binary) {
			throw new Error("未找到可执行的 agy CLI（请确认已安装或配置自定义路径）");
		}

		// 若存在不同指纹且无活跃会话的旧连接，将其移入退休集合以释放资源
		for (const [otherKey, otherEntry] of this.#entries) {
			if (otherKey !== key && otherEntry.activeCount === 0 && !otherEntry.initPromise) {
				this.#retireEntry(otherKey, otherEntry);
			}
		}

		let entry = this.#entries.get(key);
		if (entry && entry.client.closed) {
			this.#entries.delete(key);
			entry = undefined;
		}

		if (!entry) {
			let createdEntry;
			const client = this.#clientFactory({
				binary,
				extraArgs,
				skipPermissions,
				env: this.#env,
				onClosed: () => {
					if (this.#entries.get(key) === createdEntry) {
						this.#entries.delete(key);
					}
					this.#retiring.delete(createdEntry);
				},
			});
			createdEntry = {
				key,
				binary,
				extraArgs,
				client,
				activeCount: 0,
				liveSessions: new Set(),
				lastActivityAt: Date.now(),
				retiring: false,
				initPromise: null,
			};
			createdEntry.initPromise = client
				.initialize()
				.then(() => {
					createdEntry.initPromise = null;
					createdEntry.lastActivityAt = Date.now();
					return createdEntry;
				})
				.catch((err) => {
					if (this.#entries.get(key) === createdEntry) {
						this.#entries.delete(key);
					}
					void client.dispose().catch(() => {});
					throw err;
				});
			this.#entries.set(key, createdEntry);
			entry = createdEntry;
		}

		if (entry.initPromise) {
			await entry.initPromise;
		}
		entry.lastActivityAt = Date.now();
		return entry;
	}

	/**
	 * 在现有热连接中查找持有指定 `acpSessionId` 的条目。
	 * @param {string} acpSessionId
	 */
	findEntryBySession(acpSessionId) {
		if (!acpSessionId) return undefined;
		for (const entry of this.#entries.values()) {
			if (!entry.client.closed && entry.liveSessions.has(acpSessionId)) {
				return entry;
			}
		}
		return undefined;
	}

	/**
	 * 标记某连接开始执行一次请求。
	 * @param {any} entry
	 * @param {string} [acpSessionId]
	 */
	retainSession(entry, acpSessionId) {
		if (!entry) return;
		entry.activeCount += 1;
		entry.lastActivityAt = Date.now();
		if (acpSessionId) entry.liveSessions.add(acpSessionId);
	}

	/**
	 * 释放一次请求占用；若连接已处于退休状态且计数归零，则销毁底层进程。
	 * @param {any} entry
	 */
	releaseSession(entry) {
		if (!entry) return;
		entry.activeCount = Math.max(0, entry.activeCount - 1);
		entry.lastActivityAt = Date.now();
		if (entry.retiring && entry.activeCount === 0) {
			this.#retiring.delete(entry);
			void entry.client.dispose().catch(() => {});
		}
	}

	/**
	 * 探测本机 `agy` 版本、订阅等级、可用模型及思考档位（优先复用热连接，缓存 5 分钟）。
	 * @param {{ binary?: string, extraArgs?: string[] }} [config]
	 * @param {{ forceRefresh?: boolean }} [options]
	 */
	async probe(config = {}, options = {}) {
		const { binary, key } = AcpConnectionPool.fingerprint(config);
		const now = Date.now();
		const cached = this.#probeCache.get(key);
		if (!options.forceRefresh && cached && now - cached.at < PROBE_CACHE_TTL_MS) {
			return cached.value;
		}

		if (!binary) {
			return {
				exists: false,
				binary: null,
				version: null,
				tier: null,
				defaultModel: null,
				availableModels: [],
				baseModels: [],
				thoughtLevels: [],
				error: "未找到 agy 可执行文件",
			};
		}

		let entry;
		let tempSessionId = null;
		try {
			entry = await this.acquire(config);
			this.retainSession(entry);
			const meta = await entry.client.newSession(homedir());
			tempSessionId = meta?.sessionId ?? null;
			const configOptions = Array.isArray(meta?.configOptions) ? meta.configOptions : [];
			const modelOpt = configOptions.find((o) => o?.id === "model");
			const thoughtOpt = configOptions.find((o) => o?.id === "thought_level");
			const result = {
				exists: true,
				binary,
				version: entry.client.agentInfo?.version ?? null,
				agentName: entry.client.agentInfo?.name ?? "Antigravity ACP Server",
				tier: meta?._meta?.antigravity?.tier ?? null,
				defaultModel: meta?.models?.currentModelId ?? modelOpt?.currentValue ?? null,
				availableModels: Array.isArray(meta?.models?.availableModels) ? meta.models.availableModels : [],
				baseModels: Array.isArray(modelOpt?.options) ? modelOpt.options : [],
				thoughtLevels: Array.isArray(thoughtOpt?.options) ? thoughtOpt.options : [],
				error: null,
			};
			this.#probeCache.set(key, { at: Date.now(), value: result });
			return result;
		} catch (err) {
			return {
				exists: false,
				binary,
				version: entry?.client?.agentInfo?.version ?? null,
				tier: null,
				defaultModel: null,
				availableModels: [],
				baseModels: [],
				thoughtLevels: [],
				error: String(err?.message ?? err),
			};
		} finally {
			if (tempSessionId && entry && !entry.client.closed) {
				await entry.client.closeSession(tempSessionId);
			}
			if (entry) this.releaseSession(entry);
		}
	}

	/**
	 * 清理缓存；将旧活跃连接标记为退休（或立即销毁空闲连接）。
	 * @param {boolean} [force=false]
	 */
	async clear({ force = false } = {}) {
		this.#probeCache.clear();
		const toDispose = [];
		for (const [key, entry] of this.#entries) {
			this.#entries.delete(key);
			if (force || entry.activeCount === 0) {
				toDispose.push(entry.client.dispose());
			} else {
				entry.retiring = true;
				this.#retiring.add(entry);
			}
		}
		if (force) {
			for (const entry of this.#retiring) {
				this.#retiring.delete(entry);
				toDispose.push(entry.client.dispose());
			}
		}
		await Promise.allSettled(toDispose);
	}

	/** 关闭池内全部连接并释放进程。 */
	async disposeAll() {
		await this.clear({ force: true });
	}

	#retireEntry(key, entry) {
		this.#entries.delete(key);
		entry.retiring = true;
		if (entry.activeCount === 0) {
			void entry.client.dispose().catch(() => {});
		} else {
			this.#retiring.add(entry);
		}
	}
}
