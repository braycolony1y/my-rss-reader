import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFileSync} from 'node:fs';
const publication=readFileSync(new URL('../public/js/feeds/list-publication.js',import.meta.url),'utf8');
const source=readFileSync(new URL('../public/js/feeds/requests.js',import.meta.url),'utf8');
const pages=readFileSync(new URL('../public/js/feeds/page-session.js',import.meta.url),'utf8');
const lifecycle=readFileSync(new URL('../public/js/article/prefetch-lifecycle.js',import.meta.url),'utf8');
function fixture(fetch){
 let timeout;
 const methods=vm.runInNewContext(lifecycle+';'+publication+';'+pages+';'+source+';ReaderFeedRequests',{URLSearchParams,AbortController,performance,console:{error(){}},window:{},setTimeout:fn=>(timeout=fn,1),setInterval:()=>1,clearTimeout(){},clearInterval(){},fetch});
 const app={selectedFilterType:'feed',selectedFilterValue:'fixture',articleRequestGeneration:0,articles:[],topStories:[],currentPage:1,isMobile:true,scheduleBriefingRefresh(){}};
 return {app,run:()=>methods.fetchData.call(app),expire:()=>timeout()};
}
test('mobile list timeout is a failed result with a retry explanation, never stale success',{timeout:2000},async()=>{
 const f=fixture((url,{signal})=>new Promise((resolve,reject)=>signal.addEventListener('abort',()=>reject(new DOMException('Aborted','AbortError')),{once:true})));
 f.app._lastArticlePageResult={ok:true};const pending=f.run();f.expire();
 const result=await pending;assert.equal(result.reason,'timeout');assert.equal(f.app._lastArticlePageResult.failed,true);assert.match(f.app.articleListError,/too long/);assert.equal(f.app.isLoadingArticles,false);
});
test('HTTP and connection failures are distinguished and clear loading',{timeout:2000},async()=>{
 for(const status of [503,0]){
  const f=fixture(async()=>{if(!status)throw Error('offline');return {ok:false,status};});
  const result=await f.run();assert.equal(result.reason,status?'server':'network');assert.ok(f.app.articleListError);assert.equal(f.app.isLoadingArticles,false);
 }
});
test('cancelled old navigation cannot overwrite the new navigation error or result',{timeout:2000},async()=>{
 let reject;const f=fixture(()=>new Promise((resolve,no)=>reject=no));const pending=f.run();
 f.app.articleRequestGeneration++;f.app.articleListError='new state';f.app._lastArticlePageResult={ok:true};
 reject(new DOMException('Aborted','AbortError'));assert.equal((await pending).cancelled,true);assert.equal(f.app.articleListError,'new state');assert.equal(f.app._lastArticlePageResult.ok,true);
});

test('pending rankings preserve visible cards, pause hidden retries and stop after the backoff limit', async () => {
 const timers = new Map();
 let sequence = 0, saved = 0, fetched = 0;
 const document = new EventTarget();
 document.hidden = true;
 const window = { history: { replaceState() {} } };
 const methods = vm.runInNewContext(lifecycle+';'+publication+';'+pages+';'+source+';ReaderFeedRequests', {
  window, document, URLSearchParams, AbortController, performance, console,
  setTimeout(fn, delay) { const id = ++sequence; timers.set(id, { fn, delay }); return id; },
  clearTimeout: id => timers.delete(id), setInterval: () => 0, clearInterval() {},
  fetch: async () => { fetched++; return { ok: true, json: async () => ({ rankingVersion: null, rankingStale: true, articles: [] }) }; }
 });
 let latest;
 const articles = [{ link: 'visible' }];
 const app = {
  selectedFilterType: 'smart', selectedFilterValue: 'news_vietnam', articleRequestGeneration: 0,
  articles, currentPage: 1, getFilterFromHash() {}, normalizeSmartDestination: value => value,
  saveState() { saved++; }, fetchData(...args) { latest = methods.fetchData.apply(this, args); return latest; }
 };
 assert.equal((await app.fetchData(false, true, true)).pending, true);
 assert.equal(app.rankingPending, true);
 assert.equal(app.articles, articles);
 assert.equal(saved, 0);
 for (const expected of [3000, 6000, 12000, 24000, 48000, 60000, 60000, 60000]) {
  const [[id, { fn, delay }]] = timers;
  assert.equal(delay, expected);
  timers.delete(id);
  fn();
  if (document.hidden) {
   assert.equal(fetched, 1);
   document.hidden = false;
   document.dispatchEvent(new Event('visibilitychange'));
  }
  await latest;
 }
 assert.equal(fetched, 9);
 assert.equal(saved, 0);
 assert.equal(timers.size, 0);
 assert.match(app.articleListError, /still being ranked/);
});
