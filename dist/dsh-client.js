window.__ModuleLoader__.load({ id:"codex-relay", factory(require) { const module = { exports:{} };
var __defProp = Object.defineProperty;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __hasOwnProp = Object.prototype.hasOwnProperty;
var __export = (target, all) => {
  for (var name in all)
    __defProp(target, name, { get: all[name], enumerable: true });
};
var __copyProps = (to, from, except, desc) => {
  if (from && typeof from === "object" || typeof from === "function") {
    for (let key of __getOwnPropNames(from))
      if (!__hasOwnProp.call(to, key) && key !== except)
        __defProp(to, key, { get: () => from[key], enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable });
  }
  return to;
};
var __toCommonJS = (mod) => __copyProps(__defProp({}, "__esModule", { value: true }), mod);

// src/dsh-client.mjs
var dsh_client_exports = {};
__export(dsh_client_exports, {
  apply: () => apply,
  inject: () => inject
});
module.exports = __toCommonJS(dsh_client_exports);
var import_react = require("react");
var import_react_dom = require("react-dom");
var inject = ["slots"];
async function readPanel(endpoint, payload, signal) {
  const url = new URL("api/codex-relay/board", document.baseURI);
  const response = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ endpoint, payload }),
    signal
  });
  if (!response.ok) throw Error("\u4EFB\u52A1\u9762\u677F\u8BF7\u6C42\u5931\u8D25\uFF08HTTP " + response.status + "\uFF09\u3002");
  return response.json();
}
function BoardDialog({ close }) {
  const dialog = (0, import_react.useRef)(null);
  const frame = (0, import_react.useRef)(null);
  const [html, setHtml] = (0, import_react.useState)("");
  const [error, setError] = (0, import_react.useState)("");
  (0, import_react.useEffect)(() => {
    const element = dialog.current;
    const pending = /* @__PURE__ */ new Map();
    const page = new AbortController();
    void readPanel("page", {}, page.signal).then((result) => {
      if (page.signal.aborted) return;
      if (result.ok) setHtml(result.value);
      else setError(result.error.message);
    }).catch((err) => {
      if (!page.signal.aborted) setError(err.message);
    });
    function onMessage({ source, data }) {
      if (source !== frame.current?.contentWindow || data?.jsonrpc !== "2.0") return;
      const { id, method, params } = data;
      const reply = (result) => source.postMessage({ jsonrpc: "2.0", id, result }, "*");
      if (method === "ui/initialize" && typeof id === "number") {
        const dark = document.documentElement.dataset.theme === "dark" || !document.documentElement.dataset.theme && matchMedia("(prefers-color-scheme: dark)").matches;
        reply({ protocolVersion: "2026-01-26", hostCapabilities: {}, hostContext: { theme: dark ? "dark" : "light" } });
      } else if (method === "tools/call" && typeof id === "number" && params?.name === "relay_board_changes") {
        if (pending.has(id)) return;
        const controller = new AbortController();
        pending.set(id, controller);
        const failed = (text) => ({ isError: true, content: [{ type: "text", text }] });
        void readPanel("board", params.arguments, controller.signal).then((out) => {
          if (!controller.signal.aborted) reply(out.ok ? { structuredContent: out.value } : failed(out.error.message));
        }).catch((error2) => {
          if (!controller.signal.aborted) reply(failed(error2.message));
        }).finally(() => pending.delete(id));
      } else if (method === "notifications/cancelled") {
        pending.get(params?.requestId)?.abort();
      }
    }
    window.addEventListener("message", onMessage);
    element.showModal();
    return () => {
      page.abort();
      window.removeEventListener("message", onMessage);
      for (const request of pending.values()) request.abort();
      element.close();
    };
  }, []);
  return (0, import_react_dom.createPortal)((0, import_react.createElement)(
    "dialog",
    {
      ref: dialog,
      onClose: close,
      "aria-label": "Codex \u4EFB\u52A1",
      style: {
        width: "min(96vw, 1440px)",
        maxWidth: "none",
        height: "min(92dvh, 1000px)",
        padding: 0,
        border: "1px solid GrayText",
        borderRadius: "12px",
        background: "Canvas",
        color: "CanvasText",
        overflow: "hidden"
      }
    },
    (0, import_react.createElement)(
      "div",
      { style: {
        display: "flex",
        alignItems: "center",
        justifyContent: "space-between",
        height: "40px",
        paddingInline: "16px",
        font: "inherit"
      } },
      (0, import_react.createElement)("strong", null, "Codex \u4EFB\u52A1"),
      (0, import_react.createElement)("button", { type: "button", onClick: close, autoFocus: true }, "\u5173\u95ED")
    ),
    html ? (0, import_react.createElement)("iframe", {
      ref: frame,
      srcDoc: html,
      title: "Codex \u8C03\u5EA6\u53F0",
      sandbox: "allow-scripts",
      style: { display: "block", width: "100%", height: "calc(100% - 40px)", border: 0 }
    }) : (0, import_react.createElement)("p", { role: "status", style: { padding: "16px" } }, error || "\u6B63\u5728\u52A0\u8F7D\u4EFB\u52A1\u9762\u677F\u2026")
  ), document.body);
}
function BoardAction({ wide }) {
  const [open, setOpen] = (0, import_react.useState)(false);
  const sidebar = wide !== void 0;
  return (0, import_react.createElement)(
    "div",
    { style: sidebar ? { width: "100%" } : void 0 },
    (0, import_react.createElement)("button", {
      type: "button",
      "aria-haspopup": "dialog",
      "aria-label": "Codex \u4EFB\u52A1",
      title: "Codex \u4EFB\u52A1",
      onClick: () => setOpen(true),
      style: {
        border: "1px solid currentColor",
        borderRadius: "6px",
        padding: "4px 6px",
        font: "inherit",
        cursor: "pointer",
        ...sidebar ? { width: "100%", minHeight: "32px" } : {}
      }
    }, wide === false ? "Codex" : "Codex \u4EFB\u52A1"),
    open && (0, import_react.createElement)(BoardDialog, { close: () => setOpen(false) })
  );
}
function apply(ctx) {
  for (const slot of ["sidebar.footer.action", "conversation.session.header.actions"]) {
    ctx.slots.inject(slot, () => ctx.slots.register({ name: slot, id: "codex-relay-board", order: 25 }, BoardAction));
  }
}
return module.exports; } });
