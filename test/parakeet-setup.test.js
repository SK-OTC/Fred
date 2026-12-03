// record.yml installs Parakeet in the background (scripts/parakeet-setup.sh) so the recorder joins the call without waiting, and
// starts Parakeet through scripts/parakeet-python.sh, which waits for that install. These run the real scripts with bash, against
// a fake python3 / venv, so nothing is installed. Skipped where there is no bash.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ParakeetEngine } from '../pipeline/parakeet.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const SETUP = path.join(ROOT, 'scripts', 'parakeet-setup.sh').replace(/\\/g, '/');
const WRAPPER = path.join(ROOT, 'scripts', 'parakeet-python.sh').replace(/\\/g, '/');
const hasBash = spawnSync('bash', ['-c', 'exit 0']).status === 0;
const skip = hasBash ? false : 'no bash on this machine';

const tempDir = () => mkdtempSync(path.join(os.tmpdir(), 'parakeet-setup-')).replace(/\\/g, '/');
const script = (file, body) => {
  writeFileSync(file, `#!/usr/bin/env bash\n${body}\n`);
  chmodSync(file, 0o755);
};
/** A venv whose python prints its arguments and what it was sent, so the wrapper's hand-over can be seen. */
function fakeVenv(dir) {
  mkdirSync(`${dir}/venv/bin`, { recursive: true });
  script(`${dir}/venv/bin/python`, 'echo "args: $*"; echo "stdin: $(cat)"');
}
const runWrapper = (dir, { wait = '2', input = 'hello' } = {}) =>
  spawnSync('bash', [WRAPPER, 'worker.py', '--x'], { env: { ...process.env, PARAKEET_SETUP_DIR: dir, PARAKEET_SETUP_WAIT_SEC: wait }, input, encoding: 'utf8' });

test('parakeet-python.sh runs the venv Python with the same arguments and input once the install says ok', { skip }, () => {
  const dir = tempDir();
  try {
    fakeVenv(dir);
    writeFileSync(`${dir}/parakeet-setup.status`, 'ok\n');
    const r = runWrapper(dir);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout, 'args: worker.py --x\nstdin: hello\n');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('parakeet-python.sh fails clearly when the install failed or never finished, and never starts Python then', { skip }, () => {
  const dir = tempDir();
  try {
    fakeVenv(dir);
    const late = runWrapper(dir, { wait: '1' });
    assert.equal(late.status, 3);
    assert.match(late.stderr, /did not finish within 1s/);
    assert.equal(late.stdout, '');
    writeFileSync(`${dir}/parakeet-setup.status`, 'failed\n');
    const failed = runWrapper(dir);
    assert.equal(failed.status, 4);
    assert.match(failed.stderr, /parakeet setup failed/);
    assert.equal(failed.stdout, '');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('parakeet-python.sh waits for an install that is still running', { skip }, async () => {
  const dir = tempDir();
  try {
    fakeVenv(dir);
    const child = spawn('bash', [WRAPPER, 'worker.py'], { env: { ...process.env, PARAKEET_SETUP_DIR: dir, PARAKEET_SETUP_WAIT_SEC: '20' } });
    let out = '';
    child.stdout.on('data', (d) => (out += d));
    const exited = new Promise((resolve) => child.on('exit', resolve));
    child.stdin.end('later');
    await new Promise((r) => setTimeout(r, 1500));
    assert.equal(out, '', 'nothing runs before the install is done');
    writeFileSync(`${dir}/parakeet-setup.status`, 'ok\n');
    assert.equal(await exited, 0);
    assert.equal(out, 'args: worker.py\nstdin: later\n');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** A fake python3 for parakeet-setup.sh: "-m venv DIR" makes DIR/bin/pip and DIR/bin/python that exit with FAKE_PIP / FAKE_PY. */
function fakePython3(binDir) {
  mkdirSync(binDir, { recursive: true });
  script(
    `${binDir}/python3`,
    [
      'if [ "$1" = -m ] && [ "$2" = venv ]; then',
      '  mkdir -p "$3/bin"',
      '  printf \'#!/usr/bin/env bash\\necho "pip $*" >>"%s/calls"\\nexit ${FAKE_PIP:-0}\\n\' "$3" >"$3/bin/pip"',
      '  printf \'#!/usr/bin/env bash\\necho "python $*" >>"%s/calls"\\nexit ${FAKE_PY:-0}\\n\' "$3" >"$3/bin/python"',
      '  chmod +x "$3/bin/pip" "$3/bin/python"',
      '  exit ${FAKE_VENV:-0}',
      'fi',
      'exit 1',
    ].join('\n'),
  );
}
const runSetup = (dir, env = {}) =>
  spawnSync('bash', [SETUP, dir], { env: { ...process.env, PATH: `${dir}/bin${path.delimiter === ';' ? ':' : path.delimiter}${process.env.PATH}`, ...env }, encoding: 'utf8' });

test('parakeet-setup.sh installs the pinned onnx-asr, runs the Python checks, then writes ok', { skip }, () => {
  const dir = tempDir();
  try {
    fakePython3(`${dir}/bin`);
    const r = runSetup(dir);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(readFileSync(`${dir}/parakeet-setup.status`, 'utf8'), 'ok\n');
    assert.equal(readFileSync(`${dir}/venv/calls`, 'utf8'), 'pip install -q onnx-asr[cpu,hub]==0.12.0\npython -m unittest pipeline.test_parakeet_worker\n');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('parakeet-setup.sh writes failed when the install or the checks fail, and skips the checks after a failed install', { skip }, () => {
  for (const [env, calls] of [
    [{ FAKE_PIP: '1' }, 'pip install -q onnx-asr[cpu,hub]==0.12.0\n'],
    [{ FAKE_PY: '1' }, 'pip install -q onnx-asr[cpu,hub]==0.12.0\npython -m unittest pipeline.test_parakeet_worker\n'],
  ]) {
    const dir = tempDir();
    try {
      fakePython3(`${dir}/bin`);
      runSetup(dir, env);
      assert.equal(readFileSync(`${dir}/parakeet-setup.status`, 'utf8'), 'failed\n', JSON.stringify(env));
      assert.equal(readFileSync(`${dir}/venv/calls`, 'utf8'), calls);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('the Parakeet start-up limit can be raised with PARAKEET_STARTUP_TIMEOUT_SEC (default 5 minutes)', () => {
  assert.equal(new ParakeetEngine({ env: {} }).startupTimeoutMs, 300_000);
  assert.equal(new ParakeetEngine({ env: { PARAKEET_STARTUP_TIMEOUT_SEC: '900' } }).startupTimeoutMs, 900_000);
  assert.equal(new ParakeetEngine({ env: { PARAKEET_STARTUP_TIMEOUT_SEC: 'soon' } }).startupTimeoutMs, 300_000);
  assert.equal(new ParakeetEngine({ env: { PARAKEET_STARTUP_TIMEOUT_SEC: '900' }, startupTimeoutMs: 5000 }).startupTimeoutMs, 5000, 'a test can still pass its own');
});

test('record.yml: nothing installs Parakeet in the way of the recorder; it starts Parakeet through the waiting wrapper', () => {
  const yml = readFileSync(path.join(ROOT, '.github/workflows/record.yml'), 'utf8').replace(/\r\n/g, '\n');
  const record = yml.indexOf('- name: Record, transcribe and post');
  const before = yml.slice(0, record);
  assert.match(before, /nohup scripts\/parakeet-setup\.sh "\$RUNNER_TEMP" >"\$RUNNER_TEMP\/parakeet-setup\.log" 2>&1 &\n/);
  assert.doesNotMatch(before, /pip" install|-m unittest|npm test/, 'no blocking install, check or test before the recording');
  assert.match(yml, /PARAKEET_PYTHON: \$\{\{ github\.workspace \}\}\/scripts\/parakeet-python\.sh/);
  assert.match(yml, /PARAKEET_SETUP_DIR: \$\{\{ runner\.temp \}\}/);
  // the wrapper may wait up to PARAKEET_SETUP_WAIT_SEC, and that counts towards the start-up limit, so the limit must be longer
  const wait = Number(/PARAKEET_SETUP_WAIT_SEC: "(\d+)"/.exec(yml)[1]);
  const limit = Number(/PARAKEET_STARTUP_TIMEOUT_SEC: "(\d+)"/.exec(yml)[1]);
  assert.ok(limit > wait + 120, `${limit} > ${wait} + 2 min for loading the model`);
  assert.match(yml.slice(record), /- name: Parakeet install log\n\s+if: always\(\)/);
});

// The real engine, started the way record.yml starts it (PARAKEET_PYTHON = the wrapper), with the install finishing a little later.
// Windows cannot start a .sh file directly, so this runs on Linux and macOS (test.yml runs it on every push).
test('the Parakeet engine started through the wrapper waits for the install, then loads as usual', { skip: process.platform === 'win32' ? 'a .sh file cannot be started directly on Windows' : skip }, async () => {
  const dir = tempDir();
  const fake = path.join(ROOT, 'test', 'helpers', 'fake-parakeet-worker.mjs');
  mkdirSync(`${dir}/venv/bin`, { recursive: true });
  script(`${dir}/venv/bin/python`, `exec "${process.execPath}" "${fake}"`); // stands in for Python running parakeet_worker.py
  chmodSync(WRAPPER, 0o755);
  const engine = new ParakeetEngine({ env: { ...process.env, PARAKEET_PYTHON: WRAPPER, PARAKEET_SETUP_DIR: dir, PARAKEET_SETUP_WAIT_SEC: '20' }, startupTimeoutMs: 30_000 });
  try {
    const ready = engine.start();
    let settled = false;
    ready.then(() => (settled = true));
    await new Promise((r) => setTimeout(r, 1500));
    assert.equal(settled, false, 'still waiting for the install');
    writeFileSync(`${dir}/parakeet-setup.status`, 'ok\n');
    assert.deepEqual(await ready, { ok: true });
  } finally {
    await engine.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
