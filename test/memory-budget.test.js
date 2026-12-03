import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import {Worker} from 'node:worker_threads';
import {readMemoryBudget, hasWorkerHeadroom, boundedWorkerOptions, startServiceWatchdog} from '../src/observability/memory-budget.js';
const MB=1024*1024;
test('worker budget counts swapped working memory but excludes reclaimable file cache',()=>{
 const values={'/proc/self/cgroup':'0::/system.slice/rss-reader.service\n','memory.high':String(5120*MB),'memory.max':String(6144*MB),'memory.stat':`anon ${3000*MB}\nkernel ${100*MB}\nfile ${800*MB}\n`,'memory.swap.current':String(800*MB)};
 const budget=readMemoryBudget({read:file=>values[file]??values[file.split('/').at(-1)],memory:()=>({rss:3050*MB})});
 assert.equal(budget.used,3900*MB);assert.equal(budget.limit,5120*MB);
 assert.equal(hasWorkerHeadroom(1280,budget),false);assert.equal(hasWorkerHeadroom(512,budget),true);
});
test('unavailable cgroup data does not permanently block ranking',()=>{
 const budget=readMemoryBudget({read:()=>{throw Error('unsupported')},memory:()=>({rss:1024})});
 assert.equal(hasWorkerHeadroom(1280,budget),true);
});
test('worker heap bound takes effect even when the parent command line raises its own limit',async()=>{
 const options=boundedWorkerOptions(128,['--max-old-space-size=4096','--expose-gc','--max_old_space_size','4096']);
 assert.deepEqual(options.execArgv,[]);
 // --expose-gc cannot be supplied explicitly to Workers on all Node versions.
 const worker=new Worker('const {parentPort,resourceLimits}=require("node:worker_threads");parentPort.postMessage(resourceLimits.maxOldGenerationSizeMb)',{eval:true,...boundedWorkerOptions(128,['--max-old-space-size=4096'])});
 assert.equal(await new Promise((resolve,reject)=>{worker.once('message',resolve);worker.once('error',reject)}),128);
 await worker.terminate();
});

function watchdogFixture(t) {
 const env = { WATCHDOG_USEC: '120000000', NOTIFY_SOCKET: '/fixture/notify', WATCHDOG_PID: String(process.pid) };
 const previous = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
 Object.assign(process.env, env);
 t.after(() => {
  for (const [key, value] of Object.entries(previous)) {
   if (value === undefined) delete process.env[key];
   else process.env[key] = value;
  }
 });
 t.mock.timers.enable({ apis: ['setInterval'] });
 const stdin = Object.assign(new EventEmitter(), { write: t.mock.fn(), unref: t.mock.fn() });
 const helper = Object.assign(new EventEmitter(), { stdin, unref: t.mock.fn(), kill: t.mock.fn() });
 const spawnHelper = t.mock.fn(() => helper);
 const notify = t.mock.fn(() => ({ unref: t.mock.fn() }));
 const stop = startServiceWatchdog({ spawnHelper, notify });
 t.after(stop);
 return { helper, stdin, spawnHelper, notify, stop };
}

test('the watchdog writes every tick to one unrefed helper and stops it on shutdown', t => {
 const { helper, stdin, spawnHelper, notify, stop } = watchdogFixture(t);
 for (let tick = 0; tick < 3; tick++) t.mock.timers.tick(20000);
 assert.deepEqual(spawnHelper.mock.calls.map(call => call.arguments), [[
  '/bin/sh', ['-c', 'while IFS= read -r _; do /usr/bin/systemd-notify WATCHDOG=1; done'],
  { stdio: ['pipe', 'ignore', 'inherit'] }
 ]]);
 assert.equal(helper.unref.mock.callCount(), 1);
 assert.equal(stdin.unref.mock.callCount(), 1);
 assert.deepEqual(stdin.write.mock.calls.map(call => call.arguments), [['\n'], ['\n'], ['\n']]);
 assert.equal(notify.mock.callCount(), 0);
 stop();
 t.mock.timers.tick(20000);
 assert.equal(helper.kill.mock.callCount(), 1);
 assert.equal(stdin.write.mock.callCount(), 3);
});

for (const event of ['exit', 'stdin error']) test(`the watchdog falls back to execFile after helper ${event}`, t => {
 const warn = t.mock.method(console, 'warn', () => {});
 const { helper, stdin, spawnHelper, notify } = watchdogFixture(t);
 t.mock.timers.tick(20000);
 if (event === 'exit') helper.emit('exit', 1, null);
 else stdin.emit('error', new Error('EPIPE'));
 t.mock.timers.tick(20000);
 t.mock.timers.tick(20000);
 assert.equal(warn.mock.callCount(), 1);
 assert.equal(spawnHelper.mock.callCount(), 1);
 assert.equal(stdin.write.mock.callCount(), 1);
 assert.equal(notify.mock.callCount(), 2);
 for (const call of notify.mock.calls) {
  assert.deepEqual(call.arguments.slice(0, 3), ['/usr/bin/systemd-notify', ['WATCHDOG=1'], { timeout: 5000 }]);
 }
});
