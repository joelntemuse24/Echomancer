import { constants, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { computeInputs, readLive, rootDir, run, safeCommandError, summary, targets, wrangler } from './changed-targets.mjs';

const gitSha = /^[a-f0-9]{40}$/;
const workerVersion = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const dnsLabel = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const MODAL_SMOKE_MS = 10 * 60_000;
const EXTRACT_SMOKE_MS = 45_000;
const METADATA_WAIT_MS = 60_000;
const transientHttp = new Set([408, 429, 500, 502, 503, 504]);
const recoveryGuide = 'https://github.com/joelntemuse24/Echomancer/blob/main/DEPLOYMENT.md#recover-from-a-failed-deploy';

class PublishError extends Error {}

function requireEnv(env, names) {
  for (const name of names) {
    if (!env[name]?.trim()) throw new PublishError(`Missing ${name}.`);
  }
}

function cleanOutput(output) {
  return output.replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\u001b\[[0-?]*[ -/]*[@-~]/g, '');
}

function modalHost(url, target) {
  // Modal 1.6.1 reports regional hosts (<label>.<region>.modal.run, e.g.
  // us-east) as well as the older bare <label>.modal.run. Exactly one label
  // plus at most one region label may precede modal.run: extra labels,
  // suffixes, paths, queries, ports, and userinfo all fail this anchored
  // pattern, as do non-https URLs.
  const match = /^https:\/\/([a-z0-9-]+)(?:\.([a-z0-9-]+))?\.modal\.run\/?$/.exec(url);
  if (!match || !dnsLabel.test(match[1])) return false;
  if (match[2] !== undefined && !dnsLabel.test(match[2])) return false;
  const separator = match[1].indexOf('--');
  if (separator < 1 || !dnsLabel.test(match[1].slice(0, separator))) return false;
  const prefix = `${target.app}-`;
  const label = match[1].slice(separator + 2);
  return label.startsWith(prefix) && label.length > prefix.length;
}

function normalizeEndpointMethod(name) {
  return name.trim().replace(/\.$/, '').toLowerCase().replace(/[._]/g, '-');
}

export function modalDeploymentSkipped(output) {
  if (typeof output !== 'string') return false;
  return /Deployment skipped:\s*no\s+changes\s+detected\b/i.test(cleanOutput(output));
}

// Strip Rich tree decoration (indentation, box-drawing markers, and the
// leading check mark) from one output line, leaving its text content.
function stripTree(line) {
  let text = line.replace(/^\s+/, '');
  for (;;) {
    const stripped = text.replace(/^[│├└┌─┬─✓]+[ \t]*/, '');
    if (stripped === text) return text;
    text = stripped.replace(/^\s+/, '');
  }
}

function isUrlFragment(token) {
  return token === ''
    || /^https?:?\/?\/?$/.test(token)
    || (/^https:\/\/[a-z0-9.\-]*$/.test(token) && !token.endsWith('.modal.run'));
}

// Read the first whitespace-separated token starting at `initial`, joining
// continuation lines while it is still a URL fragment. Rich wraps a long
// line by breaking it across indented lines with no separator, so fragments
// join directly; a completed token (one ending in .modal.run, or any token
// that is not a plausible fragment, such as one carrying a path, query, or
// userinfo) is returned as-is for modalHost to accept or reject.
function readWrappedUrl(initial, lines, nextIndex) {
  let joined = (initial ?? '').trim();
  let index = nextIndex;
  for (;;) {
    const token = joined.split(/\s+/)[0] ?? '';
    if (token && !isUrlFragment(token)) return token;
    if (index >= lines.length) return token;
    const next = lines[index];
    if (!next.trim() || !/^[ \t│]/.test(next)) return token;
    const content = stripTree(next);
    if (/^(?:Created (?:Function|web)\b|✓|View Deployment\b|App deployed\b)/.test(content)) return token;
    joined += content.trimStart();
    index++;
  }
}

const uniqueModalEndpointError = 'Could not identify a unique Modal HTTPS endpoint for the deployed method.';

function parseModalEndpoint(output, target) {
  const text = cleanOutput(output);
  const urls = new Set();
  const candidates = new Set();
  const add = (url) => {
    const token = typeof url === 'string' ? url.trim() : '';
    if (!token) return;
    candidates.add(token);
    if (modalHost(token, target)) urls.add(new URL(token).origin);
  };
  // Older format: "Created web function <method> => <url>" and "Created web
  // endpoint for <Class.method> => <url>". A Rich row may wrap at the arrow
  // or inside the URL. Only continuation lines can be joined, and the
  // displayed method must match the target.
  const rows = text.split(/(?=Created web (?:function|endpoint for)\b)/);
  for (const record of rows) {
    const match = /^Created web (?:function|endpoint for)\s+([\w.]+)\s*=>\s*(?:│[ \t]+)?([^\r\n]*(?:\r?\n[ \t│]+[^\r\n]*)*)/.exec(record);
    if (!match || normalizeEndpointMethod(match[1]) !== target.endpoint) continue;
    let joined = '';
    for (const line of match[2].split(/\r?\n[ \t│]+/)) {
      joined += line.replace(/[ \t]*│$/, '');
      const [url] = joined.split(/\s+/);
      if (/^(?:https:\/\/[a-z0-9.-]*|https?:?\/?\/?)$/.test(url) && !url.endsWith('.modal.run')) continue;
      add(url);
      break;
    }
  }
  // Modal 1.6.1 tree format. A plain function prints its method on the
  // "Created Function" line and the URL alone on the next indented child
  // line; a class method prints a wildcard "Created Function <Class>.*."
  // line whose child names the concrete "<Class.method> ->" and the URL
  // (possibly wrapped across indented lines) below it. An unwrapped deploy
  // may keep the arrow and URL on the method line itself.
  const lines = text.split(/\r?\n/);
  for (let index = 0; index < lines.length; index++) {
    const line = stripTree(lines[index]);
    const created = /^Created Function\s+(\S+)(?:\s+(.*))?$/.exec(line);
    if (created) {
      const method = created[1];
      const rest = (created[2] ?? '').trim();
      const arrow = /^(?:->|=>)\s*(.*)$/.exec(rest);
      if (arrow) {
        if (normalizeEndpointMethod(method) === target.endpoint) add(readWrappedUrl(arrow[1], lines, index + 1));
        continue;
      }
      if (rest && /^https?:\/\//.test(rest)) {
        if (normalizeEndpointMethod(method) === target.endpoint) add(readWrappedUrl(rest, lines, index + 1));
        continue;
      }
      if (rest || method.includes('*') || normalizeEndpointMethod(method) !== target.endpoint) continue;
      // The URL is a child line of this function. Scan indented child lines
      // until the next top-level row; a child method arrow belongs to the
      // class case and is handled when that line is reached.
      for (let child = index + 1; child < lines.length; child++) {
        const raw = lines[child];
        if (!raw.trim()) break;
        const childLine = stripTree(raw);
        if (/^(?:Created (?:Function|web)\b|App deployed\b|Deployment skipped\b|View Deployment\b)/.test(childLine)) break;
        if (!/^[ \t│└├]/.test(raw)) break;
        const childArrow = /^([\w.*]+)\s*(?:->|=>)\s*(.*)$/.exec(childLine);
        if (childArrow) break;
        const urlAt = childLine.indexOf('https://');
        const httpAt = childLine.indexOf('http://');
        const at = urlAt >= 0 ? urlAt : httpAt;
        if (at < 0) continue;
        add(readWrappedUrl(childLine.slice(at), lines, child + 1));
        break;
      }
      continue;
    }
    if (/^Created web\b/.test(line)) continue; // handled by the older-format pass above
    const childArrow = /^([\w.*]+)\s*(?:->|=>)\s*(.*)$/.exec(line);
    if (childArrow && normalizeEndpointMethod(childArrow[1]) === target.endpoint) {
      add(readWrappedUrl(childArrow[2], lines, index + 1));
    }
  }
  return { urls, candidates };
}

export function modalEndpoint(output, target) {
  const { urls, candidates } = parseModalEndpoint(output, target);
  // A URL the deploy printed for this method must be valid and unambiguous:
  // an invalid printed candidate is never hidden by a later valid one.
  if (!candidates.size || urls.size !== 1 || [...candidates].some((candidate) => !modalHost(candidate, target))) {
    throw new PublishError(uniqueModalEndpointError);
  }
  return [...urls][0];
}

function extractEndpoint(output, target, fallback) {
  const urls = new Set();
  for (const [, url, app, account] of cleanOutput(output).matchAll(/^\s*(https:\/\/([a-z0-9-]+)\.([a-z0-9-]+)\.workers\.dev)\/?\s*$/gm)) {
    if (app === target.app && dnsLabel.test(account)) urls.add(url);
  }
  if (urls.size === 1) return [...urls][0];
  if (urls.size === 0 && fallback && /^https:\/\/[a-z0-9-]+(?:\.[a-z0-9-]+)+\/?$/.test(fallback)) return fallback;
  throw new PublishError('Could not identify the production extract URL.');
}

// Report a failed stage with its safe command category (for example
// "CLI error (exit 1)" or "CLI setup error") when the failure came from a
// provider command, instead of only "<label> failed.". Raw CLI stderr and
// messages may contain credentials, so they are never included: commands run
// through changed-targets carry a category from a fixed list, and anything
// else exec-shaped is reclassified through safeCommandError, which selects
// a category from stderr without reproducing it.
function stageError(label, error) {
  if (error instanceof PublishError) return error;
  const category = typeof error?.category === 'string' ? error.category.trim() : '';
  if (category && /^[A-Za-z][A-Za-z ]{0,48}$/.test(category)) {
    const exitCode = Number.isInteger(error?.exitCode) ? error.exitCode
      : Number.isInteger(error?.status) ? error.status : undefined;
    return new PublishError(`${label} failed: ${category}${exitCode === undefined ? '' : ` (exit ${exitCode})`}.`);
  }
  if (error && typeof error === 'object' && ('stderr' in error || 'status' in error || 'code' in error || 'exitCode' in error)) {
    return new PublishError(safeCommandError(label, error).message);
  }
  return new PublishError(`${label} failed.`);
}

function stage(label, work) {
  try {
    return work();
  } catch (error) {
    throw stageError(label, error);
  }
}

const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

// Modal 1.6.1 prints no web URL when a class uses a GPU fallback list
// (gpu=[...]); the endpoint still exists in the deployed function metadata.
// Derive the one function to query from the deploy's "Created Function"
// lines: a wildcard class token ("GpuSpeaker.*.") whose class prefix matches
// the target endpoint, a concrete "<Class.method>" token that normalizes to
// the endpoint, or a plain function token that does. Other functions in the
// same app (e.g. CPU `work`, Sowell exporters) do not match and are ignored.
function modalFunctionQuery(output, target) {
  const byName = new Map();
  const addCandidate = (candidate) => {
    const existing = byName.get(candidate.name);
    if (!existing) {
      byName.set(candidate.name, candidate);
      return;
    }
    if (candidate.method && existing.method && candidate.method !== existing.method) existing.ambiguous = true;
    else if (candidate.method) existing.method = candidate.method;
  };
  for (const rawLine of cleanOutput(output).split(/\r?\n/)) {
    const created = /^Created Function\s+(\S+)(?:\s+(.*))?$/.exec(stripTree(rawLine));
    if (!created) continue;
    const token = created[1].replace(/\.$/, '');
    if (token.endsWith('.*')) {
      const className = token.slice(0, -2);
      if (!/^[\w]+$/.test(className)) continue;
      if (!target.endpoint.startsWith(`${normalizeEndpointMethod(className)}-`)) continue;
      addCandidate({ name: token, kind: 'class', className });
    } else if (token.includes('.')) {
      const dot = token.indexOf('.');
      const className = token.slice(0, dot);
      const method = token.slice(dot + 1);
      if (!/^[\w]+$/.test(className) || !/^[\w]+$/.test(method)) continue;
      if (normalizeEndpointMethod(token) !== target.endpoint) continue;
      addCandidate({ name: `${className}.*`, kind: 'class', className, method });
    } else {
      if (!/^[\w]+$/.test(token) || normalizeEndpointMethod(token) !== target.endpoint) continue;
      addCandidate({ name: token, kind: 'plain' });
    }
  }
  if (byName.size !== 1) throw new PublishError(uniqueModalEndpointError);
  const [candidate] = byName.values();
  if (candidate.ambiguous) throw new PublishError(uniqueModalEndpointError);
  return candidate;
}

function modalEndpointFromMetadata(output, target, query) {
  let metadata;
  try {
    metadata = JSON.parse(output);
  } catch {
    throw new PublishError(uniqueModalEndpointError);
  }
  if (!isRecord(metadata)) throw new PublishError(uniqueModalEndpointError);
  let url;
  if (query.kind === 'class') {
    if (!isRecord(metadata.method_details)) throw new PublishError(uniqueModalEndpointError);
    // Exact method matching: a concrete deploy token names its method; a
    // wildcard names only the class, so the method is the one metadata key
    // whose "<Class.method>" normalizes to the target endpoint.
    const methods = query.method
      ? (Object.hasOwn(metadata.method_details, query.method) ? [query.method] : [])
      : Object.keys(metadata.method_details)
        .filter((method) => normalizeEndpointMethod(`${query.className}.${method}`) === target.endpoint);
    if (methods.length !== 1 || !isRecord(metadata.method_details[methods[0]])) {
      throw new PublishError(uniqueModalEndpointError);
    }
    url = metadata.method_details[methods[0]].web_url;
  } else {
    if (!isRecord(metadata.web_info)) throw new PublishError(uniqueModalEndpointError);
    url = metadata.web_info.web_url;
  }
  if (typeof url !== 'string' || !modalHost(url, target)) throw new PublishError(uniqueModalEndpointError);
  return new URL(url).origin;
}

// Resolve the smoke-test endpoint for a Modal deploy. A URL printed for the
// target method wins and is validated by modalEndpoint as before; only when
// the deploy printed no candidate for the method at all is the endpoint read
// from the deployed function metadata through the injected command runner.
// Raw CLI output is never reported: command failures go through stageError.
export function resolveModalEndpoint(output, target, { command = run, root = rootDir, env } = {}) {
  if (parseModalEndpoint(output, target).candidates.size) return modalEndpoint(output, target);
  const query = modalFunctionQuery(output, target);
  const metadata = stage('Modal function info', () => command(
    'modal', ['function', 'info', `${target.app}/${query.name}`, '--json'], { cwd: root, env },
  ));
  if (typeof metadata !== 'string') throw new PublishError(uniqueModalEndpointError);
  return modalEndpointFromMetadata(metadata, target, query);
}

async function pack(target, root, { env, dry, deploy, command }) {
  const folder = path.join(root, 'voices', 'sowell');
  const manifest = stage('Read Walter pack manifest', () => JSON.parse(readFileSync(path.join(folder, 'manifest.json'), 'utf8')));
  if (!/^[a-zA-Z0-9_-]+\.pt$/.test(manifest.packFile ?? '') || !/^[a-f0-9]{64}$/.test(manifest.sha256 ?? '')) {
    throw new PublishError('Walter pack manifest has an invalid filename or checksum.');
  }
  requireEnv(env, ['MODAL_TOKEN_ID', 'MODAL_TOKEN_SECRET']);
  const volume = 'echomancer-deploy-assets';
  const remote = `/voices/sowell/${manifest.packFile}`;
  const temp = mkdtempSync(path.join(tmpdir(), 'echomancer-pack-'));
  try {
    const source = path.join(temp, manifest.packFile);
    stage('Download Walter pack from Modal volume', () => command('modal', ['volume', 'get', volume, remote, source], { cwd: root, env }));
    stage('Verify Walter pack checksum', () => {
      writeFileSync(path.join(temp, 'pack.sha256'), `${manifest.sha256}  ${manifest.packFile}\n`);
      command('sha256sum', ['-c', 'pack.sha256'], { cwd: temp, env });
    });
    if (dry) return;
    const destination = path.join(folder, manifest.packFile);
    stage('Stage Walter pack for Modal image in a clean checkout', () => {
      writeFileSync(destination, readFileSync(source), { mode: 0o600, flag: constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL });
    });
    try {
      return await deploy(target);
    } finally {
      rmSync(destination, { force: true });
    }
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

async function discard(response) {
  try { await response.body?.cancel(); } catch { /* Ignore transport errors after headers. */ }
}

async function json(response, label) {
  try { return await response.json(); } catch { throw new PublishError(`${label} returned invalid JSON.`); }
}

async function probe(fetcher, url, { method = 'POST', token, warm = false, timeout }) {
  const headers = {};
  if (method === 'POST') headers['content-type'] = 'application/json';
  if (token) headers.authorization = `Bearer ${token}`;
  try {
    return await fetcher(url, {
      method, headers, redirect: 'manual',
      body: method === 'POST' ? JSON.stringify(warm ? { warm: true } : {}) : undefined,
      signal: AbortSignal.timeout(timeout),
    });
  } catch {
    return null;
  }
}

async function poll(label, attempt, { budget, now = () => performance.now(), pause = delay, report = () => {} }) {
  const deadline = now() + budget;
  let last = 'no response';
  let wait = 2000;
  while (now() < deadline) {
    const outcome = await attempt(Math.max(1, Math.ceil(deadline - now())));
    if ('value' in outcome) {
      if (now() <= deadline) return outcome.value;
      last = 'response arrived after the deadline';
      break;
    }
    last = outcome.retry;
    const remaining = deadline - now();
    if (remaining <= 0) break;
    report(`${label}: retrying (${last}).`);
    await pause(Math.min(wait, remaining));
    wait = Math.min(wait * 2, 15_000);
  }
  throw new PublishError(`${label} timed out after ${budget / 1000}s: ${last}.`);
}

export async function smokeModal(target, url, token, { authOnly = false, fetcher = fetch, now, pause, report, budget = MODAL_SMOKE_MS } = {}) {
  if (!modalHost(url, target)) throw new PublishError('Invalid Modal smoke endpoint.');
  const authenticated = target.id === 'sowell' || !authOnly;
  if (authenticated && !token) throw new PublishError('Modal warm smoke requires a bearer token.');
  const label = authenticated ? 'Modal warm smoke' : 'Modal auth smoke';
  const expected = authenticated ? 200 : 401;
  await poll(label, async (remaining) => {
    const response = await probe(fetcher, url, {
      token: authenticated ? token : undefined, warm: authenticated, timeout: Math.min(160_000, remaining),
    });
    if (!response) return { retry: 'transport unavailable' };
    if (response.status !== expected) {
      await discard(response);
      if (response.status === 303 || transientHttp.has(response.status)) return { retry: `HTTP ${response.status}` };
      throw new PublishError(`${label} expected HTTP ${expected}; got ${response.status}.`);
    }
    const body = await json(response, label);
    if (!authenticated) {
      if (body?.ok !== false || body?.error !== 'unauthorized') throw new PublishError(`${label} did not return the unauthorized contract.`);
      return { value: true };
    }
    if (target.id === 'sowell' && response.headers.get('x-kokoro-runtime') !== 'onnx') {
      throw new PublishError(`${label} did not report the ONNX runtime.`);
    }
    if (target.id === 'sowell' && body?.ok === true && body.state === 'busy') return { retry: 'no free lane' };
    const warmed = target.id === 'omnivoice' ? body?.warm === true : body?.state === 'warm';
    if (body?.ok !== true || !warmed) throw new PublishError(`${label} did not return the warm contract.`);
    return { value: true };
  }, { budget, now, pause, report });
}

async function smokeExtract(url, fetcher, retryOptions) {
  for (const [method, expected] of [['GET', 405], ['POST', 401]]) {
    const label = `Extract smoke ${method}`;
    await poll(label, async (remaining) => {
      const response = await probe(fetcher, url, { method, timeout: Math.min(10_000, remaining) });
      if (!response) return { retry: 'transport unavailable' };
      if (response.status !== expected) {
        await discard(response);
        if (response.status === 404 || transientHttp.has(response.status)) return { retry: `HTTP ${response.status}` };
        throw new PublishError(`${label} expected HTTP ${expected}; got ${response.status}.`);
      }
      if (method === 'GET') await discard(response);
      else if ((await json(response, label))?.error !== 'Unauthorized') {
        throw new PublishError('Extract auth smoke did not return the Unauthorized contract.');
      }
      return { value: true };
    }, { ...retryOptions, budget: EXTRACT_SMOKE_MS });
  }
}

export async function publish(target, {
  root = rootDir, env = process.env, command = run, wrangle = wrangler, live = readLive,
  inputs = computeInputs, fetcher = fetch, now, pause = delay, report = console.log,
  summarize = summary,
} = {}) {
  const sha = env.DEPLOY_SHA;
  const dry = env.DEPLOY_DRY_RUN === 'true';
  const retryOptions = { now, pause, report };
  let publishAttempted = false;
  let result;
  const steps = [];
  try {
    if (!gitSha.test(sha ?? '')) throw new PublishError('DEPLOY_SHA must be a full lowercase Git commit SHA.');
    if (!['false', 'true'].includes(env.DEPLOY_DRY_RUN)) throw new PublishError('DEPLOY_DRY_RUN must be explicitly set to true or false.');
    if (stage('Read checkout SHA', () => command('git', ['rev-parse', 'HEAD'], { cwd: root }).trim()) !== sha) {
      throw new PublishError('Checkout does not match DEPLOY_SHA.');
    }
    const provider = target.kind === 'modal';
    if (dry) {
      if (target.pack) {
        await pack(target, root, { env, dry, command });
        steps.push('Walter pack checksum verified.');
      }
      if (!provider) {
        try { await inputs(target, root); } catch (error) { throw stageError('Wrangler dry-run bundle', error); }
        steps.push('Wrangler dry-run bundle verified.');
      }
      result = 'Dry run passed; no deployment or endpoint smoke was attempted.';
      return;
    }

    const authOnly = provider && target.id !== 'sowell' && env.DEPLOY_MODAL_AUTH_ONLY === 'true';
    requireEnv(env, provider ? ['MODAL_TOKEN_ID', 'MODAL_TOKEN_SECRET'] : ['CLOUDFLARE_API_TOKEN', 'CLOUDFLARE_ACCOUNT_ID']);
    let token;
    if (provider && !authOnly) {
      requireEnv(env, [target.tokenEnv]);
      token = env[target.tokenEnv].trim();
      if (!/^[\x21-\x7e]+$/.test(token)) throw new PublishError(`Invalid bearer token format in ${target.tokenEnv}.`);
    }
    const childEnv = { ...env, ...target.env, COLUMNS: '512', NO_COLOR: '1', PYTHONIOENCODING: 'utf-8' };
    if (target.tokenEnv) delete childEnv[target.tokenEnv];
    if (target.id === 'sowell') {
      delete childEnv.DREW_ONNX_DIR;
      delete childEnv.ARTHUR_ONNX_DIR;
    }
    const modalDeploy = () => stage('Modal deploy', () => command('modal', ['deploy', '--name', target.app, '--tag', sha, target.path], { cwd: root, env: childEnv }));
    const previous = live(target, root);
    const validVersion = provider ? /^v\d+$/ : workerVersion;
    const previousVersion = validVersion.test(previous?.version ?? '') ? previous.version : 'unavailable (inspect provider history)';
    report(`${target.app}: Previous live version: ${previousVersion}.`);
    summarize(`### ${target.app} recovery reference\n\nPrevious live version: ${previousVersion}. If the job is interrupted during publish or verification, check live traffic and follow [operator recovery](${recoveryGuide}).`);
    const deploy = () => {
      publishAttempted = true;
      return provider ? modalDeploy() : stage('Wrangler deploy', () => wrangle(
        ['deploy', '--tag', sha, '--message', sha], { cwd: path.join(root, target.path), env: childEnv },
      ));
    };
    const deployment = target.pack ? await pack(target, root, { env: childEnv, dry, deploy, command }) : deploy();
    steps.push('Provider deploy command succeeded.');
    // A no-op Modal deploy ("Deployment skipped: no changes detected!")
    // exits 0 without recording the new --tag, because the live app already
    // matches this commit's definition exactly. Keep that live version
    // instead of requiring its older tag to equal DEPLOY_SHA; the endpoint
    // is still parsed and smoke-tested below.
    const skippedNoChanges = provider && modalDeploymentSkipped(deployment);

    const versionId = provider ? null : /^\s*Current Version ID:\s*([a-f0-9-]+)\s*$/im.exec(cleanOutput(deployment))?.[1];
    if (!provider && !workerVersion.test(versionId ?? '')) throw new PublishError('Wrangler output did not include a valid deployed version ID.');
    const row = await poll('Provider deployment verification', (remaining) => {
      let current;
      try {
        const calls = provider ? 1 : 2;
        current = live(target, root, { timeout: Math.min(15_000, Math.max(1, Math.floor(remaining / calls))) });
      } catch (error) {
        return { retry: error.message };
      }
      if (!validVersion.test(current?.version ?? '')) return { retry: 'no valid single live version reported' };
      if (provider && !skippedNoChanges && current.tag !== sha) return { retry: 'live Modal tag did not match DEPLOY_SHA' };
      if (!provider && current.version.toLowerCase() !== versionId.toLowerCase()) {
        return { retry: 'live Cloudflare version did not match the deployed version' };
      }
      if (!provider && current.tag !== sha && current.message !== sha) {
        return { retry: 'live Cloudflare version tag and message did not match DEPLOY_SHA' };
      }
      return { value: current };
    }, { ...retryOptions, budget: METADATA_WAIT_MS });
    if (provider) {
      steps.push(`Live Modal version: ${row.version}.`);
      steps.push(skippedNoChanges
        ? 'Modal reported no changes, so the live version was kept.'
        : 'Live Modal tag verified.');
      await smokeModal(target, resolveModalEndpoint(deployment, target, { command, root, env: childEnv }), token, { ...retryOptions, authOnly, fetcher });
      if (authOnly) steps.push('Modal smoke confirmed the unauthenticated HTTP 401 contract (auth-only mode).');
    } else {
      const labels = [row.tag === sha && 'tag', row.message === sha && 'message'].filter(Boolean);
      steps.push(`Live Cloudflare version: ${row.version}.`, `Live Cloudflare version ${labels.join(' and ')} verified.`);
      await smokeExtract(extractEndpoint(deployment, target, env.EXTRACT_WORKER_URL), fetcher, retryOptions);
    }
    result = 'Deployment and endpoint smoke passed.';
  } catch (error) {
    const reason = error instanceof PublishError ? error.message : 'Check target setup and provider availability.';
    result = `Failed: ${reason}`;
    if (publishAttempted) steps.push(`Traffic may have switched. Confirm the live version and follow [operator recovery](${recoveryGuide}); the workflow does not roll back automatically.`);
    throw new PublishError(reason);
  } finally {
    const lines = [...steps, result];
    for (const line of lines) report(`${target.app}: ${line}`);
    summarize([`### ${target.app}`, ...(gitSha.test(sha ?? '') ? [`Commit: \`${sha}\``] : []), '', ...lines.map((line) => `- ${line}`)].join('\n'));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [id, ...extra] = process.argv.slice(2);
  const target = targets.find((item) => item.id === id);
  if (!target || extra.length) {
    console.error('Usage: node scripts/deploy/publish.mjs <target-id>');
    process.exitCode = 1;
  } else {
    try { await publish(target); } catch { process.exitCode = 1; }
  }
}
