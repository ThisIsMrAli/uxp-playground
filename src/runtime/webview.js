function initializeWebview(config) {
  const channel = new MessageChannel();
  const port = channel.port1;
  const send = (type, data) => port.postMessage({ type, data });
  const parentWindow = window.parent;
  parentWindow.postMessage({ webviewToken: config.token }, '*', [channel.port2]);
  if (config.bridge) {
    window.uxpHost = { postMessage: (data) => send('message', JSON.parse(JSON.stringify(data))) };
    port.onmessage = ({ data: { data, origin } }) => {
      const event = new MessageEvent('message', { data, origin });
      Object.defineProperty(event, 'source', { value: window.uxpHost });
      window.dispatchEvent(event);
    };
  }
  // Opaque frames cannot access browser storage. Give local apps session-scoped storage.
  for (const name of ['localStorage', 'sessionStorage']) {
    try { if (window[name]) continue; } catch { /* opaque origin */ }
    const values = new Map();
    Object.defineProperty(window, name, {
      configurable: true,
      value: {
        get length() { return values.size; },
        getItem: (key) => values.get(String(key)) ?? null,
        setItem: (key, value) => values.set(String(key), String(value)),
        removeItem: (key) => values.delete(String(key)),
        clear: () => values.clear(),
        key: (index) => [...values.keys()][index] ?? null
      }
    });
  }

  window.addEventListener('load', () => send('ready'), { once: true });
  window.addEventListener('error', (event) => {
    if (event.message) send('error', event.message);
    else if (event.target?.localName === 'script' || event.target?.localName === 'link') {
      send('error', 'Unable to load a WebView ' + event.target.localName + ' resource.');
    }
  }, true);
  window.addEventListener('unhandledrejection', (event) => send('error', String(event.reason)));

  function resolve(ref) {
    try {
      const url = new URL(ref.replace(/^plugin:(?=\/)/i, ''), config.base);
      if (url.origin !== 'https://uxp-plugin.invalid') return null;
      const path = decodeURIComponent(url.pathname.slice(1));
      const appPath = config.folder + path;
      const asset = (ref.startsWith('/') && Object.hasOwn(config.assets, appPath)) ? config.assets[appPath] : config.assets[path];
      return typeof asset === 'string' ? asset + url.hash : null;
    } catch {
      return null;
    }
  }

  const assetAttributes = ['src', 'poster', 'href'];
  function rewrite(element) {
    for (const attribute of assetAttributes) {
      const ref = element.getAttribute(attribute);
      if (!ref || attribute === 'href' && !element.matches('link, svg use')) continue;
      const destination = resolve(ref);
      if (destination) element.setAttribute(attribute, destination);
    }
  }
  const media = 'img[src], video[src], video[poster], audio[src], source[src], svg use[href]';
  new MutationObserver((changes) => {
    for (const change of changes) {
      if (change.type === 'attributes' && change.target.matches(media)) rewrite(change.target);
      for (const element of change.addedNodes) {
        if (element.nodeType !== 1) continue;
        if (element.matches(media)) rewrite(element);
        element.querySelectorAll(media).forEach(rewrite);
      }
    }
  }).observe(document, { subtree: true, childList: true, attributes: true, attributeFilter: assetAttributes });

  const nativeFetch = window.fetch.bind(window);
  window.fetch = (input, options) => {
    const ref = input instanceof Request ? input.url : String(input);
    const asset = resolve(ref);
    return nativeFetch(asset || input, options);
  };
}
