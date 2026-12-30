import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const rootDir = fileURLToPath(new URL('../../', import.meta.url));
export const targets = JSON.parse(readFileSync(new URL('./targets.json', import.meta.url), 'utf8'));
const shaPattern = /^[a-f0-9]{7,40}$/i;
const workerVersion = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const deploymentTime = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;
const liveTimeout = 60_000;

class CommandError extends Error {
  constructor(label, category, exitCode) {
    super(`${label} failed: ${category}${exitCode === undefined ? '' : ` (exit ${exitCode})`}.`);
    this.category = category;
    this.exitCode = exitCode;
  }
}

export function safeCommandError(label, error) {
  if (error instanceof CommandError) return new CommandError(label, error.category, error.exitCode);
  const exitCode = Number.isInteger(error?.status) && error.status >= 0 ? error.status : undefined;
  // CLI diagnostics may contain credentials. Use their content only to select a fixed category.
  const stderr = (typeof error?.stderr === 'string' || Buffer.isBuffer(error?.stderr)) ? String(error.stderr) : '';
  let category = 'CLI error';
  if (error?.code === 'ETIMEDOUT') category = 'timeout';
  else if (error?.code === 'ENOENT' || error?.code === 'EACCES' || /cannot find module|wrangler requires at least node\.js/i.test(stderr)) category = 'CLI setup error';
  else if (error?.code === 'ENOBUFS') category = 'CLI output limit exceeded';
  else if (/\b(?:unauthenticated|unauthorized|forbidden|authentication (?:error|failed|required)|could not authenticate|not authenticated|no (?:credentials|token) (?:were )?found|invalid (?:api )?token|invalid credentials|token (?:is )?(?:missing|invalid|expired)|(?:http|status(?: code)?)\s*[:=]?\s*(?:401|403))\b/i.test(stderr)) category = 'authentication error';
  else if (/\b(?:(?:app|worker|script|version)\b[^\r\n]*(?:not found|does not exist)|could not find a deployed app)\b/i.test(stderr)) category = 'provider resource not found';
  else if (/\b(?:econnreset|econnrefused|enotfound|fetch failed|network error)\b/i.test(stderr)) category = 'network error';
  return new CommandError(label, category, exitCode);
}

export function run(command, args, { cwd = rootDir, env = process.env, timeout } = {}) {
  if (timeout !== undefined && (!Number.isSafeInteger(timeout) || timeout <= 0 || timeout > 2_147_483_647)) {
    throw new CommandError('Command', 'invalid timeout');
  }
  try {
    return execFileSync(command, args, {
      cwd, env, timeout, killSignal: 'SIGKILL', encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 16 * 1024 * 1024,
    });
  } catch (error) {
    throw safeCommandError('Command', error);
  }
}

export function wrangler(args, { cwd = path.join(rootDir, 'workers/extract'), env = process.env, timeout } = {}) {
  // For bounded metadata calls run the pinned CLI itself so termination targets the process holding the pipes.
  const entry = timeout === undefined ? 'bin/wrangler.js' : 'wrangler-dist/cli.js';
  return run(process.execPath, [path.join(cwd, 'node_modules/wrangler', entry), ...args], {
    cwd, timeout,
    env: { ...env, WRANGLER_SEND_METRICS: 'false', NO_COLOR: '1' },
  });
}

const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const validVersion = (value) => typeof value === 'string' && workerVersion.test(value);
const optionalLabel = (value) => value == null || typeof value === 'string';

function invalidMetadata(label) {
  return new Error(`${label} returned an invalid metadata schema.`);
}

function readJson(label, invoke) {
  let text;
  try {
    text = invoke();
  } catch (error) {
    throw safeCommandError(label, error);
  }
  try {
    return JSON.parse(text);
  } catch {
    throw invalidMetadata(label);
  }
}

function latestDeployment(rows, label) {
  if (!Array.isArray(rows)) throw invalidMetadata(label);
  let latest;
  let latestTime = -Infinity;
  let latestFraction = '';
  let tied = false;
  for (const row of rows) {
    const timestamp = row?.created_on;
    if (!isRecord(row) || typeof timestamp !== 'string' || !deploymentTime.test(timestamp)) throw invalidMetadata(label);
    const time = Date.parse(timestamp);
    const date = timestamp.slice(0, 10);
    if (!Number.isFinite(time) || new Date(`${date}T00:00:00Z`).toISOString().slice(0, 10) !== date ||
        !Array.isArray(row.versions)) throw invalidMetadata(label);
    // Date.parse truncates fractional seconds to milliseconds.
    const fraction = (timestamp.match(/\.(\d+)/)?.[1] ?? '').replace(/0+$/, '');
    if (time > latestTime || (time === latestTime && fraction > latestFraction)) {
      latest = row;
      latestTime = time;
      latestFraction = fraction;
      tied = false;
    } else if (time === latestTime && fraction === latestFraction) {
      tied = true;
    }
  }
  if (tied) throw invalidMetadata(label);
  return latest;
}

export function readLive(target, root = rootDir, { timeout = liveTimeout, command = run, wrangle = wrangler } = {}) {
  if (target.kind === 'modal') {
    const label = 'Modal app history';
    const rows = readJson(label, () => command('modal', ['app', 'history', target.app, '--json'], { cwd: root, timeout }));
    if (!Array.isArray(rows)) throw invalidMetadata(label);
    if (!rows.length) return {};
    const row = rows[0]; // Modal returns the latest deployment first.
    if (!isRecord(row)) throw invalidMetadata(label);
    // Modal 1.6.1 emits lowercase keys and may omit `tag` entirely; accept the
    // capitalised spellings too, but reject a row that disagrees with itself.
    const field = (lowercase, capitalised) => {
      const hasLowercase = Object.hasOwn(row, lowercase);
      const hasCapitalised = Object.hasOwn(row, capitalised);
      if (hasLowercase && hasCapitalised && row[lowercase] !== row[capitalised]) throw invalidMetadata(label);
      return hasLowercase ? row[lowercase] : row[capitalised];
    };
    const version = field('version', 'Version');
    const tag = field('tag', 'Tag');
    const commit = field('commit', 'Commit');
    if (typeof version !== 'string' || !/^v\d+$/.test(version) ||
        !optionalLabel(tag) || !optionalLabel(commit)) throw invalidMetadata(label);
    return { version, tag: tag ?? undefined, commit: commit ?? undefined };
  }
  if (target.kind !== 'cloudflare') throw new Error('Unsupported live metadata provider.');
  const options = { cwd: path.join(root, target.path), timeout };
  const list = 'Cloudflare deployments list';
  const latest = latestDeployment(readJson(list, () => wrangle(['deployments', 'list', '--json'], options)), list);
  if (!latest) return {};
  const versions = new Set();
  let total = 0;
  const active = [];
  for (const row of latest.versions) {
    if (!isRecord(row) || !validVersion(row.version_id) || !Number.isFinite(row.percentage) ||
        row.percentage < 0 || row.percentage > 100 || versions.has(row.version_id.toLowerCase())) throw invalidMetadata(list);
    versions.add(row.version_id.toLowerCase());
    total += row.percentage;
    if (row.percentage > 0) active.push(row);
  }
  if (Math.abs(total - 100) > 1e-9) throw invalidMetadata(list);
  if (active.length > 1) return { split: true };
  if (active[0]?.percentage !== 100) throw invalidMetadata(list);
  const version = active[0].version_id;
  const view = 'Cloudflare versions view';
  const row = readJson(view, () => wrangle(['versions', 'view', version, '--json'], options));
  if (!isRecord(row) || !validVersion(row.id) || row.id.toLowerCase() !== version.toLowerCase()) throw invalidMetadata(view);
  const { annotations } = row;
  if (annotations != null && (!isRecord(annotations) ||
      ['workers/tag', 'workers/message'].some((key) => key in annotations && typeof annotations[key] !== 'string'))) {
    throw invalidMetadata(view);
  }
  return { version, tag: annotations?.['workers/tag'], message: annotations?.['workers/message'] };
}

export function resolveBaseline(row, root = rootDir) {
  for (const ref of [row.tag, row.commit, row.message]) {
    if (typeof ref !== 'string' || !shaPattern.test(ref)) continue;
    try {
      const sha = run('git', ['rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`], { cwd: root }).trim();
      if (sha.toLowerCase().startsWith(ref.toLowerCase())) return { sha, reason: 'Live commit resolved' };
    } catch {
      // Try the next recorded label if this commit is absent or ambiguous.
    }
  }
  return { sha: null, reason: row.unavailable ? 'Live metadata unavailable' : row.split ? 'Active deployment splits traffic across versions' : 'No live label resolves to a commit in this repository' };
}

function repoFile(root, base, filename) {
  const relative = path.relative(root, path.resolve(base, filename));
  if (!relative || path.isAbsolute(relative) || relative === '..' || relative.startsWith(`..${path.sep}`)) return null;
  const parts = relative.split(path.sep);
  return parts.includes('node_modules') ? null : parts.join('/');
}

async function cpuGraph(root, entry) {
  const { build } = await import('esbuild');
  const { default: ts } = await import('typescript');
  const entries = new Set([entry]);
  const files = new Set();
  for (const entryPoint of entries) {
    const { metafile } = await build({
      absWorkingDir: root, entryPoints: [entryPoint], bundle: true, packages: 'external',
      platform: 'node', alias: { '@': './src' }, metafile: true, write: false, logLevel: 'silent',
    });
    for (const input of Object.keys(metafile.inputs)) {
      const file = repoFile(root, root, input);
      if (!file || files.has(file)) continue;
      files.add(file);
      if (!/\.[cm]?[jt]sx?$/.test(file)) continue;
      const source = ts.createSourceFile(file, readFileSync(path.join(root, file), 'utf8'), ts.ScriptTarget.Latest, true);
      const visit = (node) => {
        if (ts.isNewExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'URL' && node.arguments?.length === 2) {
          const [specifier, base] = node.arguments;
          if ((ts.isStringLiteral(specifier) || ts.isNoSubstitutionTemplateLiteral(specifier)) && /^\.\.?\//.test(specifier.text) &&
              /\.[cm]?[jt]sx?$/.test(specifier.text) && ts.isPropertyAccessExpression(base) && base.name.text === 'url' &&
              ts.isMetaProperty(base.expression) && base.expression.keywordToken === ts.SyntaxKind.ImportKeyword) {
            const worker = repoFile(root, path.dirname(path.join(root, file)), specifier.text);
            if (worker) entries.add(worker);
          }
        }
        ts.forEachChild(node, visit);
      };
      visit(source);
    }
  }
  return [...files];
}

function bundleExtract(cwd) {
  const tmp = mkdtempSync(path.join(tmpdir(), 'echomancer-extract-'));
  try {
    const meta = path.join(tmp, 'meta.json');
    const env = { ...process.env };
    delete env.CLOUDFLARE_API_TOKEN;
    delete env.CLOUDFLARE_ACCOUNT_ID;
    wrangler(['deploy', '--dry-run', '--outdir', tmp, '--metafile', meta], { cwd, env });
    return JSON.parse(readFileSync(meta, 'utf8'));
  } catch {
    throw new Error('Wrangler dry-run bundle or metafile failed; check the pinned extract dependencies and Wrangler config.');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

export async function computeInputs(target, root = rootDir, { extractMetafile } = {}) {
  const inputs = [...target.inputs.files, ...(target.inputs.dirs ?? [])];
  if (target.kind === 'modal') inputs.push(target.path);
  if (target.inputs.graph === 'wrangler') {
    const cwd = path.join(root, target.path);
    const { inputs: bundle } = extractMetafile ?? bundleExtract(cwd);
    inputs.push(...Object.keys(bundle).map((file) => repoFile(root, cwd, file)).filter(Boolean));
  } else if (target.inputs.graph) {
    inputs.push(...await cpuGraph(root, target.inputs.graph));
  }
  return [...new Set(inputs)].sort();
}

export function planTarget(target, { root = rootDir, head, live, inputs, app = 'changed', force = false }) {
  const { sha: baseline, reason: baselineReason } = resolveBaseline(live, root);
  // Without rename detection Git reports both sides as separate paths.
  const files = baseline ? run('git', ['diff', '--name-only', '--no-renames', '-z', baseline, head, '--'], { cwd: root })
    .split('\0').filter((file) => inputs.some((input) => input.endsWith('/') ? file.startsWith(input) : file === input)).sort() : [];
  const named = app === target.app;
  const included = app === 'changed' || app === 'all' || named;
  const changed = baseline === null || files.length > 0;
  return {
    id: target.id, kind: target.kind, app: target.app, baseline, changed, files,
    selected: included && (changed || force || named),
    reason: !included ? 'Outside requested app' : named ? 'Explicit app' : force ? 'Forced' :
      !baseline ? baselineReason : changed ? 'Inputs changed' : 'Inputs unchanged',
  };
}

const md = (value) => String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('|', '&#124;').replace(/[\r\n]/g, ' ');

export function summary(text) {
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${text}\n`);
}

function output(name, value) {
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `${name}=${value}\n`);
}

async function main() {
  const { DEPLOY_APP_MODE: app = 'changed', DEPLOY_FORCE, DEPLOY_DRY_RUN, GITHUB_EVENT_NAME } = process.env;
  if (!['changed', 'all', ...targets.map(({ app: name }) => name)].includes(app)) throw new Error('Unknown app selection');
  const head = run('git', ['rev-parse', 'HEAD']).trim();
  const [single] = process.argv.slice(2);
  const selectedTargets = single ? targets.filter(({ id }) => id === single) : targets;
  if (!selectedTargets.length) throw new Error('Unknown target ID');
  if (single && process.env.DEPLOY_SHA !== head) throw new Error('Checkout does not match the planned commit');
  const results = [];
  for (const target of selectedTargets) {
    const included = app === 'changed' || app === 'all' || app === target.app;
    let live = {};
    if (included) {
      try {
        live = readLive(target);
      } catch (error) {
        if (process.env.DEPLOY_ALLOW_UNAVAILABLE !== 'true' || GITHUB_EVENT_NAME || single) throw error;
        live = { unavailable: true };
      }
    }
    const inputs = included ? await computeInputs(target) : [];
    const result = planTarget(target, { head, live, inputs, app, force: DEPLOY_FORCE === 'true' });
    if (!included) result.changed = null;
    if (single && result.baseline && result.baseline !== head && !result.baseline.startsWith(head)) {
      try {
        run('git', ['merge-base', '--is-ancestor', head, result.baseline]);
        result.selected = false;
        result.reason = 'A newer commit is already deployed';
      } catch {
        // The live baseline is not a descendant of this checkout.
      }
    }
    results.push(result);
  }
  for (const result of results) output(single ? 'selected' : result.id, result.selected);
  output('modal', results.some(({ kind, selected }) => selected && kind === 'modal'));
  output('head', head);
  if (!single) {
    const table = ['| Target | Live baseline | Inputs changed | Status |', '| --- | --- | --- | --- |', ...results.map((r) =>
      `| ${r.app} | ${r.baseline ?? '—'} | ${r.changed === null ? 'Not evaluated' : r.baseline ? (r.files.map(md).join(', ') || 'None') : 'Unknown'} | ${r.selected ? (DEPLOY_DRY_RUN === 'true' ? 'Dry-run check' : 'Selected') : 'Skipped'}: ${r.reason} |`)].join('\n');
    const report = `## Service deployment plan\n\nCommit: \`${head}\` · Trigger: ${md(GITHUB_EVENT_NAME ?? 'local')}\n\n${table}`;
    summary(report);
    console.log(report);
  } else if (!results[0].selected) {
    const message = `${results[0].app} skipped after acquiring the deploy slot: ${results[0].reason}.`;
    summary(message);
    console.log(message);
  }
  console.log(JSON.stringify({ head, targets: results }));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
