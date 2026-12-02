window.__ModuleLoader__.load({
	id: "@ander_kim/dsh-agy-acp",
	factory: (require) => {
		var module = { exports: {} };
		(function (module, exports) {
var __create = Object.create;
var __defProp = Object.defineProperty;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __getProtoOf = Object.getPrototypeOf;
var __hasOwnProp = Object.prototype.hasOwnProperty;
var __export = (target, all) => {
  for (var name2 in all)
    __defProp(target, name2, { get: all[name2], enumerable: true });
};
var __copyProps = (to, from, except, desc) => {
  if (from && typeof from === "object" || typeof from === "function") {
    for (let key of __getOwnPropNames(from))
      if (!__hasOwnProp.call(to, key) && key !== except)
        __defProp(to, key, { get: () => from[key], enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable });
  }
  return to;
};
var __toESM = (mod, isNodeMode, target) => (target = mod != null ? __create(__getProtoOf(mod)) : {}, __copyProps(
  isNodeMode || !mod || !mod.__esModule ? __defProp(target, "default", { value: mod, enumerable: true }) : target,
  mod
));
var __toCommonJS = (mod) => __copyProps(__defProp({}, "__esModule", { value: true }), mod);

var client_exports = {};
__export(client_exports, {
  apply: () => apply,
  inject: () => inject,
  name: () => name
});
module.exports = __toCommonJS(client_exports);
var import_react = __toESM(require("react"), 1);
var name = "agy-acp-client";
var inject = ["slots", "locale", "configForms", "connection"];
var ENTRY_ID = "subagent-agy-acp";
var LOCALE_NS = "settings.agyAcpSubagent";
var LOCALES = {
  zh: {
    meta: {
      title: "Antigravity 子代理",
      description: "通过官方 agy acp 协议将 Antigravity 集成为 DeepSeek Harness 原生可续话子代理。"
    },
    nav: "Antigravity 子代理"
  },
  en: {
    meta: {
      title: "Antigravity Subagent",
      description: "Integrate Antigravity via official agy acp protocol as a native continuable DSH subagent."
    },
    nav: "Antigravity Subagent"
  }
};
var EFFORT_OPTIONS = [
  ["auto", "auto — 跟随模型 / CLI 默认"],
  ["low", "low — Low（快速轻量）"],
  ["medium", "medium — Medium（均衡）"],
  ["high", "high — High（深度思考）"],
  ["xhigh", "xhigh — Extra High（极深思考）"]
];
var PERMISSION_OPTIONS = [
  ["bypass_permissions", "完全放行（--dangerously-skip-permissions）"],
  ["accept_edits", "允许读写与编辑（拒绝命令执行）"],
  ["plan", "规划只读模式（仅只读，拒绝编辑与执行）"],
  ["read_only", "严格只读（拒绝写入与执行）"]
];
var STYLE = `
.agy-acp-wrap { max-width: 640px; }
.agy-acp-card { border: 1px solid var(--dsw-alias-border-l2); border-radius: 12px; padding: 16px; margin-bottom: 14px; }
.agy-acp-head { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; margin-bottom: 10px; }
.agy-acp-badge { font-size: 12px; padding: 2px 8px; border-radius: 999px; border: 1px solid var(--dsw-alias-border-l2); background: var(--dsw-alias-bg-overlay); color: var(--dsw-alias-label-primary); }
.agy-acp-ok { color: #3f9d5a; font-size: 13px; }
.agy-acp-bad { color: #e5533c; font-size: 13px; }
.agy-acp-hint { color: var(--dsw-alias-label-primary); opacity: .6; font-size: 12px; line-height: 1.5; }
.agy-acp-mono { font-family: ui-monospace, Consolas, monospace; }
.agy-acp-field { display: flex; align-items: flex-start; gap: 10px; margin-bottom: 12px; min-height: 32px; }
.agy-acp-label { width: 138px; flex: none; padding-top: 6px; color: var(--dsw-alias-label-primary); opacity: .78; font-size: 13px; }
.agy-acp-col { flex: 1; min-width: 0; }
.agy-acp-control { height: 32px; padding: 0 10px; border-radius: 8px; box-sizing: border-box; border: 1px solid var(--dsw-alias-border-l2); background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-primary); font-size: 13px; outline: none; transition: border-color .15s, box-shadow .15s; }
.agy-acp-control:hover { border-color: var(--dsw-alias-border-l3); }
.agy-acp-control:focus { border-color: var(--dsw-alias-brand-primary); box-shadow: 0 0 0 2px color-mix(in srgb, var(--dsw-alias-brand-primary) 14%, transparent); }
.agy-acp-control:disabled { opacity: .45; cursor: not-allowed; background: var(--dsw-alias-bg-overlay); }
.agy-acp-select { width: 100%; max-width: 360px; }
.agy-acp-number { width: 120px; }
.agy-acp-path { width: 100%; max-width: 380px; }
.agy-acp-btn { height: 30px; padding: 0 12px; border-radius: 8px; border: 1px solid var(--dsw-alias-border-l2); background: transparent; color: var(--dsw-alias-label-primary); font-size: 13px; cursor: pointer; white-space: nowrap; }
.agy-acp-btn:hover:not(:disabled) { background: var(--dsw-alias-bg-overlay); border-color: var(--dsw-alias-border-l3); }
.agy-acp-btn:disabled { opacity: .45; cursor: not-allowed; }
.agy-acp-list-row { display: flex; align-items: center; gap: 6px; padding: 3px 0; }
.agy-acp-list-name { flex: 1; font-size: 13px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.agy-acp-icon-btn { width: 26px; height: 26px; border-radius: 6px; border: 1px solid var(--dsw-alias-border-l2); background: transparent; color: var(--dsw-alias-label-primary); cursor: pointer; font-size: 12px; line-height: 1; }
.agy-acp-icon-btn:hover:not(:disabled) { background: var(--dsw-alias-bg-overlay); }
.agy-acp-icon-btn:disabled { opacity: .3; cursor: not-allowed; }
.agy-acp-summary { cursor: pointer; font-size: 13px; font-weight: 600; color: var(--dsw-alias-label-primary); user-select: none; }
`;
var h = import_react.default.createElement;
function callRpc(connection, endpoint, payload = {}, timeout = 45e3) {
  return connection.rpc.call("/api", `agy-acp/${endpoint}`, payload, AbortSignal.timeout(timeout)).then((result) => {
    if (!result?.ok) throw new Error(result?.error?.message ?? "请求失败");
    return result.value;
  });
}
function AgySettingsSection({ form, connection }) {
  const subscribe = import_react.default.useCallback((cb) => form.subscribe(cb), [form]);
  const getSnapshot = import_react.default.useCallback(() => form.getSnapshot(), [form]);
  const snapshot = import_react.default.useSyncExternalStore(subscribe, getSnapshot);
  const [probe, setProbe] = import_react.default.useState({ status: "loading", value: null, error: "" });
  const [brokerStatus, setBrokerStatus] = import_react.default.useState(null);
  const [saving, setSaving] = import_react.default.useState(false);
  const [saveMsg, setSaveMsg] = import_react.default.useState("");
  const [restarting, setRestarting] = import_react.default.useState(false);
  const [drafts, setDrafts] = import_react.default.useState({});
  const loadStatus = import_react.default.useCallback(
    async (forceRefresh = false) => {
      if (!connection) return;
      setProbe((prev) => ({ ...prev, status: "loading", error: "" }));
      try {
        const [probeVal, statusVal] = await Promise.all([
          callRpc(connection, forceRefresh ? "refresh" : "probe", {}),
          callRpc(connection, "broker-status", {})
        ]);
        setProbe({ status: "ready", value: probeVal, error: "" });
        setBrokerStatus(statusVal);
      } catch (err) {
        setProbe({ status: "error", value: null, error: String(err?.message ?? err) });
      }
    },
    [connection]
  );
  import_react.default.useEffect(() => {
    void loadStatus(false);
  }, [loadStatus]);
  if (snapshot.status === "loading") {
    return h("div", { className: "agy-acp-hint" }, "加载配置中…");
  }
  if (snapshot.status === "unavailable") {
    return h("div", { className: "agy-acp-bad" }, "dsh-agy-acp 配置未挂载（请检查 profile bundles）。");
  }
  const cfg = snapshot.value ?? {};
  const currentModel = typeof cfg.model === "string" ? cfg.model : "";
  const currentEffort = typeof cfg.reasoningEffort === "string" ? cfg.reasoningEffort : "auto";
  const currentPermission = typeof cfg.permissionMode === "string" ? cfg.permissionMode : "bypass_permissions";
  const fallbackModels = Array.isArray(cfg.fallbackModels) ? cfg.fallbackModels : [];
  const saveField = (key, value) => {
    setSaving(true);
    setSaveMsg("");
    return form.set(key, value).then((ok) => {
      if (!ok) setSaveMsg("保存被拒绝");
    }).catch((err) => setSaveMsg(`保存失败: ${String(err?.message ?? err).slice(0, 120)}`)).finally(() => setSaving(false));
  };
  const draftProps = (key, currentValue, commit) => ({
    value: drafts[key] ?? (currentValue ?? ""),
    onChange: (event) => setDrafts((cur) => ({ ...cur, [key]: event.target.value })),
    onBlur: () => {
      if (drafts[key] === void 0) return;
      const raw = drafts[key];
      setDrafts((cur) => {
        const next = { ...cur };
        delete next[key];
        return next;
      });
      commit(raw);
    },
    onKeyDown: (event) => {
      if (event.key === "Enter") event.currentTarget.blur();
    }
  });
  const commitNumber = (key, min, max, fallback) => (raw) => {
    const trimmed = String(raw).trim();
    if (trimmed === "") {
      void saveField(key, fallback);
      return;
    }
    const num = Number(trimmed);
    if (!Number.isFinite(num) || num < min || max !== void 0 && num > max) return;
    void saveField(key, Math.floor(num));
  };
  const handleRestartBroker = async () => {
    if (!connection || restarting) return;
    setRestarting(true);
    setSaveMsg("");
    try {
      const res = await callRpc(connection, "broker-restart", { force: false });
      if (res?.restarted === false) {
        setSaveMsg(res.message || "当前有运行中的任务，暂未重置连接池");
      } else {
        setSaveMsg("连接池已重置");
      }
      const statusVal = await callRpc(connection, "broker-status", {});
      setBrokerStatus(statusVal);
    } catch (err) {
      setSaveMsg(`重启失败: ${String(err?.message ?? err)}`);
    } finally {
      setRestarting(false);
    }
  };
  const info = probe.value;
  const availableModels = Array.isArray(info?.availableModels) ? info.availableModels : [];
  const baseModels = Array.isArray(info?.baseModels) ? info.baseModels : [];
  const modelOptions = [];
  const seenModelIds = /* @__PURE__ */ new Set();
  for (const m of availableModels) {
    if (m?.modelId && !seenModelIds.has(m.modelId)) {
      seenModelIds.add(m.modelId);
      modelOptions.push({ id: m.modelId, label: m.name ? `${m.name} (${m.modelId})` : m.modelId });
    }
  }
  for (const m of baseModels) {
    if (m?.value && !seenModelIds.has(m.value)) {
      seenModelIds.add(m.value);
      modelOptions.push({ id: m.value, label: `${m.name || m.value} — 基座模型 (${m.value})` });
    }
  }
  if (currentModel && !seenModelIds.has(currentModel)) {
    modelOptions.unshift({ id: currentModel, label: `${currentModel}（当前配置）` });
  }
  const moveFallback = (index, delta) => {
    const target = index + delta;
    if (target < 0 || target >= fallbackModels.length) return;
    const next = [...fallbackModels];
    [next[index], next[target]] = [next[target], next[index]];
    void saveField("fallbackModels", next);
  };
  return h(
    "div",
    { className: "agy-acp-wrap" },
    h("h2", { style: { marginTop: 0 } }, "Antigravity 子代理 (ACP)"),
    h(
      "p",
      { className: "agy-acp-hint", style: { marginBottom: 14, fontSize: 13 } },
      "通过官方 agy acp 协议集成为 DSH 原生可续话子代理，复用原生子代理血缘栏、对话页与多轮追问；主会话模型列表不会暴露 agy-acp，防止误用。"
    ),
    // 1. 顶部状态栏
    h(
      "section",
      { className: "agy-acp-card" },
      h(
        "div",
        { className: "agy-acp-head" },
        h("strong", { style: { fontSize: 14 } }, "运行状态"),
        probe.status === "loading" && h("span", { className: "agy-acp-hint" }, "探测中…"),
        probe.status === "error" && h("span", { className: "agy-acp-bad" }, `探测失败: ${probe.error}`),
        probe.status === "ready" && (info?.exists ? h("span", { className: "agy-acp-ok" }, `已安装 · v${info.version ?? "?"}`) : h("span", { className: "agy-acp-bad" }, info?.error || "未找到 agy CLI")),
        info?.tier?.name && h("span", { className: "agy-acp-badge" }, info.tier.name),
        saving && h("span", { className: "agy-acp-hint", style: { color: "var(--dsw-alias-brand-primary)" } }, "保存中…"),
        saveMsg && h("span", { className: "agy-acp-hint" }, saveMsg),
        h(
          "div",
          { style: { marginLeft: "auto", display: "flex", gap: 6 } },
          h("button", {
            type: "button",
            className: "agy-acp-btn",
            disabled: probe.status === "loading",
            onClick: () => void loadStatus(true)
          }, "刷新模型"),
          h("button", {
            type: "button",
            className: "agy-acp-btn",
            disabled: restarting,
            onClick: () => void handleRestartBroker()
          }, restarting ? "重置中…" : "重启连接池")
        )
      ),
      h(
        "div",
        { className: "agy-acp-hint agy-acp-mono", style: { marginBottom: 4, wordBreak: "break-all" } },
        `CLI 路径: ${info?.binary ?? brokerStatus?.resolvedBinary ?? "未解析"}`
      ),
      h(
        "div",
        { className: "agy-acp-hint" },
        brokerStatus?.running ? `Broker 运行中 · PID ${brokerStatus.pid} · 活跃任务 ${brokerStatus.activeRuns ?? 0} · 热连接 ${brokerStatus.poolSize ?? 0}` : "Broker 待机中（首次调用 agy 或刷新探测时自动后台拉起）"
      )
    ),
    // 2. 核心设置（默认模型 / 思考强度 / 备用回退模型）
    h(
      "section",
      { className: "agy-acp-card" },
      h(
        "div",
        { className: "agy-acp-field" },
        h("span", { className: "agy-acp-label" }, "默认模型"),
        h(
          "div",
          { className: "agy-acp-col" },
          h(
            "select",
            {
              className: "agy-acp-control agy-acp-select",
              value: currentModel,
              onChange: (event) => void saveField("model", event.target.value)
            },
            h("option", { value: "" }, `跟随 agy CLI 默认模型（空${info?.defaultModel ? ` · 当前: ${info.defaultModel}` : ""}）`),
            modelOptions.map((opt) => h("option", { key: opt.id, value: opt.id }, opt.label))
          )
        )
      ),
      h(
        "div",
        { className: "agy-acp-field" },
        h("span", { className: "agy-acp-label" }, "思考强度"),
        h(
          "div",
          { className: "agy-acp-col" },
          h(
            "select",
            {
              className: "agy-acp-control agy-acp-select",
              value: currentEffort,
              onChange: (event) => void saveField("reasoningEffort", event.target.value)
            },
            EFFORT_OPTIONS.map(([val, label]) => h("option", { key: val, value: val }, label))
          ),
          h(
            "div",
            { className: "agy-acp-hint", style: { marginTop: 6 } },
            "当选择带思考后缀的复合模型（如 gemini-4-neon-high）且思考强度不为 auto 时，将以此处思考强度为准动态覆盖 thought_level。"
          )
        )
      ),
      h(
        "div",
        { className: "agy-acp-field", style: { marginBottom: 0 } },
        h("span", { className: "agy-acp-label" }, "备用回退模型"),
        h(
          "div",
          { className: "agy-acp-col" },
          fallbackModels.length === 0 && h(
            "div",
            { className: "agy-acp-hint", style: { marginBottom: 6 } },
            "未配置备用模型（留空则不回退；仅首轮新建会话时按顺序自动切换）"
          ),
          fallbackModels.map(
            (modelId, idx) => h(
              "div",
              { key: `${modelId}:${idx}`, className: "agy-acp-list-row" },
              h("span", { className: "agy-acp-list-name" }, `${idx + 1}. ${modelId}`),
              h("button", {
                type: "button",
                className: "agy-acp-icon-btn",
                disabled: idx === 0,
                title: "上移",
                onClick: () => moveFallback(idx, -1)
              }, "↑"),
              h("button", {
                type: "button",
                className: "agy-acp-icon-btn",
                disabled: idx === fallbackModels.length - 1,
                title: "下移",
                onClick: () => moveFallback(idx, 1)
              }, "↓"),
              h("button", {
                type: "button",
                className: "agy-acp-icon-btn",
                title: "移除",
                onClick: () => void saveField("fallbackModels", fallbackModels.filter((_, i) => i !== idx))
              }, "✕")
            )
          ),
          h(
            "select",
            {
              className: "agy-acp-control agy-acp-select",
              style: { marginTop: 4 },
              value: "",
              onChange: (event) => {
                const picked = event.target.value;
                event.target.value = "";
                if (picked && !fallbackModels.includes(picked)) {
                  void saveField("fallbackModels", [...fallbackModels, picked]);
                }
              }
            },
            h("option", { value: "" }, "+ 添加备用回退模型…"),
            modelOptions.filter((opt) => opt.id !== currentModel && !fallbackModels.includes(opt.id)).map((opt) => h("option", { key: opt.id, value: opt.id }, opt.label))
          )
        )
      )
    ),
    // 3. 折叠高级选项
    h(
      "section",
      { className: "agy-acp-card" },
      h(
        "details",
        null,
        h("summary", { className: "agy-acp-summary" }, "高级选项（并发 / 超时 / Broker 空闲回收 / 自定义路径）"),
        h(
          "div",
          { style: { marginTop: 14 } },
          h(
            "div",
            { className: "agy-acp-field" },
            h("span", { className: "agy-acp-label" }, "权限模式"),
            h(
              "div",
              { className: "agy-acp-col" },
              h(
                "select",
                {
                  className: "agy-acp-control agy-acp-select",
                  value: currentPermission,
                  onChange: (event) => void saveField("permissionMode", event.target.value)
                },
                PERMISSION_OPTIONS.map(([val, label]) => h("option", { key: val, value: val }, label))
              ),
              h(
                "div",
                { className: "agy-acp-hint", style: { marginTop: 6 } },
                "当父会话处于只读沙箱（read-only）或 Plan 模式时，子代理会自动收紧权限，绝不越权执行。"
              )
            )
          ),
          h(
            "div",
            { className: "agy-acp-field" },
            h("span", { className: "agy-acp-label" }, "并发上限"),
            h(
              "div",
              { className: "agy-acp-col" },
              h("input", {
                className: "agy-acp-control agy-acp-number",
                type: "number",
                min: 1,
                max: 8,
                ...draftProps("maxConcurrency", cfg.maxConcurrency ?? 2, commitNumber("maxConcurrency", 1, 8, 2))
              }),
              h("span", { className: "agy-acp-hint", style: { marginLeft: 8 } }, "默认 2（1–8），由 Broker 统一排队")
            )
          ),
          h(
            "div",
            { className: "agy-acp-field" },
            h("span", { className: "agy-acp-label" }, "首输出等待秒数"),
            h(
              "div",
              { className: "agy-acp-col" },
              h("input", {
                className: "agy-acp-control agy-acp-number",
                type: "number",
                min: 0,
                ...draftProps("stallTimeoutSeconds", cfg.stallTimeoutSeconds ?? 90, commitNumber("stallTimeoutSeconds", 0, void 0, 90))
              }),
              h("span", { className: "agy-acp-hint", style: { marginLeft: 8 } }, "默认 90 秒（0 关闭），超时触发模型回退")
            )
          ),
          h(
            "div",
            { className: "agy-acp-field" },
            h("span", { className: "agy-acp-label" }, "单轮超时秒数"),
            h(
              "div",
              { className: "agy-acp-col" },
              h("input", {
                className: "agy-acp-control agy-acp-number",
                type: "number",
                min: 0,
                ...draftProps("turnTimeoutSeconds", cfg.turnTimeoutSeconds ?? 0, commitNumber("turnTimeoutSeconds", 0, void 0, 0))
              }),
              h("span", { className: "agy-acp-hint", style: { marginLeft: 8 } }, "默认 0（不限）")
            )
          ),
          h(
            "div",
            { className: "agy-acp-field" },
            h("span", { className: "agy-acp-label" }, "Broker 空闲回收"),
            h(
              "div",
              { className: "agy-acp-col" },
              h("input", {
                className: "agy-acp-control agy-acp-number",
                type: "number",
                min: 1,
                max: 240,
                ...draftProps("idleShutdownMinutes", cfg.idleShutdownMinutes ?? 15, commitNumber("idleShutdownMinutes", 1, 240, 15))
              }),
              h("span", { className: "agy-acp-hint", style: { marginLeft: 8 } }, "分钟（默认 15），无任务后自动优雅退出")
            )
          ),
          h(
            "div",
            { className: "agy-acp-field", style: { marginBottom: 0 } },
            h("span", { className: "agy-acp-label" }, "自定义 agy 路径"),
            h(
              "div",
              { className: "agy-acp-col" },
              h("input", {
                className: "agy-acp-control agy-acp-path agy-acp-mono",
                type: "text",
                placeholder: "留空自动探测（自动查找 PATH 与常见安装目录）",
                ...draftProps("binary", cfg.binary ?? "", (raw) => void saveField("binary", String(raw).trim()))
              })
            )
          )
        )
      )
    )
  );
}
function apply(ctx) {
  const form = ctx.configForms.get(ENTRY_ID);
  ctx.effect(() => ctx.locale.register(LOCALE_NS, LOCALES), "dsh-agy-acp: locale");
  ctx.effect(() => {
    const tag = document.createElement("style");
    tag.dataset.plugin = "dsh-agy-acp";
    tag.textContent = STYLE;
    document.head.append(tag);
    return () => tag.remove();
  }, "dsh-agy-acp: style");
  ctx.slots.inject(
    "settings.section",
    () => ctx.slots.register(
      {
        name: "settings.section",
        id: "agy-acp-subagent",
        order: 16,
        locale: LOCALE_NS,
        label: () => "Antigravity 子代理",
        inject: () => ({ form, connection: ctx.get("connection") })
      },
      AgySettingsSection
    )
  );
}
		})(module, module.exports);
		return module.exports;
	},
});
