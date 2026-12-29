import { constants, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { computeInputs, readLive, rootDir, run, summary, targets, wrangler } from './changed-targets.mjs';

const gitSha = /^[a-f0-9]{40}$/;
const workerVersion = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const dnsLabel = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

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
  const match = /^https:\/\/([a-z0-9-]+)\.modal\.run\/?$/.exec(url);
  if (!match || !dnsLabel.test(match[1])) return false;
  const separator = match[1].indexOf('--');
  if (separator < 1 || !dnsLabel.test(match[1].slice(0, separator))) return false;
  const prefix = `${target.app}-`;
  const label = match[1].slice(separator + 2);
  return label.startsWith(prefix) && label.length > prefix.length;
}

export function modalEndpoint(output, target) {
  const text = cleanOutput(output);
  const urls = new Set();
  // A Rich row may wrap at the arrow or inside the URL. Only continuation
  // lines can be joined, and the displayed method must match the target.
  const rows = text.split(/(?=Created web (?:function|endpoint for)\b)/);
  for (const record of rows) {
    const match = /^Created web (?:function|endpoint for)\s+([\w.]+)\s*=>\s*(?:│[ \t]+)?([^\r\n]*(?:\r?\n[ \t│]+[^\r\n]*)*)/.exec(record);
    if (!match || match[1].toLowerCase().replace(/[._]/g, '-') !== target.endpoint) continue;
    let joined = '';
    for (const line of match[2].split(/\r?\n[ \t│]+/)) {
      joined += line.replace(/[ \t]*│$/, '');
      const [url] = joined.split(/\s+/);
      if (/^(?:https:\/\/[a-z0-9.-]*|https?:?\/?\/?)$/.test(url) && !url.endsWith('.modal.run')) continue;
      if (modalHost(url, target)) urls.add(new URL(url).origin);
      break;
    }
  }
  if (urls.size !== 1) {
    throw new PublishError('Could not identify a unique Modal HTTPS endpoint for the deployed method.');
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

function stage(label, work) {
  try {
    return work();
  } catch (error) {
    if (error instanceof PublishError) throw error;
    throw new PublishError(`${label} failed.`);
  }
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

async function probe(fetcher, url, { method = 'POST', token, warm = false } = {}) {
  const headers = {};
  if (method === 'POST') headers['content-type'] = 'application/json';
  if (token) headers.authorization = `Bearer ${token}`;
  return fetcher(url, {
    method, headers, redirect: 'manual',
    body: method === 'POST' ? JSON.stringify(warm ? { warm: true } : {}) : undefined,
    signal: AbortSignal.timeout(160_000),
  });
}

export async function smokeModal(target, url, token, { authOnly = false, fetcher = fetch, pause = delay, report = () => {} } = {}) {
  if (!modalHost(url, target)) throw new PublishError('Invalid Modal smoke endpoint.');
  const authenticated = target.id === 'sowell' || !authOnly;
  if (authenticated && !token) throw new PublishError('Modal warm smoke requires a bearer token.');
  const label = authenticated ? 'Modal warm smoke' : 'Modal auth smoke';
  const expected = authenticated ? 200 : 401;
  let wait = 2000;
  for (;;) {
    let response;
    try { response = await probe(fetcher, url, { token: authenticated ? token : undefined, warm: authenticated }); } catch { /* Retry cold-start transport failures. */ }
    if (response && ![303, 408, 429, 500, 502, 503, 504].includes(response.status)) {
      if (response.status !== expected) {
        await discard(response);
        throw new PublishError(`${label} expected HTTP ${expected}; got ${response.status}.`);
      }
      const body = await json(response, label);
      if (!authenticated) {
        if (body?.ok !== false || body?.error !== 'unauthorized') throw new PublishError(`${label} did not return the unauthorized contract.`);
        return;
      }
      if (target.id === 'sowell' && response.headers.get('x-kokoro-runtime') !== 'onnx') {
        throw new PublishError(`${label} did not report the ONNX runtime.`);
      }
      if (target.id === 'sowell' && body?.ok === true && body.state === 'busy') {
        report(`${label} waiting for a free lane.`);
      } else {
        const warmed = target.id === 'omnivoice' ? body?.warm === true : body?.state === 'warm';
        if (body?.ok !== true || !warmed) throw new PublishError(`${label} did not return the warm contract.`);
        return;
      }
    } else {
      if (response) await discard(response);
      report(`${label} waiting for startup (${response ? `HTTP ${response.status}` : 'transport unavailable'}).`);
    }
    await pause(wait);
    wait = Math.min(wait * 2, 15_000);
  }
}

async function smokeExtract(url, fetcher) {
  async function request(method) {
    try { return await probe(fetcher, url, { method }); } catch {
      throw new PublishError(`Extract smoke ${method} could not reach the endpoint.`);
    }
  }
  const get = await request('GET');
  await discard(get);
  if (get.status !== 405) throw new PublishError(`Extract smoke expected GET HTTP 405; got ${get.status}.`);
  const post = await request('POST');
  if (post.status !== 401) {
    await discard(post);
    throw new PublishError(`Extract smoke expected POST HTTP 401; got ${post.status}.`);
  }
  if ((await json(post, 'Extract auth smoke'))?.error !== 'Unauthorized') {
    throw new PublishError('Extract auth smoke did not return the Unauthorized contract.');
  }
}

export async function publish(target, {
  root = rootDir, env = process.env, command = run, wrangle = wrangler, live = readLive,
  inputs = computeInputs, fetcher = fetch, pause = delay, report = console.log,
  summarize = summary,
} = {}) {
  const sha = env.DEPLOY_SHA;
  const dry = env.DEPLOY_DRY_RUN === 'true';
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
        try { await inputs(target, root); } catch { throw new PublishError('Wrangler dry-run bundle failed.'); }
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
    const deployment = provider
      ? (target.pack ? await pack(target, root, { env: childEnv, dry, deploy: modalDeploy, command }) : modalDeploy())
      : stage('Wrangler deploy', () => wrangle(['deploy', '--tag', sha, '--message', sha], { cwd: path.join(root, target.path), env: childEnv }));
    steps.push('Provider deploy command succeeded.');

    const row = stage('Read live provider metadata', () => live(target, root));
    if (provider) {
      if (!/^v\d+$/.test(row?.version ?? '')) throw new PublishError('Modal did not report a valid live version.');
      steps.push(`Live Modal version: ${row.version}.`);
      if (row.tag !== sha) throw new PublishError('Live Modal deployment tag did not match DEPLOY_SHA.');
      steps.push('Live Modal tag verified.');
      await smokeModal(target, modalEndpoint(deployment, target), token, { authOnly, fetcher, pause, report });
      if (authOnly) steps.push('Modal smoke confirmed the unauthenticated HTTP 401 contract (auth-only mode).');
    } else {
      const match = /^\s*Current Version ID:\s*([a-f0-9-]+)\s*$/im.exec(cleanOutput(deployment));
      if (!workerVersion.test(row?.version ?? '')) throw new PublishError('Cloudflare did not report a valid live version.');
      steps.push(`Live Cloudflare version: ${row.version}.`);
      if (!match || row.version.toLowerCase() !== match[1].toLowerCase()) {
        throw new PublishError('Live Cloudflare version did not match the deployed version.');
      }
      const labels = [row.tag === sha && 'tag', row.message === sha && 'message'].filter(Boolean);
      if (!labels.length) throw new PublishError('Live Cloudflare version tag and message did not match DEPLOY_SHA.');
      steps.push(`Live Cloudflare version ${labels.join(' and ')} verified.`);
      await smokeExtract(extractEndpoint(deployment, target, env.EXTRACT_WORKER_URL), fetcher);
    }
    result = 'Deployment and endpoint smoke passed.';
  } catch (error) {
    const reason = error instanceof PublishError ? error.message : 'Check target setup and provider availability.';
    result = `Failed: ${reason}`;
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
