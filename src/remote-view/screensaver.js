import { execFile as nodeExecFile } from 'node:child_process';
import { x11Env } from '../browser/x11-env.js';

// A blanked or locked desktop would hide the verification window and the
// view would show nothing, so poke xscreensaver while a session is active.
export function createScreensaverKeepalive({
    execFile = nodeExecFile,
    env = process.env,
    command = 'xscreensaver-command',
    intervalMs = 30_000,
    timeoutMs = 3000,
    logger = console,
    setIntervalImpl = setInterval,
    clearIntervalImpl = clearInterval
} = {}) {
    let timer = null;
    let missing = false;
    let failed = false;

    function poke() {
        if (missing) return Promise.resolve(false);
        const launchEnv = x11Env({ DISPLAY: env.DISPLAY, XAUTHORITY: env.XAUTHORITY, PATH: env.PATH, HOME: env.HOME, LANG: env.LANG });
        return new Promise(resolve => {
            try {
                execFile(command, ['-deactivate'], { env: launchEnv, timeout: timeoutMs, windowsHide: true }, error => {
                    if (!error) {
                        failed = false;
                        return resolve(true);
                    }
                    if (error.code === 'ENOENT') {
                        missing = true;
                        stop();
                    } else if (!failed) {
                        // Usually "no screensaver is running"; log it once per streak.
                        failed = true;
                        logger.debug?.(`[REMOTE VIEW] ${command} -deactivate failed: ${error.message}`);
                    }
                    resolve(false);
                });
            } catch {
                missing = true;
                resolve(false);
            }
        });
    }

    function stop() {
        if (timer) clearIntervalImpl(timer);
        timer = null;
    }

    return {
        get active() { return Boolean(timer); },
        poke,
        start() {
            if (timer || missing) return;
            void poke();
            if (missing) return;
            timer = setIntervalImpl(() => void poke(), intervalMs);
            timer.unref?.();
        },
        stop
    };
}
