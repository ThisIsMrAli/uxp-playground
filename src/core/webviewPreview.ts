import { ImportType, initSync, parse } from 'es-module-lexer';
import setupSource from '../runtime/webview.js?raw';
import { isBinaryContent } from './files';

const projectOrigin = 'https://uxp-plugin.invalid';
const moduleKey = (path: string) => '@uxp-playground/' + encodeURIComponent(path);
const dataUrl = (type: string, content: string) => `data:${type};charset=utf-8,${encodeURIComponent(content)}`;
const virtualUrl = (path: string) => projectOrigin + '/' + path.split('/').map(encodeURIComponent).join('/');
const embed = (value: unknown) => JSON.stringify(value).replace(/</g, '\\u003c');

function declaredDomains(domains: unknown): string[] {
  if (domains === 'all') return ['https:', 'http:'];
  return Array.isArray(domains) ? domains.filter((domain): domain is string =>
    typeof domain === 'string' && /^https?:\/\/(?:\*\.)?[\w.-]+(?::\d+)?\/?$/i.test(domain)) : [];
}

export function buildWebviews(files: Record<string, string>, entryHtml: string | null, permission: any) {
  const enabled = permission != null && permission.allow !== 'no';
  const domains = enabled ? declaredDomains(permission.domains) : [];
  const pages: Record<string, string> = {};
  if (!enabled || permission.allowLocalRendering !== 'yes') return { pages, domains, enabled };

  initSync();
  const bridge = ['localOnly', 'localAndRemote'].includes(permission.enableMessageBridge);
  const network = domains.join(' ');
  const policy = `default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval' data: ${network}; style-src 'unsafe-inline' data: ${network}; img-src data: blob: ${network}; font-src data: ${network}; connect-src data: ${network}; media-src data: blob: ${network}; form-action 'none'`;
  const assets = Object.fromEntries(Object.entries(files).flatMap(([path, value]) => {
    if (isBinaryContent(value)) return [[path, value]];
    if (/\.svg$/i.test(path)) return [[path, dataUrl('image/svg+xml', value)]];
    if (/\.json$/i.test(path)) return [[path, dataUrl('application/json', value)]];
    if (/\.(txt|csv|xml)$/i.test(path)) return [[path, dataUrl('text/plain', value)]];
    return [];
  }));

  for (const [page, html] of Object.entries(files)) {
    if (page === entryHtml || !/\.html?$/i.test(page)) continue;
    const folder = page.slice(0, page.lastIndexOf('/') + 1);
    const doc = new DOMParser().parseFromString(html, 'text/html');
    const base = doc.querySelector('base[href]');
    let pageBase = virtualUrl(page);
    if (base) {
      try {
        const url = new URL(base.getAttribute('href') || '', pageBase);
        if (url.origin === projectOrigin) pageBase = url.href;
      } catch {
        // Fall back to the entry's directory for malformed bases.
      }
      base.removeAttribute('href');
    }

    function resolve(ref: string, from = pageBase): string | null {
      try {
        const pluginUrl = /^plugin:\//i.test(ref);
        const url = new URL(pluginUrl ? ref.replace(/^plugin:/i, '') : ref, from);
        if (url.origin !== projectOrigin) return null;
        const path = decodeURIComponent(url.pathname.slice(1));
        const appPath = folder + path;
        if (!pluginUrl && ref.startsWith('/') && Object.hasOwn(files, appPath)) return appPath;
        return Object.hasOwn(files, path) ? path : null;
      } catch {
        return null;
      }
    }

    function resource(ref: string, from = pageBase) {
      const path = resolve(ref, from);
      return path && assets[path] ? assets[path] + (ref.includes('#') ? '#' + ref.split('#').pop() : '') : ref;
    }

    function stylesheet(css: string, from = pageBase, parents = new Set<string>()): string {
      const imports = css.replace(/@import\s+(?:url\(\s*)?(?:"([^"]+)"|'([^']+)'|([^\s;)]+))\s*\)?([^;]*);/gi,
        (rule, double, single, bare, conditions) => {
          const imported = resolve(double || single || bare, from);
          if (!imported) return rule;
          if (parents.has(imported)) return '';
          return `@import url("${dataUrl('text/css', stylesheet(files[imported], virtualUrl(imported), new Set([...parents, imported])))}")${conditions};`;
        });
      return imports.replace(/url\(\s*(['"]?)([^'")]+)\1\s*\)/g, (rule, _quote, ref) => {
        const url = resource(ref.trim(), from);
        return url === ref.trim() ? rule : `url("${url}")`;
      });
    }

    const modules: Record<string, string> = Object.create(null);
    function moduleUrl(path: string): string {
      const key = moduleKey(path);
      if (Object.hasOwn(modules, key)) return key;
      modules[key] = '';
      modules[key] = /\.json$/i.test(path) ? assets[path] : dataUrl('text/javascript', rewriteModule(files[path], virtualUrl(path)));
      return key;
    }

    function rewriteModule(code: string, from: string): string {
      let imports;
      try { [imports] = parse(code, from); } catch { return code; }
      // Process from the end to keep offsets stable, and use an import map for shared and cyclic modules.
      for (const item of [...imports].reverse()) {
        const tail = code.slice(item.e);
        if (item.t === ImportType.ImportMeta && /^\.url\b/.test(tail)) {
          code = code.slice(0, item.s) + JSON.stringify(from) + tail.slice(4);
        } else if (item.n && /^(?:\.{1,2}\/|\/|plugin:)/.test(item.n)) {
          const path = resolve(item.n, from);
          if (!path) continue;
          const key = moduleUrl(path);
          const specifier = item.d >= 0 ? JSON.stringify(key) : key;
          code = code.slice(0, item.s) + specifier + tail;
        }
      }
      return code;
    }

    for (const script of doc.querySelectorAll('script')) {
      const type = (script.getAttribute('type') || '').trim().toLowerCase();
      if (type && type !== 'module' && !/^(?:text|application)\/(?:java|ecma)script$/.test(type)) continue;
      const src = script.getAttribute('src');
      const path = src && resolve(src);
      if (path) {
        const code = files[path];
        script.src = type === 'module' ? modules[moduleUrl(path)] : dataUrl('text/javascript', code);
      } else if (!src && type === 'module') {
        script.textContent = rewriteModule(script.textContent || '', pageBase).replace(/<\/script/gi, '<\\/script');
      }
    }
    for (const link of doc.querySelectorAll<HTMLLinkElement>('link[href]')) {
      const path = resolve(link.getAttribute('href') || '');
      if (!path) continue;
      if (link.relList.contains('stylesheet')) link.href = dataUrl('text/css', stylesheet(files[path], virtualUrl(path), new Set([path])));
      else if (link.relList.contains('modulepreload')) {
        const key = moduleUrl(path);
        link.href = modules[key];
      } else if (assets[path]) link.href = assets[path];
    }
    for (const element of doc.querySelectorAll('style,[style]')) {
      if (element.tagName === 'STYLE') element.textContent = stylesheet(element.textContent || '');
      if (element.hasAttribute('style')) element.setAttribute('style', stylesheet(element.getAttribute('style') || ''));
    }
    for (const element of doc.querySelectorAll('img[src], audio[src], video[src], video[poster], source[src], svg use[href]')) {
      for (const attribute of ['src', 'poster', 'href']) {
        const ref = element.getAttribute(attribute);
        if (ref) element.setAttribute(attribute, resource(ref));
      }
    }
    const meta = doc.createElement('meta');
    meta.httpEquiv = 'Content-Security-Policy';
    meta.content = policy;
    const setup = doc.createElement('script');
    setup.textContent = `(${setupSource.trim()})(${embed({ token: '__PG_WEBVIEW_TOKEN__', assets, folder, base: pageBase, bridge })});`.replace(/<\/script/gi, '<\\/script');
    const importMap = doc.createElement('script');
    importMap.type = 'importmap';
    importMap.textContent = embed({ imports: modules });
    doc.head.prepend(meta, setup, importMap);
    pages[page] = '<!doctype html>' + doc.documentElement.outerHTML;
  }
  return { pages, domains, enabled };
}
