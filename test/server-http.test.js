import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

const execFileAsync = promisify(execFile);
const smokeScript = fileURLToPath(new URL('./helpers/server-http-smoke.js', import.meta.url));
const serverScript = fileURLToPath(new URL('../server.js', import.meta.url));

async function withHttpRuntime(run) {
    const directory = await mkdtemp(path.join(tmpdir(), 'rss-http-'));
    try {
        return await run((args, env, timeout = 90_000) => execFileAsync(process.execPath, args, {
            cwd: directory,
            env,
            timeout,
            maxBuffer: 1024 * 1024
        }));
    } finally {
        await rm(directory, { recursive: true, force: true });
    }
}

test('HTTP application integrates the extracted services in an isolated runtime', () =>
    withHttpRuntime(async exec => {
        const { stdout, stderr } = await exec([smokeScript, '--remote-view'], {
            ...process.env, ADMIN_PASSWORD: 'fixture-password', RSS_AUTH_LEGACY_COOKIE: 'off',
            RSS_SESSION_SECRET: '', RSS_REMOTE_VIEW: '1', DISPLAY: ':173',
            ANTIGRAVITY_ENABLED: 'false', GEMINI_WEB_ENABLED: 'false'
        });
        assert.match(stdout, /HTTP_SMOKE_OK/);
        assert.match(stdout, /REMOTE_VIEW_SMOKE_OK/);
        assert.doesNotMatch(stdout + stderr, /\[FATAL\]|ReferenceError|Unhandled/);
    }));

test('application startup warns once and login fails closed without ADMIN_PASSWORD', () =>
    withHttpRuntime(async exec => {
        const env = { ...process.env, RSS_AUTH_LEGACY_COOKIE: 'allow', ANTIGRAVITY_ENABLED: 'false', GEMINI_WEB_ENABLED: 'false' };
        delete env.ADMIN_PASSWORD;
        const { stdout, stderr } = await exec([smokeScript, '--auth-disabled'], env);
        assert.match(stdout, /AUTH_DISABLED_SMOKE_OK/);
        assert.equal((stderr.match(/\[AUTH\] ADMIN_PASSWORD is unset\. Sign-in is disabled\./g) || []).length, 1);
        assert.doesNotMatch(stderr, /Legacy cookie authentication is enabled/);
    }));

test('application starts with corrupt revocations and warns when legacy authentication is enabled', () =>
    withHttpRuntime(async exec => {
        const { stdout, stderr } = await exec([smokeScript, '--legacy-enabled', '--corrupt-revocations'], {
            ...process.env, ADMIN_PASSWORD: 'fixture-password', RSS_AUTH_LEGACY_COOKIE: 'allow',
            RSS_SESSION_SECRET: 'fixture-secret', ANTIGRAVITY_ENABLED: 'false', GEMINI_WEB_ENABLED: 'false'
        });
        assert.match(stdout, /LEGACY_ENABLED_SMOKE_OK/);
        assert.equal((stderr.match(/\[AUTH\] Legacy cookie authentication is enabled/g) || []).length, 1);
        assert.match(stderr, /\[AUTH\] Cannot read session revocations.*invalidating all signed sessions/);
    }));

const startupEnv = {
    ...process.env, PORT: '0', ADMIN_PASSWORD: 'fixture-password', RSS_SESSION_SECRET: 'fixture-secret',
    SKIP_DB_LOCK: '1', WATCHDOG_USEC: '0', ANTIGRAVITY_ENABLED: 'false', GEMINI_WEB_ENABLED: 'false',
    // OpenCLI rejects a non-default daemon port before contacting the shared browser.
    OPENCLI_DAEMON_PORT: '0'
};

test('HTTP can listen after the shared feed warmup deadline and handles a late rejection', () =>
    withHttpRuntime(async exec => {
        const { stdout, stderr } = await exec([smokeScript, '--feed-warmup-timeout'], startupEnv, 15_000);
        assert.match(stdout, /FEED_WARMUP_TIMEOUT_OK/);
        assert.match(stderr, /\[FEED SNAPSHOT\] Late fixture warmup failure/);
        assert.doesNotMatch(stdout + stderr, /\[FATAL\]|Unhandled/);
    }));

for (const signal of ['SIGTERM', 'SIGINT']) {
    test(`server.js binds HTTP to RSS_LISTEN_HOST and handles ${signal} without re-signalling`, () =>
        withHttpRuntime(async exec => {
            const startup = exec([serverScript], { ...startupEnv, RSS_LISTEN_HOST: '127.0.0.1' }, 15_000);
            const output = createInterface({ input: startup.child.stdout });
            let stopping = false;
            output.on('line', line => {
                if (line.startsWith('🚀 RSS Reader running on ')) stopping = startup.child.kill(signal);
            });
            try {
                const { stdout } = await startup;
                assert.ok(stopping);
                assert.match(stdout, /^🚀 RSS Reader running on http:\/\/127\.0\.0\.1:[1-9]\d*$/m);
            } finally {
                output.close();
            }
        }));
}

test('server.js exits non-zero for an invalid RSS_LISTEN_HOST', () =>
    withHttpRuntime(async exec => {
        await assert.rejects(exec([serverScript], { ...startupEnv, RSS_LISTEN_HOST: '127.0.0.1 ' }, 15_000), error => {
            assert.equal(error.code, 1);
            assert.match(error.stderr, /Error: Invalid RSS_LISTEN_HOST/);
            assert.doesNotMatch(error.stdout, /RSS Reader running on/);
            return true;
        });
    }));
