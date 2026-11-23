import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

export function x11Env(env = process.env, exists = existsSync) {
    const launchEnv = { ...env, DISPLAY: env.DISPLAY || ':0' };
    const authority = path.join(homedir(), '.Xauthority');
    if (!launchEnv.XAUTHORITY && exists(authority)) launchEnv.XAUTHORITY = authority;
    return launchEnv;
}
