import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { targets } from './changed-targets.mjs';
import { modalDeploymentSkipped, modalEndpoint, publish, smokeModal } from './publish.mjs';

const target = (id) => targets.find((row) => row.id === id);
const sha = 'a'.repeat(40);
const sowellURL = 'https://demo--echomancer-sowell-speaker-speak.modal.run';
const unauthorized = () => Response.json({ ok: false, error: 'unauthorized' }, { status: 401 });

function helpers(env = {}) {
  let time = 0;
  return {
    now: () => time,
    pause: async (ms) => { time += ms; },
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

const cpuTreeLog = readFileSync(new URL('./fixtures/modal-deploy-cpu-1.6.1.log', import.meta.url), 'utf8');
const omniTreeLog = readFileSync(new URL('./fixtures/modal-deploy-omnivoice-1.6.1.log', import.meta.url), 'utf8');

test('extracts endpoints from real Modal 1.6.1 tree output using regional hosts', () => {
  assert.equal(
    modalEndpoint(cpuTreeLog, target('cpu')),
    'https://ntemusejoel--echomancer-cpu-run.us-east.modal.run',
  );
  assert.equal(
    modalEndpoint(omniTreeLog, target('omnivoice')),
    'https://ntemusejoel--echomancer-omnivoice-omnivoiceworker-synthe-6a9e54.us-east.modal.run',
  );
  // ANSI colour codes inside the tree, the method, and the URL are stripped
  // before parsing, including a code interrupting the URL mid-token.
  const ansiCpu = cpuTreeLog
    .replace('Created Function run', '\x1b[35mCreated Function run\x1b[0m')
    .replace('echomancer-cpu-run.us-east', 'echomancer-cpu-\x1b[0mrun.us-east');
  assert.equal(modalEndpoint(ansiCpu, target('cpu')), 'https://ntemusejoel--echomancer-cpu-run.us-east.modal.run');
  const ansiOmni = omniTreeLog
    .replace('OmniVoiceWorker.synthesize_batch -> ', '\x1b[35mOmniVoiceWorker.synthesize_batch\x1b[0m -> ')
    .replace('omnivoiceworker-synthe-6a9e54.', 'omnivoiceworker-synthe-\x1b[0m6a9e54.');
  assert.equal(
    modalEndpoint(ansiOmni, target('omnivoice')),
    'https://ntemusejoel--echomancer-omnivoice-omnivoiceworker-synthe-6a9e54.us-east.modal.run',
  );
});

test('extracts Modal 1.6.1 tree endpoints for class methods and wrapped regional URLs', () => {
  const sowellRegional = 'https://demo--echomancer-sowell-speaker-speak.eu-west.modal.run';
  assert.equal(modalEndpoint([
    '└── ✓ Created Function Speaker.*.',
    '    └── Speaker.speak ->',
    `        ${sowellRegional} (unauthenticated)`,
  ].join('\n'), target('sowell')), sowellRegional);
  // Unwrapped: method, arrow, and URL on one line.
  assert.equal(modalEndpoint(
    `└── ✓ Created Function Speaker.speak -> ${sowellRegional} (unauthenticated)`,
    target('sowell'),
  ), sowellRegional);
  const gpuRegional = 'https://demo--echomancer-kokoro-gpu-gpuspeaker-speak.us-west.modal.run';
  assert.equal(modalEndpoint([
    '└── ✓ Created Function GpuSpeaker.*.',
    '    └── GpuSpeaker.speak -> ',
    '        https://demo--echomancer-kokoro-gpu-gpuspeaker-speak.',
    '        us-west.modal.run (unauthenticated)',
  ].join('\n'), target('kokoro_gpu')), gpuRegional);
  // A plain function whose URL wraps at the region dot on its child line.
  assert.equal(modalEndpoint([
    '└── ✓ Created Function run',
    '    └── https://demo--echomancer-cpu-run.',
    '        us-east.modal.run (unauthenticated)',
  ].join('\n'), target('cpu')), 'https://demo--echomancer-cpu-run.us-east.modal.run');
  // The older web format still accepts a regional host.
  assert.equal(modalEndpoint(
    `Created web endpoint for Speaker.speak => ${sowellRegional}`,
    target('sowell'),
  ), sowellRegional);
});

test('rejects unsafe or ambiguous regional Modal endpoints in tree output', () => {
  const regional = (url) => [
    '└── ✓ Created Function Speaker.*.',
    '    └── Speaker.speak -> ',
    `        ${url} (unauthenticated)`,
  ].join('\n');
  for (const url of [
    'http://demo--echomancer-sowell-speaker-speak.us-east.modal.run',
    `${sowellURL.replace('.modal.run', '.us-east.modal.run')}.evil.example`,
    'https://demo--echomancer-sowell-speaker-speak.us-east.modal.run@evil.example',
    'https://demo--echomancer-sowell-speaker-speak.us-east.modal.run/audio',
    'https://demo--echomancer-sowell-speaker-speak.us-east.modal.run?query=1',
    'https://demo--echomancer-sowell-speaker-speak.us-east.modal.run#frag',
    'https://demo--echomancer-sowell-speaker-speak.us-east.modal.run:443',
    'https://demo--wrong-speaker-speak.us-east.modal.run',
    'https://demo--echomancer-sowell-speaker-speak.us-east.extra.modal.run',
    'https://demo--echomancer-sowell-speaker-speak.us_east.modal.run',
  ]) assert.throws(() => modalEndpoint(regional(url), target('sowell')), /unique Modal HTTPS/, url);
  // A regional URL under the wrong displayed method does not count.
  assert.throws(() => modalEndpoint(regional(sowellURL.replace('.modal.run', '.us-east.modal.run')).replace('Speaker.speak', 'Other.speak'), target('sowell')), /unique Modal HTTPS/);
  // A first label over the 63-character DNS limit is refused even regionally.
  const oversized = `https://longerworkspace--echomancer-omnivoice-omnivoiceworker-synthesize-batch.us-east.modal.run`;
  assert.throws(() => modalEndpoint([
    '└── ✓ Created Function OmniVoiceWorker.*.',
    '    └── OmniVoiceWorker.synthesize_batch ->',
    `        ${oversized} (unauthenticated)`,
  ].join('\n'), target('omnivoice')), /unique Modal HTTPS/);
  // Two different valid regional URLs for the same method are ambiguous.
  const other = 'https://another--echomancer-sowell-speaker-speak.us-east.modal.run';
  const first = 'https://demo--echomancer-sowell-speaker-speak.us-east.modal.run';
  assert.throws(() => modalEndpoint(`${regional(first)}\n${regional(other)}`, target('sowell')), /unique Modal HTTPS/);
  // The same URL repeated is not ambiguous.
  assert.equal(modalEndpoint(`${regional(first)}\n${regional(first)}`, target('sowell')), first);
});

test('detects a skipped no-changes Modal deploy from cleaned output only', () => {
  assert.equal(modalDeploymentSkipped(omniTreeLog), true);
  assert.equal(modalDeploymentSkipped(cpuTreeLog), false);
  assert.equal(modalDeploymentSkipped('✓ Deployment skipped: \x1b[33mno changes detected!\x1b[0m ⏭️'), true);
  assert.equal(modalDeploymentSkipped('✓ App deployed in 10s!'), false);
  assert.equal(modalDeploymentSkipped(undefined), false);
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

test('Modal smoke stops at its deadline on persistent transient failures', async () => {
  let time = 0;
  let requests = 0;
  await assert.rejects(smokeModal(target('sowell'), sowellURL, 'smoke-token', {
    now: () => time,
    budget: 5000,
    pause: async (ms) => { time += ms; },
    fetcher: async () => {
      requests++;
      return new Response(null, { status: 503 });
    },
  }), /timed out after 5s: HTTP 503/);
  assert.equal(time, 5000);
  assert.equal(requests, 2);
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

test('Extract retries stale metadata and transient responses; failures identify the previous version', async () => {
  const opts = helpers({ DEPLOY_DRY_RUN: 'false', CLOUDFLARE_API_TOKEN: 'test', CLOUDFLARE_ACCOUNT_ID: 'test' });
  const previous = 'a0000000-0000-0000-0000-000000000000';
  const version = 'b0000000-0000-0000-0000-000000000000';
  const summaries = [];
  const methods = [];
  let reads = 0;
  await assert.rejects(publish(target('extract'), {
    ...opts,
    live: () => ++reads < 3 ? { version: previous } : { version, tag: sha },
    wrangle: () => `https://echomancer-extract.workspace.workers.dev\nCurrent Version ID: ${version}`,
    fetcher: async (_url, req) => {
      methods.push(req.method);
      if (methods.length === 1) return new Response(null, { status: 503 });
      if (req.method === 'GET') return new Response(null, { status: 405 });
      return new Response(null, { status: 503 });
    },
    summarize: (text) => summaries.push(text),
  }), /Extract smoke POST timed out after 45s: HTTP 503/);
  assert.equal(reads, 3);
  assert.deepEqual(methods.slice(0, 4), ['GET', 'GET', 'POST', 'POST']);
  assert.match(summaries[0], new RegExp(`Previous live version: ${previous}`));
  assert.match(summaries.at(-1), /Traffic may have switched.*operator recovery/);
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

test('a non-skipped Modal 1.6.1 deploy still requires the live tag to match', async () => {
  const opts = helpers({ DEPLOY_DRY_RUN: 'false', MODAL_TOKEN_ID: 'test', MODAL_TOKEN_SECRET: 'test', MODAL_CPU_TOKEN: 'test' });
  let smoked = false;
  await assert.rejects(publish(target('cpu'), {
    ...opts,
    command: (exe, args) => exe === 'git' ? opts.command(exe, args) : cpuTreeLog,
    live: () => ({ version: 'v12', tag: 'b'.repeat(40) }),
    fetcher: () => { smoked = true; return assert.fail('must not smoke a mismatched tag'); },
  }), /Provider deployment verification timed out after 60s: live Modal tag did not match DEPLOY_SHA/);
  assert.equal(smoked, false);
});

test('Modal deploy skipped for no changes keeps the live version and still smokes the parsed endpoint', async () => {
  const opts = helpers({ DEPLOY_DRY_RUN: 'false', MODAL_TOKEN_ID: 'test', MODAL_TOKEN_SECRET: 'test', OMNIVOICE_TOKEN: 'test-token' });
  const summaries = [];
  const warmed = [];
  await publish(target('omnivoice'), {
    ...opts,
    command: (exe, args, options) => {
      if (exe === 'git') return opts.command(exe, args);
      assert.equal(exe, 'modal');
      assert.deepEqual(args, ['deploy', '--name', 'echomancer-omnivoice', '--tag', sha, 'modal/omnivoice_worker.py']);
      assert.equal(options.env.OMNIVOICE_TOKEN, undefined);
      return omniTreeLog;
    },
    // The live tag is an older commit Modal did not replace with this deploy.
    live: () => ({ version: 'v42', tag: '0097ae6'.padEnd(40, '0') }),
    fetcher: async (url, options) => {
      warmed.push([url, options.headers.authorization, JSON.parse(options.body)]);
      return Response.json({ ok: true, warm: true });
    },
    summarize: (text) => summaries.push(text),
  });
  assert.deepEqual(warmed, [[
    'https://ntemusejoel--echomancer-omnivoice-omnivoiceworker-synthe-6a9e54.us-east.modal.run',
    'Bearer test-token',
    { warm: true },
  ]]);
  assert.match(summaries.join('\n'), /Modal reported no changes, so the live version was kept\./);
});

test('Modal deploy failures report the safe command category without raw CLI output', async () => {
  const base = helpers({ DEPLOY_DRY_RUN: 'false', MODAL_TOKEN_ID: 'test', MODAL_TOKEN_SECRET: 'test', MODAL_CPU_TOKEN: 'test' });
  const secret = 'ak-secretfixturetoken';
  for (const [thrown, expected] of [
    [Object.assign(new Error(`modal exploded with ${secret}`), { category: 'CLI error', exitCode: 1, stderr: secret }), /Modal deploy failed: CLI error \(exit 1\)\./],
    [Object.assign(new Error(`modal exploded with ${secret}`), { status: 1, stderr: `${secret} token expired` }), /Modal deploy failed: authentication error \(exit 1\)\./],
    [Object.assign(new Error(`modal exploded with ${secret}`), { code: 'ENOENT', stderr: secret }), /Modal deploy failed: CLI setup error\./],
  ]) {
    const summaries = [];
    const reports = [];
    let time = 0;
    await assert.rejects(publish(target('cpu'), {
      ...base,
      now: () => time,
      pause: async (ms) => { time += ms; },
      command: (exe, args) => {
        if (exe === 'git') return base.command(exe, args);
        throw thrown;
      },
      live: () => ({ version: 'v1', tag: sha }),
      report: (line) => reports.push(line),
      summarize: (text) => summaries.push(text),
    }), expected);
    assert.equal(summaries.join('\n').includes(secret), false);
    assert.equal(reports.join('\n').includes(secret), false);
  }
});
