import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { targets } from './changed-targets.mjs';
import { modalEndpoint, publish, smokeModal } from './publish.mjs';

const target = (id) => targets.find((row) => row.id === id);
const sha = 'a'.repeat(40);
const sowellURL = 'https://demo--echomancer-sowell-speaker-speak.modal.run';
const unauthorized = () => Response.json({ ok: false, error: 'unauthorized' }, { status: 401 });

function helpers(env = {}) {
  return {
    env: { DEPLOY_SHA: sha, ...env },
    command: (exe, args) => {
      assert.equal(exe, 'git');
      assert.deepEqual(args, ['rev-parse', 'HEAD']);
      return `${sha}\n`;
    },
    live: () => assert.fail('Unexpected live read'),
    fetcher: () => assert.fail('Unexpected endpoint request'),
    wrangle: () => assert.fail('Unexpected Wrangler call'),
    report: () => {},
    summarize: () => {},
  };
}

test('extracts the Modal URL from the exact matching method, including Rich wrapping', () => {
  assert.equal(modalEndpoint([
    '├── Created web endpoint for Other.speak => https://demo--echomancer-sowell-other-speak.modal.run',
    '└── Created web endpoint for Speaker.speak =>',
    '    \x1b[35mhttps://demo--echomancer-sowell-speaker-\x1b[0m',
    '    speak.modal.run',
  ].join('\n'), target('sowell')), sowellURL);
  assert.equal(modalEndpoint('├── Created web function run => https://demo--echomancer-cpu-run.modal.run', target('cpu')), 'https://demo--echomancer-cpu-run.modal.run');
  const omni = target('omnivoice');
  for (const label of ['devorg--echomancer-omnivoice-omnivoiceworker-synthesize-batch',
    'longerworkspace--echomancer-omnivoice-omnivoiceworker-sy-12ab34', 'longerworkspace--echomancer-omnivoice-synth']) {
    const url = `https://${label}.modal.run`;
    assert.equal(modalEndpoint(`Created web endpoint for OmniVoiceWorker.synthesize_batch => ${url}`, omni), url);
    assert.throws(() => modalEndpoint(`Created web endpoint for OtherWorker.synthesize_batch => ${url}`, omni), /unique Modal HTTPS/);
  }
  const oversized = 'https://longerworkspace--echomancer-omnivoice-omnivoiceworker-synthesize-batch.modal.run';
  assert.throws(() => modalEndpoint(`Created web endpoint for OmniVoiceWorker.synthesize_batch => ${oversized}`, omni), /unique Modal HTTPS/);
});

test('rejects unrelated, ambiguous, and unsafe Modal endpoints', () => {
  for (const url of [
    'http://demo--echomancer-sowell-speaker-speak.modal.run',
    `${sowellURL}.evil.example`, `${sowellURL}@evil.example`, `${sowellURL}/audio`,
    'https://demo--wrong-speaker-speak.modal.run', `${sowellURL}?query`,
  ]) assert.throws(() => modalEndpoint(`Created web endpoint for Speaker.speak => ${url}`, target('sowell')), /unique Modal HTTPS/);
  assert.throws(() => modalEndpoint(`Created web endpoint for Impostor.speak => ${sowellURL}`, target('sowell')), /unique Modal HTTPS/);
  assert.throws(() => modalEndpoint(`Created web endpoint for Speaker.speak => ${sowellURL}\nCreated web endpoint for Speaker.speak => ${sowellURL.replace('demo', 'another')}`, target('sowell')), /unique Modal HTTPS/);
});

test('Modal smoke stays on one validated URL, retries startup and busy, and sends warm-only requests', async () => {
  const replies = [new Response(null, { status: 303, headers: { location: 'https://different.example' } }),
    Response.json({ ok: true, state: 'busy' }, { headers: { 'x-kokoro-runtime': 'onnx' } }),
    Response.json({ ok: true, state: 'warm' }, { headers: { 'x-kokoro-runtime': 'onnx' } })];
  const waits = [];
  let request = 0;
  await smokeModal(target('sowell'), sowellURL, 'smoke-token', {
    fetcher: async (url, options) => {
      assert.equal(url, sowellURL);
      assert.equal(options.redirect, 'manual');
      assert.equal(options.method, 'POST');
      assert.deepEqual(JSON.parse(options.body), { warm: true });
      assert.equal(options.headers.authorization, 'Bearer smoke-token');
      return replies[request++];
    },
    pause: async (n) => waits.push(n),
  });
  assert.equal(request, 3);
  assert.deepEqual(waits, [2000, 4000]);
});

test('Modal smoke fails safely for a redirect or incorrect Sowell runtime', async () => {
  for (const [reply, error] of [
    [new Response(null, { status: 307, headers: { location: 'https://different.example' } }), /got 307/],
    [Response.json({ ok: true, state: 'warm' }, { headers: { 'x-kokoro-runtime': 'torch' } }), /ONNX runtime/],
  ]) {
    await assert.rejects(smokeModal(target('sowell'), sowellURL, 'smoke-token', {
      authOnly: true,
      fetcher: async (_url, options) => {
        assert.equal(options.headers.authorization, 'Bearer smoke-token');
        return reply;
      },
    }), error);
  }
});

test('dry-run guard bypasses deploy, live validation, and smoke for every provider', async () => {
  const opts = helpers({ DEPLOY_DRY_RUN: 'true' });
  await publish(target('cpu'), opts);
  let bundles = 0;
  await publish(target('extract'), { ...opts, inputs: async () => { bundles++; } });
  assert.equal(bundles, 1);
  for (const value of [undefined, '', 'TRUE', 'False']) {
    await assert.rejects(publish(target('cpu'), {
      ...helpers({ DEPLOY_DRY_RUN: value }), command: () => assert.fail('Dry-run setting should be validated before any command'),
    }), /DEPLOY_DRY_RUN/);
  }
});

test('pack dry run reads the manifest, downloads, checksum-verifies, and never stages the pack', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'echomancer-publish-test-'));
  try {
    const folder = path.join(root, 'voices', 'sowell');
    mkdirSync(folder, { recursive: true });
    writeFileSync(path.join(folder, 'manifest.json'), JSON.stringify({ packFile: 'fixture.pt', sha256: 'b'.repeat(64) }));
    const opts = helpers({ DEPLOY_DRY_RUN: 'true', MODAL_TOKEN_ID: 'fixture', MODAL_TOKEN_SECRET: 'fixture' });
    const commands = [];
    await publish(target('sowell'), {
      ...opts, root,
      command: (exe, args, options) => {
        if (exe === 'git') return opts.command(exe, args);
        commands.push(exe);
        if (exe === 'modal') assert.deepEqual(args.slice(0, 4), ['volume', 'get', 'echomancer-deploy-assets', '/voices/sowell/fixture.pt']);
        else assert.deepEqual(args, ['-c', 'pack.sha256']);
        assert.notEqual(options.cwd, folder);
      },
    });
    assert.deepEqual(commands, ['modal', 'sha256sum']);
    await assert.rejects(publish(target('sowell'), {
      ...opts, root,
      env: { ...opts.env, DEPLOY_DRY_RUN: 'false', SOWELL_TOKEN: 'fixture', DREW_ONNX_DIR: '/test/drew', ARTHUR_ONNX_DIR: '/test/arthur' },
      command: (exe, args, options) => {
        if (exe === 'git') return opts.command(exe, args);
        if (args[0] === 'volume') writeFileSync(args[4], 'fixture pack');
        if (args[0] === 'deploy') {
          assert.equal(options.env.DREW_ONNX_DIR, undefined);
          assert.equal(options.env.ARTHUR_ONNX_DIR, undefined);
          assert.equal(options.env.KOKORO_RUNTIME, 'onnx');
          return `Created web endpoint for Speaker.speak => ${sowellURL}`;
        }
      },
      live: () => ({ version: 'v1', tag: 'wrong' }),
    }), /tag did not match/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('Cloudflare checks deployed version and either full SHA annotation before smoke', async () => {
  const version = 'a0000000-0000-0000-0000-000000000000';
  const workerUrl = 'https://echomancer-extract.workspace.workers.dev';
  const opts = helpers({ DEPLOY_DRY_RUN: 'false', CLOUDFLARE_API_TOKEN: 'test', CLOUDFLARE_ACCOUNT_ID: 'test' });
  const methods = [];
  const deployment = {
    ...opts,
    wrangle: (args) => {
      assert.deepEqual(args, ['deploy', '--tag', sha, '--message', sha]);
      return `Deployed echomancer-extract triggers\n  ${workerUrl}\nCurrent Version ID: ${version}`;
    },
    fetcher: async (url, req) => {
      assert.equal(url, workerUrl);
      assert.equal(req.headers.authorization, undefined);
      methods.push(req.method);
      return req.method === 'GET' ? new Response(null, { status: 405 }) : Response.json({ error: 'Unauthorized' }, { status: 401 });
    },
  };
  for (const field of ['tag', 'message']) {
    const summaries = [];
    await publish(target('extract'), { ...deployment, live: () => ({ version, [field]: sha }), summarize: (s) => summaries.push(s) });
    assert.match(summaries.join(''), new RegExp(`version ${field} verified`));
  }
  await assert.rejects(publish(target('extract'), { ...deployment, live: () => ({ version }) }), /tag and message did not match/);
  assert.deepEqual(methods, ['GET', 'POST', 'GET', 'POST']);
});

test('Modal auth-only fallback checks the unauthorized contract without a bearer', async () => {
  const opts = helpers({ DEPLOY_DRY_RUN: 'false', DEPLOY_MODAL_AUTH_ONLY: 'true', MODAL_TOKEN_ID: 'test', MODAL_TOKEN_SECRET: 'test' });
  await assert.rejects(publish(target('sowell'), opts), /Missing SOWELL_TOKEN/);
  const url = 'https://demo--echomancer-cpu-run.modal.run';
  let requests = 0;
  await publish(target('cpu'), {
    ...opts,
    command: (exe, args) => exe === 'git' ? opts.command(exe, args) : `Created web function run => ${url}`,
    live: () => ({ version: 'v1', tag: sha }),
    fetcher: async (actual, options) => {
      assert.equal(actual, url);
      assert.equal(options.redirect, 'manual');
      assert.equal(options.headers.authorization, undefined);
      assert.deepEqual(JSON.parse(options.body), {});
      requests++;
      return unauthorized();
    },
  });
  assert.equal(requests, 1);
});

test('Modal includes the full tag and refuses to smoke a mismatched live tag', async () => {
  const opts = helpers({ DEPLOY_DRY_RUN: 'false', MODAL_TOKEN_ID: 'test', MODAL_TOKEN_SECRET: 'test', MODAL_CPU_TOKEN: 'test' });
  await assert.rejects(publish(target('cpu'), {
    ...opts,
    command: (exe, args, options) => {
      if (exe === 'git') return opts.command(exe, args);
      assert.equal(exe, 'modal');
      assert.deepEqual(args, ['deploy', '--name', 'echomancer-cpu', '--tag', sha, 'modal/cpu_worker.py']);
      assert.equal(options.env.MODAL_CPU_TOKEN, undefined);
      return 'Provider output';
    },
    live: () => ({ version: 'v12', tag: sha.slice(0, 7) }),
  }), /tag did not match/);
});
