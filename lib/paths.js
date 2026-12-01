import { createHash } from "node:crypto";
import { accessSync, constants as fsConstants, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";

const IS_WIN = process.platform === "win32";

/**
 * 解析 DSH 数据根目录，优先读取环境变量 `DSH_HOME`。
 * @returns {string}
 */
export function dshHome() {
	return process.env.DSH_HOME || join(homedir(), ".dsh");
}

/**
 * 插件专属持久化存储目录（存放 IPC 地址、PID、状态文件与 Broker 日志）。
 * @returns {string}
 */
export function storageDir() {
	return join(dshHome(), "storages", "dsh-agy-acp");
}

/**
 * 判断 IPC 地址是否为 Windows Named Pipe。
 * @param {string} targetPath
 * @returns {boolean}
 */
export function isNamedPipePath(targetPath) {
	return IS_WIN && typeof targetPath === "string" && targetPath.startsWith("\\\\.\\pipe\\");
}

/**
 * Broker IPC 通信端点：
 * - macOS / Linux：使用 `storageDir()/broker.sock`（Unix Domain Socket）；
 * - Windows：使用按 `storageDir()` 哈希隔离的 Named Pipe（`\\.\pipe\dsh-agy-acp-<hash>`）。
 * @returns {string}
 */
export function socketPath() {
	const dir = storageDir();
	if (IS_WIN) {
		const hash = createHash("sha256").update(dir).digest("hex").slice(0, 12);
		return `\\\\.\\pipe\\dsh-agy-acp-${hash}`;
	}
	return join(dir, "broker.sock");
}

/**
 * Broker PID 文件路径。
 * @returns {string}
 */
export function pidPath() {
	return join(storageDir(), "broker.pid");
}

/**
 * Broker 持久化状态文件路径（会话映射与近期运行记录）。
 * @returns {string}
 */
export function statePath() {
	return join(storageDir(), "state.json");
}

/**
 * Broker 逐次运行的事件日志目录（每个 run 一个 `.jsonl` 文件）。
 * @returns {string}
 */
export function eventsDir() {
	return join(storageDir(), "events");
}

/**
 * 指定 `runId` 的事件持久化文件路径（过滤非安全文件名字符）。
 * @param {string} runId
 * @returns {string}
 */
export function runEventsPath(runId) {
	const safe = String(runId || "unknown").replace(/[^a-zA-Z0-9._-]/g, "_");
	return join(eventsDir(), `${safe}.jsonl`);
}

/**
 * Broker 守护进程标准输出/错误日志文件路径。
 * @returns {string}
 */
export function brokerLogPath() {
	return join(storageDir(), "broker.log");
}

/**
 * 判断候选路径是否为可用的常规文件（POSIX 额外校验可执行权限位）。
 * @param {string} filePath
 * @returns {boolean}
 */
export function isExecutable(filePath) {
	if (!filePath) return false;
	try {
		const stat = statSync(filePath);
		if (!stat.isFile()) return false;
		if (!IS_WIN) {
			accessSync(filePath, fsConstants.X_OK);
		}
		return true;
	} catch {
		return false;
	}
}

/**
 * 获取 Windows `PATHEXT` 允许的可执行扩展名列表。
 * @returns {string[]}
 */
function windowsPathExts() {
	const allowed = [".com", ".exe", ".bat", ".cmd"];
	const fromEnv = (process.env.PATHEXT ?? "")
		.split(";")
		.map((ext) => ext.trim().toLowerCase())
		.filter((ext) => allowed.includes(ext));
	return fromEnv.length > 0 ? fromEnv : [".exe", ".cmd", ".bat", ".com"];
}

/**
 * 在当前 `PATH` 中按命令名查找可执行文件（Windows 自动按 `PATHEXT` 补全扩展名）。
 * @param {string} commandName
 * @returns {string | undefined}
 */
function resolveFromPath(commandName) {
	const rawPath = process.env.PATH ?? "";
	const dirs = rawPath
		.split(delimiter)
		.map((entry) => entry.trim().replace(/^"(.*)"$/, "$1"))
		.filter(Boolean);
	const exts = IS_WIN ? windowsPathExts() : [""];

	for (const dir of dirs) {
		const variants = !IS_WIN
			? [commandName]
			: exts.some((ext) => commandName.toLowerCase().endsWith(ext))
				? [commandName]
				: exts.map((ext) => `${commandName}${ext}`);
		for (const variant of variants) {
			const candidate = join(dir, variant);
			if (isExecutable(candidate)) return candidate;
		}
	}
	return undefined;
}

/**
 * 探测本机 `agy` 可执行文件路径（跨平台支持 macOS / Linux / Windows）：
 * 1. 若用户显式配置了路径：含路径分隔符或 Windows 盘符直接返回，否则按 `PATH` 解析；
 * 2. macOS / Linux：优先检测代理包装器路径（`/opt/homebrew/bin/agy`、`/usr/local/bin/agy`），
 *    避免从桌面 Dock/GUI 启动时因缺少终端代理环境变量导致联网失败；
 * 3. 扫描 `PATH`（Windows 按 `PATHEXT` 依次匹配 `.exe` / `.cmd` / `.bat`）；
 * 4. 兜底检查各平台常见用户安装目录。
 *
 * @param {string} [explicit]
 * @returns {string | undefined}
 */
export function resolveAgyBinary(explicit) {
	const trimmed = typeof explicit === "string" ? explicit.trim() : "";
	if (trimmed) {
		if (/[\\/]/.test(trimmed) || (IS_WIN && /^[A-Za-z]:/.test(trimmed))) {
			return trimmed;
		}
		return resolveFromPath(trimmed) ?? trimmed;
	}

	if (!IS_WIN) {
		const preferredWrappers = ["/opt/homebrew/bin/agy", "/usr/local/bin/agy"];
		for (const candidate of preferredWrappers) {
			if (isExecutable(candidate)) return candidate;
		}
	}

	const fromPath = resolveFromPath("agy");
	if (fromPath) return fromPath;

	if (IS_WIN) {
		const localAppData = process.env.LOCALAPPDATA || join(homedir(), "AppData", "Local");
		const programFiles = process.env.ProgramFiles || "C:\\Program Files";
		const winCandidates = [
			join(localAppData, "Programs", "Antigravity", "resources", "app", "bin", "agy.cmd"),
			join(localAppData, "Programs", "Antigravity", "bin", "agy.cmd"),
			join(localAppData, "Programs", "Antigravity", "agy.exe"),
			join(programFiles, "Antigravity", "resources", "app", "bin", "agy.cmd"),
			join(programFiles, "Antigravity", "bin", "agy.cmd"),
			join(programFiles, "Antigravity", "agy.exe"),
			join(homedir(), ".local", "bin", "agy.exe"),
			join(homedir(), ".local", "bin", "agy.cmd"),
		];
		for (const candidate of winCandidates) {
			if (isExecutable(candidate)) return candidate;
		}
		return undefined;
	}

	const posixFallbacks = [
		join(homedir(), ".local", "bin", "agy"),
		join(homedir(), ".antigravity", "bin", "agy"),
	];
	for (const candidate of posixFallbacks) {
		if (isExecutable(candidate)) return candidate;
	}

	return undefined;
}
