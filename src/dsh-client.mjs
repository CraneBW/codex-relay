import { createElement as h, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

export const inject = ['slots'];

async function readPanel(endpoint, payload, signal) {
  const url = new URL('api/codex-relay/board', document.baseURI);
  const response = await fetch(url, {
    method:'POST', headers:{ 'Content-Type':'application/json' },
    body:JSON.stringify({ endpoint, payload }), signal,
  });
  if (!response.ok) throw Error('任务面板请求失败（HTTP ' + response.status + '）。');
  return response.json();
}

function BoardDialog({ close }) {
  const dialog = useRef(null);
  const frame = useRef(null);
  const [html, setHtml] = useState('');
  const [error, setError] = useState('');
  useEffect(() => {
    const element = dialog.current;
    const pending = new Map();
    const page = new AbortController();
    void readPanel('page', {}, page.signal).then(result => {
      if (page.signal.aborted) return;
      if (result.ok) setHtml(result.value);
      else setError(result.error.message);
    }).catch(err => { if (!page.signal.aborted) setError(err.message); });
    function onMessage({ source, data }) {
      if (source !== frame.current?.contentWindow || data?.jsonrpc !== '2.0') return;
      const { id, method, params } = data;
      const reply = result => source.postMessage({ jsonrpc:'2.0', id, result }, '*');
      if (method === 'ui/initialize' && typeof id === 'number') {
        const dark = document.documentElement.dataset.theme === 'dark' ||
          (!document.documentElement.dataset.theme && matchMedia('(prefers-color-scheme: dark)').matches);
        reply({ protocolVersion:'2026-01-26', hostCapabilities:{}, hostContext:{ theme:dark ? 'dark' : 'light' } });
      } else if (method === 'tools/call' && typeof id === 'number' && params?.name === 'relay_board_changes') {
        if (pending.has(id)) return;
        const controller = new AbortController();
        pending.set(id, controller);
        const failed = text => ({ isError:true, content:[{ type:'text', text }] });
        void readPanel('board', params.arguments, controller.signal)
          .then(out => {
            if (!controller.signal.aborted) reply(out.ok ? { structuredContent:out.value } : failed(out.error.message));
          }).catch(error => {
            if (!controller.signal.aborted) reply(failed(error.message));
          }).finally(() => pending.delete(id));
      } else if (method === 'notifications/cancelled') {
        pending.get(params?.requestId)?.abort();
      }
    }
    window.addEventListener('message', onMessage);
    element.showModal();
    return () => {
      page.abort();
      window.removeEventListener('message', onMessage);
      for (const request of pending.values()) request.abort();
      element.close();
    };
  }, []);
  return createPortal(h('dialog', { ref:dialog, onClose:close, 'aria-label':'Codex 任务',
    style:{ width:'min(96vw, 1440px)', maxWidth:'none', height:'min(92dvh, 1000px)', padding:0,
      border:'1px solid GrayText', borderRadius:'12px', background:'Canvas', color:'CanvasText', overflow:'hidden' } },
    h('div', { style:{ display:'flex', alignItems:'center', justifyContent:'space-between',
      height:'40px', paddingInline:'16px', font:'inherit' } },
      h('strong', null, 'Codex 任务'),
      h('button', { type:'button', onClick:close, autoFocus:true }, '关闭')),
    html ? h('iframe', { ref:frame, srcDoc:html, title:'Codex 调度台', sandbox:'allow-scripts',
      style:{ display:'block', width:'100%', height:'calc(100% - 40px)', border:0 } }) : h('p', { role:'status', style:{ padding:'16px' } }, error || '正在加载任务面板…')
  ), document.body);
}

function BoardAction({ wide }) {
  const [open, setOpen] = useState(false);
  const sidebar = wide !== undefined;
  return h('div', { style:sidebar ? { width:'100%' } : undefined },
    h('button', {
      type:'button', 'aria-haspopup':'dialog', 'aria-label':'Codex 任务', title:'Codex 任务',
      onClick:() => setOpen(true),
      style:{ border:'1px solid currentColor', borderRadius:'6px', padding:'4px 6px', font:'inherit',
        cursor:'pointer', ...(sidebar ? { width:'100%', minHeight:'32px' } : {}) },
    }, wide === false ? 'Codex' : 'Codex 任务'),
    open && h(BoardDialog, { close:() => setOpen(false) }));
}

export function apply(ctx) {
  for (const slot of ['sidebar.footer.action', 'conversation.session.header.actions']) {
    ctx.slots.inject(slot, () => ctx.slots.register({ name:slot, id:'codex-relay-board', order:25 }, BoardAction));
  }
}
