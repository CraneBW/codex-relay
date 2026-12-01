const protocolVersion = '2026-01-26';
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);

export class App {
  #parent;
  #connection;
  #ready = false;
  #id = 0;
  #pending = new Map();
  #capabilities;
  #context;
  #resize;

  constructor(appInfo, appCapabilities = {}) {
    this.appInfo = appInfo;
    this.appCapabilities = appCapabilities;
  }

  connect(options) {
    return this.#connection ??= this.#initialize(options);
  }

  async #initialize(options) {
    this.#parent = window.parent;
    window.addEventListener('message', this.#receive);
    try {
      const result = await this.#request('ui/initialize', {
        protocolVersion, appInfo:this.appInfo, appCapabilities:this.appCapabilities,
      }, options);
      if (result?.protocolVersion !== protocolVersion || !record(result.hostCapabilities)) {
        throw Error('宿主返回了不兼容的 MCP Apps 握手。');
      }
      this.#capabilities = result.hostCapabilities;
      this.#context = result.hostContext;
      this.#ready = true;
      this.#send({ method:'ui/notifications/initialized' });
      if (typeof ResizeObserver !== 'undefined') {
        this.#resize = new ResizeObserver(([entry]) => {
          const { width, height } = entry.contentRect;
          this.#send({ method:'ui/notifications/size-changed', params:{ width:Math.ceil(width), height:Math.ceil(height) } });
        });
        this.#resize.observe(document.documentElement);
      }
    } catch (error) {
      this.#close();
      throw error;
    }
  }

  getHostCapabilities() { return this.#capabilities; }
  getHostContext() { return this.#context; }
  callServerTool(params, options) { return this.#ready ? this.#request('tools/call', params, options) : this.#unavailable(); }
  openLink(params, options) { return this.#ready ? this.#request('ui/open-link', params, options) : this.#unavailable(); }
  #unavailable() { return Promise.reject(Error('任务面板尚未连接到宿主。')); }

  #send(payload) {
    // Sandboxed hosts can have an opaque origin. Incoming messages are bound to the parent WindowProxy.
    this.#parent.postMessage({ jsonrpc:'2.0', ...payload }, '*');
  }

  #request(method, params, { signal, timeout = 60000 } = {}) {
    if (signal?.aborted) return Promise.reject(signal.reason);
    const id = this.#id++;
    return new Promise((resolve, reject) => {
      const settle = (complete, value) => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', abort);
        this.#pending.delete(id);
        complete(value);
      };
      const cancel = error => {
        settle(reject, error);
        this.#send({ method:'notifications/cancelled', params:{ requestId:id, reason:String(error?.message ?? error) } });
      };
      const abort = () => cancel(signal.reason);
      const timer = setTimeout(() => cancel(new DOMException('宿主请求超时。', 'TimeoutError')), timeout);
      signal?.addEventListener('abort', abort, { once:true });
      this.#pending.set(id, { resolve:value => settle(resolve, value), reject:error => settle(reject, error) });
      try { this.#send({ id, method, params }); }
      catch (error) { settle(reject, error); }
    });
  }

  #receive = ({ source, data }) => {
    if (source !== this.#parent || !record(data) || data.jsonrpc !== '2.0') return;
    const { id, method, params, result, error } = data;
    if (Object.hasOwn(data, 'method')) {
      if (!this.#ready || typeof method !== 'string' || Object.hasOwn(data, 'result') || Object.hasOwn(data, 'error') ||
          (params !== undefined && !record(params))) return;
      if (Object.hasOwn(data, 'id')) {
        if (typeof id !== 'string' && !Number.isFinite(id)) return;
        if (method === 'ping' || method === 'ui/resource-teardown') this.#send({ id, result:{} });
        else this.#send({ id, error:{ code:-32601, message:'Method not found' } });
        if (method === 'ui/resource-teardown') this.#close();
      } else if (method === 'ui/notifications/tool-result' && params) this.ontoolresult?.(params);
      else if (method === 'ui/notifications/host-context-changed' && params) {
        this.#context = { ...this.#context, ...params };
        this.onhostcontextchanged?.(params);
      }
      return;
    }
    const pending = this.#pending.get(id);
    if (!pending || Object.hasOwn(data, 'result') === Object.hasOwn(data, 'error')) return;
    if (!Object.hasOwn(data, 'error')) pending.resolve(result);
    else if (record(error) && Number.isInteger(error.code) && typeof error.message === 'string') {
      pending.reject(Object.assign(Error(error.message), { code:error.code, data:error.data }));
    }
  };

  #close() {
    if (this.#ready) this.onteardown?.();
    this.#ready = false;
    this.#connection = undefined;
    this.#resize?.disconnect();
    window.removeEventListener('message', this.#receive);
    for (const pending of this.#pending.values()) pending.reject(new DOMException('宿主连接已关闭。', 'AbortError'));
  }
}

export function applyDocumentTheme(theme) {
  if (theme !== 'light' && theme !== 'dark') return;
  const root = document.documentElement;
  root.setAttribute('data-theme', theme);
  root.style.colorScheme = theme;
}

export function applyHostStyleVariables(variables, element = document.documentElement) {
  for (const [name, value] of Object.entries(variables)) {
    if (name.startsWith('--') && typeof value === 'string') element.style.setProperty(name, value);
  }
}
