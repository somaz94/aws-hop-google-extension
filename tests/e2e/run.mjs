#!/usr/bin/env node
// Loads the unpacked extension into Chrome for Testing (branded Chrome ignores --load-extension), routes
// every host to a local HTTPS server that plays the AWS console and the sign-in pages, and drives the
// options page, the popup and the guard over the DevTools protocol. Needs Node 22+, openssl and network
// access the first time, to download Chrome for Testing. AWS_HOP_E2E_CHROME skips the download; not
// CHROME_BIN, which GitHub's Ubuntu runners point at branded Chrome.
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { createServer } from 'node:https';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { clearTimeout, setTimeout } from 'node:timers';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { colorFor, PROTECTED_COLOR } from '../../src/lib/tag.js';

const ROOT = realpathSync(join(dirname(fileURLToPath(import.meta.url)), '..', '..'));
const CACHE = join(process.env.XDG_CACHE_HOME ?? join(homedir(), '.cache'), 'aws-hop-e2e');
// Well above the slowest in-page wait (about 5 s), so only a call that will never be answered trips it.
const SEND_TIMEOUT = 20000;

const AWS_CONFIG = `
[profile shop-prod]
aws_account_id = 111122223333
tag = prod

[profile terraform-shop-prod]
aws_account_id = 1111-2222-3333

[profile shop-dev]
role_arn = arn:aws:iam::444455556666:role/Developer

[profile data-sso]
sso_start_url = https://example.awsapps.com/start
sso_account_id = 777788889999
sso_role_name = ReadOnly
env = test
`;

let failures = 0;

function check(name, actual, expected) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (!ok) failures += 1;
  console.log(ok ? `  ✓ ${name}` : `  ✗ ${name}\n      expected ${JSON.stringify(expected)}\n      actual   ${JSON.stringify(actual)}`);
}

/* ---------- environment ---------- */

function chromeBinary() {
  if (process.env.AWS_HOP_E2E_CHROME) return process.env.AWS_HOP_E2E_CHROME;
  const out = execFileSync('npx', ['--yes', '@puppeteer/browsers', 'install', 'chrome@stable', '--path', CACHE], { encoding: 'utf8' });
  const match = /^chrome@\S+ (.+)$/m.exec(out);
  if (!match) throw new Error(`Could not find the Chrome for Testing path in:\n${out}`);
  return match[1].trim();
}

function certificate(dir) {
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=aws-hop-e2e',
    '-keyout', join(dir, 'key.pem'), '-out', join(dir, 'cert.pem')], { stdio: 'ignore' });
  return { key: readFileSync(join(dir, 'key.pem')), cert: readFileSync(join(dir, 'cert.pem')) };
}

/** `?nav=<json>&delay=<ms>` defines ConsoleNavService late, `?dom=<id>` renders the header copy button. */
function consolePage(params) {
  const nav = params.get('nav');
  const dom = params.get('dom');
  const delay = Number(params.get('delay') ?? 0);
  return `<!DOCTYPE html><html><head><title>Console Home</title></head><body>
<header>${dom ? `<span>${dom}</span><button data-testid="awsc-copy-accountid">Copy</button>` : ''}</header>
<main>Mock console</main>
<script>${nav ? `setTimeout(() => { window.ConsoleNavService = { AccountInfo: ${nav} }; }, ${delay});` : ''}</script>
</body></html>`;
}

function startServer(tls) {
  const server = createServer(tls, (req, res) => {
    const host = (req.headers.host ?? '').replace(/:\d+$/, '');
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    if (host.endsWith('.console.aws.amazon.com')) res.end(consolePage(new URL(req.url, 'https://local').searchParams));
    else res.end('<!DOCTYPE html><title>captured</title>');
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

async function launchChrome(binary, profileDir, port) {
  const args = [
    '--headless=new', `--user-data-dir=${profileDir}`, '--remote-debugging-port=0',
    `--load-extension=${ROOT}`, `--disable-extensions-except=${ROOT}`,
    `--host-resolver-rules=MAP * 127.0.0.1:${port}, EXCLUDE localhost`, '--ignore-certificate-errors',
    '--no-first-run', '--no-default-browser-check', '--disable-gpu',
    // Otherwise macOS asks for the login keychain password and Chrome stalls until someone answers.
    '--use-mock-keychain', '--password-store=basic',
  ];
  // GitHub's Ubuntu runners restrict the user namespaces Chrome's sandbox needs.
  if (process.env.CI) args.push('--no-sandbox');
  const chrome = spawn(binary, [...args, 'about:blank'], { stdio: 'ignore' });
  const portFile = join(profileDir, 'DevToolsActivePort');
  // Chrome can create the file before it has written both lines.
  const readPort = () => (existsSync(portFile) ? readFileSync(portFile, 'utf8').trim().split('\n') : []);
  for (let i = 0; i < 100 && readPort().length < 2; i += 1) await sleep(100);
  const [debugPort, path] = readPort();
  return { chrome, url: `ws://127.0.0.1:${debugPort}${path}` };
}

/* ---------- DevTools protocol ---------- */

class Cdp {
  static async connect(url) {
    const ws = new WebSocket(url);
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve, { once: true });
      ws.addEventListener('error', reject, { once: true });
    });
    return new Cdp(ws);
  }

  constructor(ws) {
    this.ws = ws;
    this.nextId = 0;
    this.pending = new Map();
    this.problems = [];
    ws.addEventListener('message', (event) => this.onMessage(JSON.parse(event.data)));
    ws.addEventListener('close', () => this.abandon(() => true, 'the browser connection closed'));
  }

  /** Rejects the pending calls `matches` selects, so a closed tab fails a check instead of hanging the run. */
  abandon(matches, reason) {
    for (const [id, call] of this.pending) {
      if (!matches(call)) continue;
      clearTimeout(call.timer);
      this.pending.delete(id);
      call.reject(new Error(`${call.method}: ${reason}`));
    }
  }

  onMessage(message) {
    if (message.id) {
      const call = this.pending.get(message.id);
      if (!call) return;
      clearTimeout(call.timer);
      this.pending.delete(message.id);
      if (message.error) call.reject(new Error(message.error.message));
      else call.resolve(message.result);
    } else if (message.method === 'Target.detachedFromTarget') {
      this.abandon((call) => call.sessionId === message.params.sessionId, 'the tab closed before answering');
    } else if (message.method === 'Runtime.exceptionThrown') {
      this.problems.push(message.params.exceptionDetails.exception?.description ?? message.params.exceptionDetails.text);
    } else if (message.method === 'Runtime.consoleAPICalled' && ['error', 'warning'].includes(message.params.type)) {
      const text = message.params.args.map((arg) => arg.value ?? arg.description).join(' ');
      // The popup calls window.close(), which a page opened as a plain tab may not do.
      if (!text.includes('Scripts may close only the windows')) this.problems.push(text);
    }
  }

  send(method, params = {}, sessionId = undefined) {
    const id = (this.nextId += 1);
    this.ws.send(JSON.stringify({ id, method, params, sessionId }));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => this.abandon((call) => call.timer === timer, `no answer in ${SEND_TIMEOUT} ms`), SEND_TIMEOUT);
      this.pending.set(id, { method, sessionId, timer, resolve, reject });
    });
  }

  async open(url) {
    const { targetId } = await this.send('Target.createTarget', { url });
    const { sessionId } = await this.send('Target.attachToTarget', { targetId, flatten: true });
    await this.send('Runtime.enable', {}, sessionId);
    const page = {
      targetId,
      eval: async (expression) => {
        const { result, exceptionDetails } = await this.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, sessionId);
        if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
        return result.value;
      },
      close: () => this.send('Target.closeTarget', { targetId }),
    };
    const prefix = url.split('#')[0];
    let seen = null;
    await waitFor(async () => {
      seen = await page.eval('({ href: location.href, ready: document.readyState })');
      return seen.href.startsWith(prefix) && seen.ready === 'complete';
    }, `load ${url}`).catch((error) => {
      throw new Error(`${error.message}; the tab is at ${JSON.stringify(seen)}`);
    });
    return page;
  }

  async pageUrls() {
    const { targetInfos } = await this.send('Target.getTargets');
    return targetInfos.filter((target) => target.type === 'page').map((target) => target.url);
  }
}

/** Polls until `fn` returns something truthy; evaluation errors during navigation count as "not yet". */
async function waitFor(fn, what, timeout = 10000) {
  const deadline = Date.now() + timeout;
  let last;
  while (Date.now() < deadline) {
    try {
      last = await fn();
      if (last) return last;
    } catch (error) {
      last = error.message;
    }
    await sleep(100);
  }
  throw new Error(`Timed out waiting for ${what} (last: ${JSON.stringify(last)})`);
}

/* ---------- scenarios ---------- */

const GUARD = `(() => {
  const root = document.querySelector('aws-hop-guard')?.shadowRoot;
  if (!root) return null;
  return {
    label: root.querySelector('.label').textContent,
    frame: !root.querySelector('.frame').hidden,
    tooltip: root.querySelector('.pill').title,
    title: document.title,
  };
})()`;

async function guardOn(cdp, url, expectedLabel) {
  const page = await cdp.open(url);
  const guard = await waitFor(async () => {
    const state = await page.eval(GUARD);
    return state && (!expectedLabel || state.label === expectedLabel) ? state : null;
  }, `guard "${expectedLabel}" on ${url}`).catch(async (error) => {
    console.log(`  ✗ ${error.message}`);
    failures += 1;
    return page.eval(GUARD);
  });
  return { page, guard };
}

async function importAccounts(options, config) {
  return options.eval(`(async () => {
    const box = document.getElementById('import-result');
    box.hidden = true;
    document.getElementById('import-text').value = ${JSON.stringify(config)};
    document.getElementById('import-merge').click();
    for (let i = 0; i < 50 && box.hidden; i += 1) await new Promise((r) => setTimeout(r, 100));
    return {
      result: box.firstChild.textContent,
      skipped: [...box.querySelectorAll('li')].map((li) => li.textContent),
      rows: [...document.querySelectorAll('.profile .name')].map((n) => n.textContent),
    };
  })()`);
}

/** Changes a select on the options page the way a user would, firing its change event. */
const choose = (options, id, value) => options.eval(`(() => {
  const select = document.getElementById(${JSON.stringify(id)});
  select.value = ${JSON.stringify(value)};
  select.dispatchEvent(new Event('change', { bubbles: true }));
})()`);

/** Opens the popup fresh each time: after opening an account it closes itself, as the real popup does. */
async function popupOpens(cdp, base, query, expectedUrl) {
  const popup = await cdp.open(`${base}/popup/popup.html`);
  await waitFor(() => popup.eval(`document.querySelectorAll('.row').length || null`), 'popup rows');
  await popup.eval(`(() => {
    const search = document.getElementById('search');
    search.value = ${JSON.stringify(query)};
    search.dispatchEvent(new Event('input'));
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
  })()`);
  const opened = await waitFor(async () => (await cdp.pageUrls()).find((url) => url === expectedUrl), `a tab at ${expectedUrl}`)
    .catch(async () => (await cdp.pageUrls()).join(' | '));
  check(`popup "${query}" + Enter opens ${expectedUrl}`, opened, expectedUrl);
}

/**
 * Asks Chrome which ID it gave the unpacked extension, which also waits until it has finished loading.
 * Opening chrome-extension:// URLs any earlier lands on an error page on a slow first start (CI).
 */
async function loadedExtension(cdp) {
  const page = await cdp.open('chrome://extensions/');
  const info = await waitFor(
    () => page.eval(`chrome.developerPrivate.getExtensionsInfo().then((list) => list.find((e) => e.name === 'AWS Hop') ?? null)`),
    'AWS Hop to appear in chrome://extensions',
    30000,
  );
  await page.close();
  return info;
}

async function run(cdp) {
  console.log('Extension');
  const extension = await loadedExtension(cdp);
  check('Chrome loads it with no manifest errors or install warnings', {
    state: extension.state,
    manifestErrors: extension.manifestErrors.map((e) => e.message),
    installWarnings: extension.installWarnings,
  }, { state: 'ENABLED', manifestErrors: [], installWarnings: [] });
  const base = `chrome-extension://${extension.id}/src`;

  console.log('Options page');
  const options = await cdp.open(`${base}/options/options.html`);
  const uiLanguage = await options.eval('chrome.i18n.getUILanguage()');
  const autoTitle = uiLanguage.toLowerCase().startsWith('ko') ? 'AWS Hop 설정' : 'AWS Hop settings';
  check(`follows the browser language (${uiLanguage}) by default`, await waitFor(() => options.eval('document.title === ' + JSON.stringify(autoTitle) + ' && document.title'), 'the translated title').catch(() => null), autoTitle);
  await choose(options, 'setting-language', 'en');
  check('switches to English from the settings', await waitFor(() => options.eval(`document.title === 'AWS Hop settings' && document.title`), 'English').catch(() => null), 'AWS Hop settings');
  // Waits for init(): on an English browser the title checks above pass on the page's fallback text alone.
  check('opens the CLI helper while the list is empty', await waitFor(
    () => options.eval(`(document.getElementById('cli-helper').open && document.getElementById('cli-command').textContent.startsWith('for p in $(aws configure list-profiles)')) || null`),
    'the CLI helper',
  ).catch(() => false), true);
  const platform = await options.eval('chrome.runtime.getPlatformInfo().then((info) => info.os)');
  check(`picks the command for this platform (${platform})`, await options.eval(`document.querySelector('#cli-shells [aria-pressed="true"]').dataset.shell`), { mac: 'macos', win: 'windows' }[platform] ?? 'linux');
  await options.eval(`document.querySelector('#cli-shells [data-shell="windows"]').click()`);
  check('switches the command to PowerShell', await options.eval(`[document.getElementById('cli-helper-step1').textContent, document.getElementById('cli-command').textContent.split('\\n').at(-1)]`), [
    'Copy the command below and run it in PowerShell.',
    '} | Set-Clipboard',
  ]);

  const imported = await importAccounts(options, AWS_CONFIG);
  check('imports ~/.aws/config once per account', imported, {
    result: 'Added 3, updated 0, 0 already in the list.',
    skipped: ['terraform-shop-prod: signs in to the same place as shop-prod, which is imported instead'],
    rows: ['shop-prod', 'shop-dev', 'data-sso'],
  });
  const again = await importAccounts(options, AWS_CONFIG);
  check('importing the same config again updates in place', [again.result, again.rows.length], ['Added 0, updated 3, 0 already in the list.', 3]);
  const copy = await importAccounts(options, '[profile shop-prod-copy]\naws_account_id = 111122223333');
  check('a profile for an account already in the list is not added', [copy.result, copy.skipped, copy.rows.length], [
    'Added 0, updated 0, 1 already in the list.', ['shop-prod-copy: already in your list as shop-prod'], 3,
  ]);

  const PREVIEWED = '[profile shop-dev]\nrole_arn = arn:aws:iam::444455556666:role/Developer\n\n[profile billing]\naws_account_id = 123456789012\n\n[profile shop-prod-copy]\naws_account_id = 111122223333';
  await options.eval(`(() => {
    const text = document.getElementById('import-text');
    text.value = ${JSON.stringify(PREVIEWED)};
    text.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  const preview = await waitFor(() => options.eval(`(() => {
    const box = document.getElementById('import-preview');
    const rows = [...box.querySelectorAll('.import-preview li')].map((li) => li.querySelector('.name').textContent + ': ' + li.querySelector('.status').textContent);
    return !box.hidden && rows.length === 3 ? { rows, dropped: box.lastChild.textContent } : null;
  })()`), 'the import preview').catch(() => null);
  check('previews each account against the list before importing', preview, {
    rows: ['shop-dev: updates your account', 'billing: new', 'shop-prod-copy: already in your list as shop-prod; merging skips it'],
    dropped: 'Replacing all accounts also removes: data-sso',
  });
  const partial = await options.eval(`(async () => {
    document.querySelectorAll('.import-preview input')[1].click();
    const heading = document.getElementById('import-preview').firstChild.textContent;
    const box = document.getElementById('import-result');
    document.getElementById('import-merge').click();
    for (let i = 0; i < 50 && box.hidden; i += 1) await new Promise((r) => setTimeout(r, 100));
    return { heading, result: box.firstChild.textContent, rows: [...document.querySelectorAll('.profile .name')].map((n) => n.textContent) };
  })()`);
  check('and merges only the accounts left selected', partial, {
    heading: 'Importing 2 of 3. Clear a box to leave an account out.',
    result: 'Added 0, updated 1, 1 already in the list.',
    rows: ['shop-prod', 'shop-dev', 'data-sso'],
  });
  await options.eval(`document.getElementById('import-text').value = ''`);
  const stored = await options.eval(`chrome.storage.sync.get(null).then((items) => Object.values(items).filter((v) => v && v.fields).map((p) => [p.name, p.tag, p.guarded]))`);
  check('stores tags and protects production by name', stored.sort(), [['data-sso', 'test', false], ['shop-dev', '', false], ['shop-prod', 'prod', true]]);

  console.log('Guard');
  const nav = encodeURIComponent(JSON.stringify({ loginDisplayNameAccount: '1111-2222-3333', loginDisplayNameUser: 'jane' }));
  const prod = await guardOn(cdp, `https://us-east-1.console.aws.amazon.com/console/home?nav=${nav}&delay=800`, 'prod · shop-prod');
  check('reads ConsoleNavService from the main world, late', prod.guard, {
    label: 'prod · shop-prod',
    frame: true,
    tooltip: 'AWS Hop: prod · shop-prod (1111-2222-3333), detected from the console navigation. Click to switch accounts.',
    title: '[shop-prod] Console Home',
  });
  check('the bridge wrote only the account fields', await prod.page.eval(`document.documentElement.getAttribute('data-aws-hop-nav')`),
    JSON.stringify({ loginDisplayNameAccount: '1111-2222-3333', loginDisplayNameUser: 'jane' }));

  const dom = await guardOn(cdp, 'https://eu-west-1.console.aws.amazon.com/ec2/home?dom=4444-5555-6666', 'shop-dev');
  check('falls back to the page header', [dom.guard?.label, dom.guard?.frame, dom.guard?.title, dom.guard?.tooltip.includes('page header')],
    ['shop-dev', false, 'Console Home', true]);

  const host = await guardOn(cdp, 'https://777788889999-abcd1234.us-east-1.console.aws.amazon.com/console/home', 'test · data-sso');
  check('falls back to the multi-session host', [host.guard?.label, host.guard?.tooltip.includes('multi-session URL')], ['test · data-sso', true]);
  const SESSION = 'https://777788889999-abcd1234.us-east-1.console.aws.amazon.com';
  const remembered = await waitFor(() => options.eval(`Promise.all([chrome.storage.local.get(null), chrome.storage.sync.get(null)])
    .then(([local, sync]) => Object.entries(local).filter(([key]) => key.startsWith('session:'))
      .map(([key, entry]) => sync['profile:' + key.slice('session:'.length)]?.name + ' ' + entry.origin))
    .then((entries) => (entries.length ? entries : null))`), 'the remembered session').catch(() => []);
  check('remembers the console session each account is open in', remembered, [`data-sso ${SESSION}`]);

  const unknown = await guardOn(cdp, 'https://999999999999-zzzz9999.us-east-1.console.aws.amazon.com/', 'Account not in your list');
  check('marks an account that is not in the list', unknown.guard?.label, 'Account not in your list');

  console.log('Messaging and live changes');
  const replies = await options.eval(`(async () => {
    const tabs = await chrome.tabs.query({});
    const replies = [];
    for (const tab of tabs) {
      try {
        const reply = await chrome.tabs.sendMessage(tab.id, { type: 'aws-hop:get-identity' });
        if (reply) replies.push(reply.identity.accounts[0] + ':' + reply.identity.source + ':' + (reply.profileId ? 'matched' : 'none'));
      } catch { /* not a console tab */ }
    }
    return replies.sort();
  })()`);
  check('every console tab answers GET_IDENTITY', replies, [
    '111122223333:nav:matched', '444455556666:dom:matched', '777788889999:host:matched', '999999999999:host:none',
  ]);

  // Without the tabs permission tab URLs are hidden, so this reads every tab's badge and marks a red one with `!`.
  const badges = () => options.eval(`(async () => {
    const badges = [];
    for (const tab of await chrome.tabs.query({})) {
      const text = await chrome.action.getBadgeText({ tabId: tab.id });
      const rgb = (await chrome.action.getBadgeBackgroundColor({ tabId: tab.id })).slice(0, 3);
      const hex = '#' + rgb.map((n) => n.toString(16).padStart(2, '0')).join('');
      if (text) badges.push(text + (hex === ${JSON.stringify(PROTECTED_COLOR)} ? '!' : ''));
    }
    return badges.sort().join(' ');
  })()`);
  const badgesBecome = (expected) => waitFor(async () => ((await badges()) === expected ? expected : null), `badges "${expected}"`).catch(() => badges());
  check('each console tab badges the toolbar icon with its tag, red when protected', await badgesBecome('? prod! shop test'), '? prod! shop test');

  await options.eval(`(() => {
    const input = document.querySelector('.profile:nth-child(2) [data-action="tag"]');
    input.value = 'qa';
    input.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  const retagged = await waitFor(async () => ((await dom.page.eval(GUARD))?.label === 'qa · shop-dev' ? 'qa · shop-dev' : null), 'the new tag').catch(() => null);
  check('a tag typed into the list shows up in the open console tab', retagged, 'qa · shop-dev');

  await options.eval(`document.querySelector('.profile:nth-child(2) [data-action="guarded"]').click()`);
  const guardedNow = await waitFor(async () => {
    const state = await dom.page.eval(GUARD);
    return state?.frame ? state : null;
  }, 'the frame').catch(() => null);
  check('protecting an account from the list frames its console tab', [guardedNow?.frame, guardedNow?.title], [true, '[shop-dev] Console Home']);
  check('and turns its badge into the new tag on red', await badgesBecome('? prod! qa! test'), '? prod! qa! test');

  await options.eval(`document.getElementById('setting-guardEnabled').click()`);
  const hidden = await waitFor(async () => {
    const [guard, title] = await prod.page.eval(`[!!document.querySelector('aws-hop-guard'), document.title]`);
    return !guard ? title : null;
  }, 'the guard to disappear').catch((error) => error.message);
  check('turning the guard off removes it and the title prefix in open tabs', hidden, 'Console Home');
  check('and the toolbar badges', await badgesBecome(''), '');
  await options.eval(`document.getElementById('setting-guardEnabled').click()`);
  const back = await waitFor(() => prod.page.eval(GUARD), 'the guard to come back').catch(() => null);
  check('turning it back on restores it', back?.title, '[shop-prod] Console Home');
  check('badges included', await badgesBecome('? prod! qa! test'), '? prod! qa! test');

  const pillSide = `(() => {
    const pill = document.querySelector('aws-hop-guard')?.shadowRoot.querySelector('.pill');
    if (!pill) return null;
    const { left, right } = pill.getBoundingClientRect();
    return (left + right) / 2 > innerWidth / 2 ? 'right' : 'left';
  })()`;
  await choose(options, 'setting-guardPosition', 'bottom-right');
  check('the account label moves to the bottom right from the settings',
    await waitFor(async () => ((await prod.page.eval(pillSide)) === 'right' ? 'right' : null), 'the label to move').catch(() => prod.page.eval(pillSide)), 'right');
  await choose(options, 'setting-guardPosition', 'bottom-left');
  check('and back', await waitFor(async () => ((await prod.page.eval(pillSide)) === 'left' ? 'left' : null), 'the label to move back').catch(() => prod.page.eval(pillSide)), 'left');

  const menuRows = await dom.page.eval(`(async () => {
    const root = document.querySelector('aws-hop-guard').shadowRoot;
    root.querySelector('.pill').click();
    for (let i = 0; i < 40 && !root.querySelector('.menu'); i += 1) await new Promise((r) => setTimeout(r, 50));
    return [...root.querySelectorAll('.menu .row')].map((row) => [row.querySelector('.name').textContent, row.querySelector('.meta').textContent].filter(Boolean).join(' / '));
  })()`);
  check('the console label opens an account menu', menuRows, ['prod · shop-prod', 'qa · shop-dev / current', 'test · data-sso']);
  const prodSignin = 'https://111122223333.signin.aws.amazon.com/console';
  const prodSignins = async () => (await cdp.pageUrls()).filter((url) => url === prodSignin).length;
  const signinsBefore = await prodSignins();
  await dom.page.eval(`document.querySelector('aws-hop-guard').shadowRoot.querySelector('.menu .row').click()`);
  check('and the worker opens the pick in a new tab', await waitFor(async () => ((await prodSignins()) > signinsBefore ? true : null), 'the picked account').catch(() => false), true);

  console.log('Add this account');
  const deepLink = await cdp.open(`${base}/options/options.html#add=999999999999`);
  const prefilled = await waitFor(() => deepLink.eval(`document.getElementById('editor').open && ({
    provider: document.querySelector('[name="provider"]').value,
    account: document.querySelector('[name="field:account"]').value,
    hash: location.hash,
  })`), 'the prefilled editor').catch(() => null);
  check('the popup\'s add link opens the editor with the account filled in', prefilled, { provider: 'iam-user', account: '999999999999', hash: '' });
  await deepLink.close();

  console.log('Popup');
  const popup = await cdp.open(`${base}/popup/popup.html`);
  check('lists every account', await waitFor(() => popup.eval(`document.querySelectorAll('.row').length || null`), 'popup rows'), 3);
  check('marks the account whose console session is remembered as signed in', await waitFor(
    () => popup.eval(`[...document.querySelectorAll('.row')].filter((row) => row.querySelector('.live')).map((row) => row.querySelector('.name').textContent).join() || null`),
    'the signed-in mark',
  ).catch(() => null), 'data-sso');
  check('marks protected accounts', await popup.eval(`[...document.querySelectorAll('.row.guarded .name')].map((n) => n.textContent).sort()`), ['shop-dev', 'shop-prod']);
  const devColor = colorFor('shop').slice(1);
  await popupOpens(cdp, base, 'shop-dev', `https://signin.aws.amazon.com/switchrole?account=444455556666&roleName=Developer&displayName=shop-dev&color=${devColor}`);
  check('closes itself after opening an account', await waitFor(async () => {
    const open = (await cdp.pageUrls()).filter((url) => url.endsWith('/popup/popup.html')).length;
    return open === 1 ? open : null;
  }, 'the popup to close').catch((error) => error.message), 1);
  await popupOpens(cdp, base, 'data', `${SESSION}/console/home`);
  await popupOpens(cdp, base, 'shop-prod', 'https://111122223333.signin.aws.amazon.com/console');
  const recentExpected = ['shop-prod', 'data-sso', 'shop-dev'];
  // An earlier tab already sits at the shop-prod address, so popupOpens does not wait for the worker to finish this one.
  const recentNames = await waitFor(async () => {
    const names = await options.eval(`Promise.all([chrome.storage.local.get('recentProfiles'), chrome.storage.sync.get(null)])
      .then(([local, sync]) => (local.recentProfiles ?? []).map((id) => sync['profile:' + id].name))`);
    return JSON.stringify(names) === JSON.stringify(recentExpected) ? names : null;
  }, 'the recent list').catch((error) => error.message);
  check('remembers opened accounts on this device, latest first, even though the popup closes', recentNames, recentExpected);

  console.log('Landing in another account');
  const profileIdOf = (name) => options.eval(`chrome.storage.sync.get(null).then((items) => Object.values(items).find((item) => item?.name === ${JSON.stringify(name)})?.id)`);
  const [prodId, devId] = [await profileIdOf('shop-prod'), await profileIdOf('shop-dev')];
  const landingEntries = () => options.eval(`chrome.storage.session.get(null).then((items) => Object.entries(items).filter(([key]) => key.startsWith('landing:')).map(([key, entry]) => [Number(key.slice('landing:'.length)), entry.profileId]))`);
  check('notes which account a tab from the popup was opened for', (await landingEntries()).some(([, id]) => id === devId), true);
  const tabIds = () => options.eval(`chrome.tabs.query({}).then((tabs) => tabs.map((tab) => tab.id))`);
  /** A console tab on the prod account that the worker believes was opened for `profileId`, reloaded so its guard asks. */
  const landedTab = async (profileId) => {
    const before = await tabIds();
    const page = await cdp.open(`https://us-east-1.console.aws.amazon.com/console/home?nav=${nav}`);
    const tabId = (await tabIds()).find((id) => !before.includes(id));
    await options.eval(`chrome.storage.session.set({ ['landing:${tabId}']: { profileId: ${JSON.stringify(profileId)}, at: Date.now() } })`);
    // The guard on the old page can ask too, so wait for the new one before anything reads or clicks the notice.
    await page.eval(`window.awsHopOldPage = true; setTimeout(() => location.reload(), 0)`);
    await waitFor(() => page.eval(`!window.awsHopOldPage && Boolean(document.querySelector('aws-hop-guard'))`), 'the reloaded guard');
    return { page, tabId };
  };
  const landingNotice = `document.querySelector('aws-hop-guard')?.shadowRoot.querySelector('.notice p')?.textContent ?? null`;
  const wrong = await landedTab(devId);
  check('warns in a tab that landed in another account', await waitFor(() => wrong.page.eval(landingNotice), 'the notice').catch(() => null), 'You opened qa · shop-dev, but this tab is signed in to prod · shop-prod.');
  await wrong.page.eval(`document.querySelector('aws-hop-guard').shadowRoot.querySelector('.notice .dismiss').click()`);
  check('and dismissing it forgets the tab', await waitFor(async () => (await landingEntries()).every(([id]) => id !== wrong.tabId) || null, 'the forgotten tab').catch(() => false), true);
  await wrong.page.close();
  const right = await landedTab(prodId);
  check('stays quiet and forgets a tab that landed where it should', await waitFor(async () => (await landingEntries()).every(([id]) => id !== right.tabId) || null, 'the forgotten tab').catch(() => false), true);
  check('with no notice', await right.page.eval(landingNotice), null);
  await right.page.close();

  await options.eval(`document.getElementById('setting-confirmGuarded').click()`);
  await waitFor(() => options.eval(`chrome.storage.sync.get('settings').then((items) => items.settings?.confirmGuarded || null)`), 'the confirm setting');
  const prodUrl = 'https://111122223333.signin.aws.amazon.com/console';
  const prodTabs = async () => (await cdp.pageUrls()).filter((url) => url === prodUrl).length;
  const tabsBefore = await prodTabs();
  const confirmPopup = await cdp.open(`${base}/popup/popup.html`);
  await waitFor(() => confirmPopup.eval(`document.querySelectorAll('.row').length || null`), 'popup rows');
  const enter = () => confirmPopup.eval(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }))`);
  await confirmPopup.eval(`(() => {
    const search = document.getElementById('search');
    search.value = 'shop-prod';
    search.dispatchEvent(new Event('input'));
  })()`);
  await enter();
  await sleep(500);
  check('a protected account waits for a second Enter', [await confirmPopup.eval(`document.querySelector('.row.confirming .name')?.textContent`), await prodTabs()], ['shop-prod', tabsBefore]);
  await enter();
  check('and opens on it', await waitFor(async () => ((await prodTabs()) > tabsBefore ? true : null), 'the confirmed tab').catch(() => false), true);
  await options.eval(`document.getElementById('setting-confirmGuarded').click()`);

  await options.eval(`document.getElementById('setting-showRecent').click()`);
  check('turning the recent list off forgets it', await waitFor(
    () => options.eval(`chrome.storage.local.get('recentProfiles').then((items) => (items.recentProfiles ? null : 'cleared'))`),
    'the recent list to clear',
  ).catch(() => null), 'cleared');
  check('two settings changed back to back both stick', await options.eval(`chrome.storage.sync.get('settings').then(({ settings }) => [settings.confirmGuarded, settings.showRecent])`), [false, false]);

  const DARK_BG = 'rgb(15, 27, 42)';
  const pageTheme = `[document.documentElement.dataset.theme, getComputedStyle(document.body).backgroundColor]`;
  await choose(options, 'setting-theme', 'dark');
  check('the dark theme repaints the options page', await waitFor(async () => {
    const theme = await options.eval(pageTheme);
    return theme[0] === 'dark' ? theme : null;
  }, 'the dark theme').catch(() => options.eval(pageTheme)), ['dark', DARK_BG]);
  const darkPopup = await cdp.open(`${base}/popup/popup.html`);
  check('and the popup opens in it', await darkPopup.eval(pageTheme), ['dark', DARK_BG]);
  await darkPopup.close();
  await choose(options, 'setting-theme', 'light');
  check('and the light theme overrides a dark system', await waitFor(async () => {
    const theme = await options.eval(pageTheme);
    return theme[0] === 'light' ? theme : null;
  }, 'the light theme').catch(() => options.eval(pageTheme)), ['light', 'rgb(242, 243, 243)']);
  await choose(options, 'setting-theme', 'auto');
  // Headless Chrome reports the host's appearance, which is dark on some laptops and light on CI.
  const systemTheme = await options.eval(`matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'`);
  check(`the system setting follows the browser again (${systemTheme} here)`, await waitFor(async () => {
    const theme = await options.eval(pageTheme);
    return theme[0] === systemTheme ? theme : null;
  }, 'the system theme').catch(() => options.eval(pageTheme)), [systemTheme, systemTheme === 'dark' ? DARK_BG : 'rgb(242, 243, 243)']);

  const applied = await options.eval(`(async () => {
    const { settings } = await chrome.storage.sync.get('settings');
    const box = document.getElementById('import-result');
    box.hidden = true;
    document.getElementById('import-text').value = JSON.stringify({ format: 'aws-hop', version: 1, profiles: [], settings: { ...settings, theme: 'dark' } });
    document.getElementById('import-merge').click();
    for (let i = 0; i < 50 && box.hidden; i += 1) await new Promise((r) => setTimeout(r, 100));
    document.getElementById('import-text').value = '';
    return [box.firstChild.textContent, (await chrome.storage.sync.get('settings')).settings.theme];
  })()`);
  check('a JSON import can bring the settings saved in it', applied, ['Added 0, updated 0, 0 already in the list. Settings applied.', 'dark']);
  await choose(options, 'setting-theme', 'auto');

  console.log('Account list');
  const rowNames = () => options.eval(`[...document.querySelectorAll('.profile .name')].map((n) => n.textContent)`);
  const storedRows = () => options.eval(`chrome.storage.sync.get(null).then((items) => items.profileOrder.map((id) => items['profile:' + id]).map((p) => [p.name, p.group, p.guarded]))`);
  const storedBecome = (expected, what) => waitFor(async () => {
    const rows = await storedRows();
    return JSON.stringify(rows) === JSON.stringify(expected) ? rows : null;
  }, what).catch(() => storedRows());
  const searchList = (text) => options.eval(`(() => {
    const box = document.getElementById('list-search');
    box.value = ${JSON.stringify(text)};
    box.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);

  await searchList('shop');
  check('searching the list filters it and locks the order', await options.eval(`({
    rows: [...document.querySelectorAll('.profile .name')].map((n) => n.textContent),
    arrows: [...document.querySelectorAll('.profile [data-action="up"], .profile [data-action="down"]')].every((b) => b.disabled),
    handles: [...document.querySelectorAll('.profile .handle')].every((h) => h.classList.contains('off')),
    hint: !document.getElementById('reorder-hint').hidden,
  })`), { rows: ['shop-prod', 'shop-dev'], arrows: true, handles: true, hint: true });
  await searchList('no-such-account');
  check('says so when nothing matches', await options.eval(`[document.querySelectorAll('.profile').length, !document.getElementById('no-match').hidden]`), [0, true]);
  await searchList('');
  check('and lists everything again once cleared', [await rowNames(), await options.eval(`document.getElementById('reorder-hint').hidden`)], [['shop-prod', 'shop-dev', 'data-sso'], true]);

  const twinNote = await options.eval(`(async () => {
    document.querySelector('.profile [data-action="duplicate"]').click();
    const note = document.getElementById('duplicate-note');
    for (let i = 0; i < 20 && note.hidden; i += 1) await new Promise((r) => setTimeout(r, 50));
    const text = note.hidden ? null : note.textContent;
    document.getElementById('editor-cancel').click();
    return text;
  })()`);
  check('the editor warns when an account signs in to the same place as one in the list', twinNote, 'Signs in to the same place as "shop-prod", which is already in your list.');

  // Synthetic drag events: CDP's own drag input needs real coordinates on a visible page, and this checks the same handlers.
  const drag = (from, to, after) => options.eval(`(() => {
    const rows = [...document.querySelectorAll('.profile')];
    const source = rows[${from}];
    const target = rows[${to}];
    const box = target.getBoundingClientRect();
    const init = { bubbles: true, cancelable: true, dataTransfer: new DataTransfer(), clientY: ${after} ? box.bottom - 2 : box.top + 2 };
    source.querySelector('.handle').dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
    source.dispatchEvent(new DragEvent('dragstart', init));
    target.dispatchEvent(new DragEvent('dragover', init));
    target.dispatchEvent(new DragEvent('drop', init));
    source.dispatchEvent(new DragEvent('dragend', init));
  })()`);
  await drag(2, 0, false);
  check('dragging a row by its handle reorders the list', (await storedBecome([['data-sso', '', false], ['shop-prod', '', true], ['shop-dev', '', true]], 'the dragged order')).map(([name]) => name), ['data-sso', 'shop-prod', 'shop-dev']);
  await drag(0, 2, true);
  check('and dropping below a row puts it after', (await storedBecome([['shop-prod', '', true], ['shop-dev', '', true], ['data-sso', '', false]], 'the restored order')).map(([name]) => name), ['shop-prod', 'shop-dev', 'data-sso']);

  const picks = `[...document.querySelectorAll('.profile [data-action="select"]')]`;
  const selectionView = () => options.eval(`[getComputedStyle(document.getElementById('bulk-bar')).display === 'none' ? '' : document.getElementById('bulk-count').textContent,
    document.getElementById('select-all').checked, document.getElementById('select-all').indeterminate]`);
  await options.eval(`(() => {
    const picks = ${picks};
    picks[0].click();
    picks[2].dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, shiftKey: true }));
  })()`);
  check('Shift-click selects every row up to it', await selectionView(), ['Edit the 3 selected', true, false]);
  await options.eval(`${picks}[0].click()`);
  check('and the select-all box shows a partial selection', await selectionView(), ['Edit the 2 selected', false, true]);

  const bulk = (fields, button) => options.eval(`(() => {
    for (const [id, value] of Object.entries(${JSON.stringify(fields)})) document.getElementById(id).value = value;
    document.getElementById(${JSON.stringify(button)}).click();
  })()`);
  await bulk({ 'bulk-group': 'team' }, 'bulk-set-group');
  check('sets the group of every selected account at once', await storedBecome([['shop-prod', '', true], ['shop-dev', 'team', true], ['data-sso', 'team', false]], 'the bulk group'),
    [['shop-prod', '', true], ['shop-dev', 'team', true], ['data-sso', 'team', false]]);
  await bulk({}, 'bulk-protect');
  check('protects them', await storedBecome([['shop-prod', '', true], ['shop-dev', 'team', true], ['data-sso', 'team', true]], 'bulk protect'),
    [['shop-prod', '', true], ['shop-dev', 'team', true], ['data-sso', 'team', true]]);
  check('accounts in a group are listed under its heading', await options.eval(`[...document.querySelectorAll('#profile-list > li')]
    .map((li) => (li.classList.contains('group-head') ? '# ' + li.querySelector('.group-name').textContent : li.querySelector('.name').textContent))`),
  ['# No group', 'shop-prod', '# team', 'shop-dev', 'data-sso']);
  await options.eval(`(() => {
    document.querySelector('.group-head[data-group="team"] [data-action="rename-group"]').click();
    const input = document.querySelector('.group-rename');
    input.value = 'squad';
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  })()`);
  check('renaming a group renames it on every account', await storedBecome([['shop-prod', '', true], ['shop-dev', 'squad', true], ['data-sso', 'squad', true]], 'the rename'),
    [['shop-prod', '', true], ['shop-dev', 'squad', true], ['data-sso', 'squad', true]]);
  await waitFor(() => options.eval(`document.querySelector('.group-head[data-group="squad"] [data-action="group-color"]') || null`), 'the renamed heading');
  await options.eval(`(() => {
    const color = document.querySelector('.group-head[data-group="squad"] [data-action="group-color"]');
    color.value = '#123456';
    color.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  const groupColors = () => options.eval(`chrome.storage.sync.get(null).then((items) => items.profileOrder.map((id) => items['profile:' + id].color))`);
  check('a group color is saved on every account in it', await waitFor(async () => {
    const colors = await groupColors();
    return colors[1] === '#123456' ? colors : null;
  }, 'the group color').catch(() => groupColors()), [null, '#123456', '#123456']);
  await options.eval(`document.querySelector('.group-head[data-group="squad"] [data-action="ungroup"]').click()`);
  check('Ungroup takes every account out of the group, with the color it gave them', await waitFor(async () => {
    const [rows, colors] = [await storedRows(), await groupColors()];
    return rows.every(([, group]) => group === '') ? colors : null;
  }, 'the ungroup').catch(() => groupColors()), [null, null, null]);
  await bulk({}, 'bulk-unprotect');
  check('and unprotect lifts the protection', await storedBecome([['shop-prod', '', true], ['shop-dev', '', false], ['data-sso', '', false]], 'bulk clear'),
    [['shop-prod', '', true], ['shop-dev', '', false], ['data-sso', '', false]]);
  check('the selection survives the saves', await selectionView(), ['Edit the 2 selected', false, true]);
  await options.eval(`document.getElementById('bulk-clear').click()`);
  check('Clear selection hides the bulk bar', await selectionView(), ['', false, false]);

  await importAccounts(options, '[profile tmp-a]\naws_account_id = 121212121212\n\n[profile tmp-b]\naws_account_id = 131313131313');
  await options.eval(`document.getElementById('import-text').value = ''`);
  await searchList('tmp');
  await options.eval(`document.getElementById('select-all').click()`);
  check('select-all picks only the rows the search shows', await selectionView(), ['Edit the 2 selected', true, false]);
  await options.eval(`window.confirm = () => true; document.getElementById('bulk-delete').click()`);
  await searchList('');
  check('deletes the selected accounts at once', (await storedBecome([['shop-prod', '', true], ['shop-dev', '', false], ['data-sso', '', false]], 'the bulk delete')).map(([name]) => name),
    ['shop-prod', 'shop-dev', 'data-sso']);
  const undoText = () => options.eval(`document.getElementById('undo-bar').hidden ? '' : document.getElementById('undo-text').textContent`);
  check('and offers to undo it', await undoText(), 'Deleted tmp-a, tmp-b.');
  await options.eval(`document.getElementById('undo').click()`);
  const restored = [['shop-prod', '', true], ['shop-dev', '', false], ['data-sso', '', false], ['tmp-a', '', false], ['tmp-b', '', false]];
  check('Undo puts them back in their places', (await storedBecome(restored, 'the undo')).map(([name]) => name), restored.map(([name]) => name));
  await options.eval(`document.querySelector('.profile:nth-child(4) [data-action="delete"]').click()`);
  await storedBecome([['shop-prod', '', true], ['shop-dev', '', false], ['data-sso', '', false], ['tmp-b', '', false]], 'the single delete');
  check('a single delete offers undo too', await undoText(), 'Deleted tmp-a.');
  await options.eval(`document.getElementById('undo').click()`);
  check('and restores it between its neighbours', (await storedBecome(restored, 'the single undo')).map(([name]) => name), restored.map(([name]) => name));
  await searchList('tmp');
  await options.eval(`document.getElementById('select-all').click(); document.getElementById('bulk-delete').click()`);
  await searchList('');
  await storedBecome([['shop-prod', '', true], ['shop-dev', '', false], ['data-sso', '', false]], 'the cleanup');

  console.log('One account under IAM user sign-in and SSO');
  const twin = await importAccounts(options, '[profile data-sso]\naws_account_id = 777788889999');
  check('importing the other sign-in method keeps both', [twin.result, twin.rows], ['Added 1, updated 0, 0 already in the list.', ['shop-prod', 'shop-dev', 'data-sso', 'data-sso']]);
  await options.eval(`document.getElementById('import-text').value = ''`);
  const sessionsByMethod = () => options.eval(`Promise.all([chrome.storage.local.get(null), chrome.storage.sync.get(null)])
    .then(([local, sync]) => Object.fromEntries(sync.profileOrder.map((id) => sync['profile:' + id]).filter((p) => p.name === 'data-sso').map((p) => [p.provider, local['session:' + p.id]?.origin ?? null])))`);
  const IAM_SESSION = 'https://777788889999-wxyz5678.us-east-1.console.aws.amazon.com';
  const signedInAs = (origin, user) => cdp.open(`${origin}/console/home?delay=800&nav=${encodeURIComponent(JSON.stringify({ loginDisplayNameAccount: '777788889999', loginDisplayNameUser: user }))}`);
  const iamTab = await signedInAs(IAM_SESSION, 'jane');
  const ssoTab = await signedInAs(SESSION, 'AWSReservedSSO_ReadOnly_0123abcd4567ef89/jane');
  const bothSessions = { sso: SESSION, 'iam-user': IAM_SESSION };
  check('each method keeps its own console session', await waitFor(async () => {
    const found = await sessionsByMethod();
    return JSON.stringify(found) === JSON.stringify(bothSessions) ? found : null;
  }, 'both sessions').catch(() => sessionsByMethod()), bothSessions);
  const twinRows = await ssoTab.eval(`(async () => {
    const root = document.querySelector('aws-hop-guard').shadowRoot;
    root.querySelector('.pill').click();
    for (let i = 0; i < 40 && !root.querySelector('.menu'); i += 1) await new Promise((r) => setTimeout(r, 50));
    return [...root.querySelectorAll('.menu .row')].map((row) => [row.querySelector('.name').textContent, row.querySelector('.meta').textContent].filter(Boolean).join(' / ')).filter((row) => row.includes('data-sso'));
  })()`);
  check('and the console menu tells them apart, with the tag carried over', twinRows, ['test · data-sso · SSO / current', 'test · data-sso · IAM']);
  await iamTab.close();
  await ssoTab.close();

  console.log('Korean');
  await choose(options, 'setting-language', 'ko');
  check('the options page switches without a reload', await waitFor(() => options.eval(`document.querySelector('[data-i18n="options.accounts"]').textContent === '계정' && document.title`), 'Korean options').catch(() => null), 'AWS Hop 설정');
  const koGuard = await waitFor(async () => ((await unknown.page.eval(GUARD))?.label === '목록에 없는 계정' ? unknown.page.eval(GUARD) : null), 'the Korean guard').catch(() => null);
  check('open console tabs switch too', koGuard?.tooltip, 'AWS Hop: 목록에 없는 계정 (9999-9999-9999). 멀티 세션 URL에서 감지했습니다. 클릭하면 다른 계정으로 전환할 수 있습니다.');
  const koPopup = await cdp.open(`${base}/popup/popup.html`);
  check('the popup opens in Korean', await waitFor(() => koPopup.eval(`document.getElementById('search').placeholder === '계정 검색' && document.documentElement.lang`), 'Korean popup').catch(() => null), 'ko');

  console.log('Errors');
  check('no page exceptions, console errors or guard start-up warnings', cdp.problems, []);
}

/* ---------- main ---------- */

const work = mkdtempSync(join(tmpdir(), 'aws-hop-e2e-'));
let chrome;
let server;
try {
  const binary = chromeBinary();
  console.log(`Browser: ${binary}`);
  server = await startServer(certificate(work));
  const launched = await launchChrome(binary, join(work, 'profile'), server.address().port);
  chrome = launched.chrome;
  const cdp = await Cdp.connect(launched.url);
  await run(cdp);
  cdp.ws.close();
} catch (error) {
  failures += 1;
  console.error(`\n${error.stack ?? error}`);
} finally {
  chrome?.kill();
  server?.close();
  await sleep(300);
  rmSync(work, { recursive: true, force: true });
}

console.log(failures ? `\n${failures} check(s) failed` : '\nAll end-to-end checks passed');
process.exit(failures ? 1 : 0);
