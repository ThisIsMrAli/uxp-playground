import { expect, test, type Page } from '@playwright/test';
import { strToU8, zipSync } from 'fflate';
import { fresh, readyRun, settled } from './helpers';

const manifest = (extra: Record<string, unknown> = {}) => JSON.stringify({
  manifestVersion: 5,
  id: 'pg.preview-fidelity',
  name: 'Preview fidelity',
  main: 'index.html',
  version: '1.0.0',
  host: { app: 'premierepro', minVersion: '25.6.0' },
  entrypoints: [{ type: 'panel', id: 'panel', label: 'Preview fidelity' }],
  ...extra
});

async function importZip(page: Page, files: Record<string, string>) {
  await fresh(page);
  const previousRun = await readyRun(page);
  const archive = zipSync(Object.fromEntries(Object.entries(files).map(([path, content]) => [path, strToU8(content)])));
  await page.getByTestId('import').click();
  await page.getByTestId('import-tab-zip').click();
  await page.getByTestId('zip-file').setInputFiles({ name: 'preview.zip', mimeType: 'application/zip', buffer: Buffer.from(archive) });
  await settled(page, previousRun);
  return page.frameLocator('[data-testid=preview-frame]');
}

test('runs the large built entry in dist and keeps it through autosave', async ({ page }) => {
  const frame = await importZip(page, {
    'dist/manifest.json': manifest(),
    'dist/index.html': '<p id="result"></p><script src="./assets/bundle.js"></script>',
    'dist/assets/bundle.js': '/*' + 'x'.repeat(6_000_001) + '*/document.querySelector("#result").textContent = "Compiled plugin";',
    'src/main.tsx': 'throw Error("source should not run");',
    'package.json': '{"devDependencies":{"vite":"1"}}'
  });
  await expect(frame.locator('#result')).toHaveText('Compiled plugin');
  await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem('uxp-playground:last') || '{}').__idb)).toBe(true);
  await page.reload();
  await expect(frame.locator('#result')).toHaveText('Compiled plugin');
});

test('bundled Spectrum components keep their own layout and native fallbacks get sizing', async ({ page }) => {
  const frame = await importZip(page, {
    'manifest.json': manifest({ featureFlags: { enableSWCSupport: true } }),
    'index.html': `<html class="plugin-root"><head><style>
      html.plugin-root #override { stroke: rgb(0, 128, 0); }
      .icon-test { color: rgb(255, 0, 0); }
    </style></head><body>
      <sp-button id="custom">Bundled button</sp-button>
      <sp-textfield id="field" type="password"></sp-textfield>
      <sp-action-group id="group"><sp-action-button>A</sp-action-button><sp-action-button>B</sp-action-button></sp-action-group>
      <div id="row" style="display:flex;gap:12px"><div id="label" style="text-transform:uppercase">Edit</div><div>B</div></div>
      <svg class="icon-test" width="18" height="18"><path id="default" d="M0 0L18 0L0 18Z"/>
        <path id="inherited" stroke="currentColor" fill="none" d="M0 0L18 18"/>
        <path id="override" stroke="blue" fill="none" d="M18 0L0 18"/>
      </svg>
      <script src="index.js"></script></body></html>`,
    'index.js': `customElements.define('sp-button', class extends HTMLElement {
      connectedCallback() { this.innerHTML = '<button>Rendered by bundle</button>'; }
    });`
  });
  await expect(frame.getByRole('button', { name: 'Rendered by bundle' })).toBeVisible();
  await expect(frame.locator('#custom')).not.toHaveAttribute('data-pg-widget');
  await expect(frame.locator('#field input')).toHaveCSS('min-height', '32px');
  await expect(frame.locator('#field input')).toHaveAttribute('type', 'password');
  await expect(frame.locator('#field')).toHaveCSS('width', '192px');
  await expect(frame.locator('#group')).toHaveCSS('gap', 'normal');
  await expect(frame.locator('#row')).toHaveCSS('gap', 'normal');
  await expect(frame.locator('#label')).toHaveCSS('text-transform', 'none');
  await expect(frame.locator('.icon-test')).toHaveCSS('display', 'block');
  await expect(frame.locator('#default')).toHaveCSS('fill', 'rgb(0, 0, 0)');
  await expect(frame.locator('#default')).toHaveCSS('stroke', 'none');
  await expect(frame.locator('#inherited')).toHaveCSS('stroke', 'rgb(255, 0, 0)');
  await expect(frame.locator('#override')).toHaveCSS('stroke', 'rgb(0, 128, 0)');
});

test('a local WebView renders in a sandbox and exchanges messages with the host panel', async ({ page }) => {
  const frame = await importZip(page, {
    'manifest.json': manifest({
      requiredPermissions: { webview: { allow: 'yes', allowLocalRendering: 'yes', enableMessageBridge: 'localOnly' } }
    }),
    'index.html': '<webview id="view" src="plugin:/ui/page.html"></webview><output></output><script src="index.js"></script>',
    'index.js': `const view = document.querySelector('webview');
      view.postMessage('hello from plugin');
      window.addEventListener('message', (event) => {
        if (event.source === view) document.querySelector('output').textContent = event.data;
      });`,
    'ui/page.html': '<link rel="stylesheet" href="./page.css"><div id="result"></div><script src="./page.js"></script>',
    'ui/logo.svg': '<svg xmlns="http://www.w3.org/2000/svg" width="12" height="12"><rect width="12" height="12"/></svg>',
    'ui/page.css': '#result { color: rgb(128, 0, 128); }',
    'ui/page.js': `window.addEventListener('message', (event) => {
      document.querySelector('#result').textContent = event.data;
      const icon = document.createElement('img');
      icon.alt = 'Dynamic logo';
      icon.src = './logo.svg';
      document.body.append(icon);
      window.uxpHost.postMessage('hello from WebView');
    });`
  });
  const webview = frame.locator('iframe[title="Plugin webview"]');
  await expect(webview).toHaveAttribute('sandbox', 'allow-scripts allow-forms');
  const result = webview.contentFrame().locator('#result');
  await expect(result).toHaveText('hello from plugin');
  await expect(result).toHaveCSS('color', 'rgb(128, 0, 128)');
  await expect(frame.locator('output')).toHaveText('hello from WebView');
  await expect.poll(() => webview.contentFrame().getByAltText('Dynamic logo').evaluate((img: HTMLImageElement) => img.naturalWidth)).toBe(12);
});

test('a built WebView loads module chunks, styles and project data, and can switch sources', async ({ page }) => {
  const frame = await importZip(page, {
    'manifest.json': manifest({
      requiredPermissions: { webview: { allowLocalRendering: 'yes', enableMessageBridge: 'localOnly' } }
    }),
    'index.html': '<main></main><button id="switch">Switch</button><output></output><script src="index.js"></script>',
    'index.js': `document.querySelector('main').innerHTML = '<webview height="240px" width="100%" src="plugin:/ui/index.html"></webview>';
      const view = document.querySelector('webview');
      view.addEventListener('loadstop', ({ url }) => view.postMessage('host', url));
      document.querySelector('#switch').onclick = () => { view.src = 'plugin:/ui/other.html'; view.postMessage('queued'); };
      window.addEventListener('message', (event) => {
        if (event.source === view) document.querySelector('output').textContent = event.origin + ' ' + event.data;
      });`,
    'ui/index.html': '<link rel="stylesheet" href="/assets/main.css"><link rel="modulepreload" href="/assets/chunk.js"><output id="result"></output><script type="module" src="/assets/main.js"></script>',
    'ui/assets/main.css': '@import "./shared.css";',
    'ui/assets/shared.css': '#result { color: rgb(0, 128, 0); }',
    'ui/assets/main.js': `import { label } from './chunk.js';
      window.addEventListener('message', (event) => {
        if (event.source === window.uxpHost && event.origin === 'pg.preview-fidelity') window.uxpHost.postMessage(event.data);
      });
      const lazy = await import('./lazy.js');
      const data = await fetch(new URL('../data.json', import.meta.url)).then((r) => r.json());
      localStorage.setItem('label', data.name);
      document.querySelector('#result').textContent = label + lazy.value + localStorage.getItem('label');`,
    'ui/assets/chunk.js': 'export const label = "Modules";',
    'ui/assets/lazy.js': 'export const value = " loaded ";',
    'ui/data.json': '{"name":"project data"}',
    'ui/other.html': `<p>Other view</p><script>
      window.addEventListener('message', (event) => {
        if (event.data === 'queued') window.uxpHost.postMessage(event.data);
      });
    </script>`
  });
  const node = frame.locator('webview');
  await expect(node).toHaveCSS('height', '240px');
  const webview = frame.frameLocator('iframe[title="Plugin webview"]');
  await expect(webview.locator('#result')).toHaveText('Modules loaded project data');
  await expect(webview.locator('#result')).toHaveCSS('color', 'rgb(0, 128, 0)');
  await expect(frame.locator('output')).toHaveText('plugin:/ui/index.html host');
  await frame.locator('#switch').click();
  await expect(webview.getByText('Other view')).toBeVisible();
  await expect(frame.locator('output')).toHaveText('plugin:/ui/other.html queued');
});

test('remote WebViews require a declared domain and stay sandboxed', async ({ page }) => {
  await page.route('https://approved.example/**', (route) => route.fulfill({
    contentType: 'text/html',
    body: '<h1>Hosted WebView</h1><a href="https://other.example/app">Leave allowed site</a><script>document.body.dataset.bridge = typeof window.uxpHost;</script>'
  }));
  let unexpectedRequest = false;
  await page.route('https://other.example/**', (route) => {
    unexpectedRequest = true;
    return route.abort();
  });
  const frame = await importZip(page, {
    'manifest.json': manifest({ requiredPermissions: { webview: { allow: 'yes', domains: ['https://approved.example'], enableMessageBridge: 'localAndRemote' } } }),
    'index.html': '<webview id="allowed" src="https://approved.example/app"></webview><webview id="blocked" src="https://other.example/app"></webview><output></output><script src="index.js"></script>',
    'index.js': `document.querySelector('#blocked').addEventListener('loaderror', (event) => document.querySelector('output').textContent = event.url);`
  });
  const wrapper = frame.locator('#allowed iframe');
  const remote = wrapper.contentFrame().locator('iframe[title="Remote WebView"]');
  await expect(remote).toHaveAttribute('sandbox', 'allow-scripts allow-forms');
  await expect(remote.contentFrame().getByRole('heading', { name: 'Hosted WebView' })).toBeVisible();
  await expect(remote.contentFrame().locator('body')).toHaveAttribute('data-bridge', 'undefined');
  await expect(frame.locator('output')).toHaveText('https://other.example/app');
  await remote.contentFrame().getByRole('link', { name: 'Leave allowed site' }).click();
  expect(unexpectedRequest).toBe(false);
});
