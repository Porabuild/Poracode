//! `MCP_APP_SANDBOX_HTML` from `src/shared/mcpAppSandbox.ts`, verbatim: a
//! constant here keeps formatters from rewriting what clients are served.

pub(super) const PAGE: &str = r##"<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>html,body,iframe{margin:0;width:100%;height:100%;border:0;display:block;overflow:hidden}</style></head><body><script>
(() => {
  if (parent === self) return;
  const parentOrigin = new URLSearchParams(location.hash.slice(1)).get('parent');
  if (!parentOrigin) return;
  const targetOrigin = parentOrigin === 'null' ? '*' : parentOrigin;
  let inner;
  addEventListener('message', event => {
    if (event.source === parent && event.origin === parentOrigin) {
      const message = event.data;
      if (message?.method === 'ui/notifications/sandbox-resource-ready') {
        if (inner || typeof message.params?.html !== 'string' || new TextEncoder().encode(message.params.html).length > {{MAX_INLINE_VISUAL_BYTES}}) return;
        inner = document.createElement('iframe');
        inner.setAttribute('sandbox', 'allow-scripts');
        inner.setAttribute('referrerpolicy', 'no-referrer');
        inner.srcdoc = message.params.html;
        document.body.append(inner);
      } else if (inner && (typeof message?.method !== 'string' || !message.method.startsWith('ui/notifications/sandbox-'))) {
        inner.contentWindow.postMessage(message, '*');
      }
    } else if (inner && event.source === inner.contentWindow && event.origin === 'null') {
      if (typeof event.data?.method !== 'string' || !event.data.method.startsWith('ui/notifications/sandbox-')) parent.postMessage(event.data, targetOrigin);
    }
  });
  parent.postMessage({jsonrpc:'2.0',method:'ui/notifications/sandbox-proxy-ready'}, targetOrigin);
})();
</script></body></html>"##;
