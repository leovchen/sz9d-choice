/* 深圳九上道法期末真题站 · Service Worker
   目标：第二次打开接近 0 秒；首次打开也不拖慢。
   策略：
     · 核心（html/meta/dict/c 索引）→ install 时预缓存
     · d 题干层 / t 题干池        → 首次访问后空闲时后台补，下次瞬时
     · x 解析片 / images 配图      → 用的时候才缓存（stale-while-revalidate）
     · 导航请求                    → network-first，离线回落缓存
   版本号必须随构建同步，否则旧缓存不会失效。 */
const BUILD = 'v10c';
const CORE_CACHE  = 'sz9d-core-'  + BUILD;
const DATA_CACHE  = 'sz9d-data-'  + BUILD;
const IMG_CACHE   = 'sz9d-img-'   + BUILD;

/* install 阶段必缓存：只放"打开就能用"的最小集合，避免拖慢安装 */
const CORE_ASSETS = [
  './',
  './index.html',
  './data/meta.js',
  './data/dict.js',
  './images/pep_cover_9a.webp?v=v10c'
];
/* 核心分片不在安装期预取：否则和首屏抢带宽（5 片 290KB）。
   改为运行时首次请求时缓存，用户第二次打开就是秒开。 */

/* 后台补缓存清单：拿题/搜索要用，但不阻塞安装 */
const X_COUNT = 24;   // 解析片数量，随构建同步（当前 x0..x23）
const WARM_ASSETS = ['./data/d1.js','./data/d2.js','./data/d3.js','./data/t2.js','./data/t1.js','./data/t3.js'];

self.addEventListener('install', e => {
  /* install 绝不做网络预缓存：index.html 走慢源站会把安装卡在 installing，
     二次缓存永不生效。只建缓存 + 秒激活，导航壳由 fetch 分支后台回填。 */
  e.waitUntil(caches.open(CORE_CACHE).then(() => self.skipWaiting()));
});

self.addEventListener('activate', e => {
  e.waitUntil((async () => {
    // 清掉所有非当前版本的缓存
    const keys = await caches.keys();
    await Promise.all(keys
      .filter(k => k.startsWith('sz9d-') && ![CORE_CACHE, DATA_CACHE, IMG_CACHE].includes(k))
      .map(k => caches.delete(k)));
    await self.clients.claim();
    /* 不再在激活后立刻拉 d/t：那会和首屏/首题抢带宽。
       等页面空闲时主动 postMessage({type:'warm'}) 再补，且只补常用片。 */
  })());
});

/* 后台补缓存。分两批：
   第一批 WARM_ASSETS（题干层+题干池，约 1.4MB）——关系到"拿题快"，优先补；
   第二批 X_ASSETS（解析片，约 4MB）——用户在学，迟早要用，空闲时补齐，
   这样断网也能看解析。两批都用串行 + 单文件失败跳过，不跟首屏抢带宽。 */
function allExplPaths() {
  const out = [];
  for (let i = 0; i < X_COUNT; i++) out.push('./data/x' + i + '.js');
  return out;
}
let _warming = null, _explWarming = null;
async function pushList(list) {
  const c = await caches.open(DATA_CACHE);
  for (const u of list) {
    try {
      const key = new URL(u, self.location.href).toString();  // 不带查询串
      if (await c.match(key)) continue;
      await c.add(new Request(u, { cache: 'reload' }));
    } catch (e) { /* 单个失败跳过 */ }
  }
}
/* 首批只补 d/t：关系到"拿题快"，首屏之后立刻做。 */
function warm() {
  /* 数据分片已改走境内 CDN，由浏览器 HTTP 缓存负责；
     不再用 SW 缓存同源副本，避免重复下载慢源站资源。保留函数兼容 postMessage。 */
  return Promise.resolve();
}
/* 解析层延后补：用户真正开始看题 30 秒后再做，避免和首屏/首题抢带宽。 */
function warmExpl() {
  if (_explWarming) return _explWarming;
  _explWarming = Promise.resolve().catch(() => {});
  return _explWarming;
}

/* 去掉查询串，用于缓存匹配。
   页面为了刷版本会带 ?v=xxx，但预缓存的是不带参的路径，
   不归一化就会永远命中不了缓存、白下载。 */
function normReq(req){
  const u=new URL(req.url);
  u.search='';
  return new Request(u.toString(),{method:'GET'});
}

/* 判断请求类型 */
function kindOf(url) {
  const u = new URL(url);
  if (u.origin !== self.location.origin) return 'other';
  const p = u.pathname;
  if (p.endsWith('/') || p.endsWith('.html')) return 'nav';
  if (p.includes('/images/')) return 'img';
  if (p.includes('/data/')) return 'data';
  return 'other';
}

self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const kind = kindOf(req.url);

  /* ① 页面导航：stale-while-revalidate
     先给缓存（秒开），同时后台拉新版；下次打开就是新内容。
     这样第二次打开不再等网络往返。 */
  if (kind === 'nav') {
    e.respondWith((async () => {
      const c = await caches.open(CORE_CACHE);
      const cached = (await c.match('./index.html')) || (await c.match('./'));
      const net = fetch(req).then(f => {
        if (f && f.ok) c.put('./index.html', f.clone()).catch(() => {});
        return f;
      }).catch(() => null);
      if (cached) { net.catch(() => {}); return cached; }   // 有缓存立回
      const fresh = await net;
      return fresh || Response.error();
    })());
    return;
  }

  /* ② 数据：cache-first。命中即秒开；未命中则取网络并写入缓存 */
  if (kind === 'data') {
    e.respondWith((async () => {
      const c = await caches.open(DATA_CACHE);
      const key = normReq(req);
      const hit = await c.match(key);
      if (hit) return hit;
      try {
        const fresh = await fetch(req);
        if (fresh && fresh.ok) c.put(key, fresh.clone()).catch(() => {});
        return fresh;
      } catch (err) {
        // 数据取不到时，看看核心缓存里有没有（c 索引在 core）
        const core = await caches.open(CORE_CACHE);
        return (await core.match(key)) || Response.error();
      }
    })());
    return;
  }

  /* ③ 图片：cache-first + 后台刷新（图不常变，优先快） */
  if (kind === 'img') {
    e.respondWith((async () => {
      const c = await caches.open(IMG_CACHE);
      const key = normReq(req);
      const hit = await c.match(key);
      if (hit) {
        // 后台静默更新，不阻塞返回
        fetch(req).then(f => { if (f && f.ok) c.put(key, f.clone()); }).catch(() => {});
        return hit;
      }
      try {
        const fresh = await fetch(req);
        if (fresh && fresh.ok) c.put(key, fresh.clone()).catch(() => {});
        return fresh;
      } catch (err) {
        return Response.error();
      }
    })());
    return;
  }
  /* 其他：交给浏览器 */
});

/* 页面可通过 postMessage 主动要求预热（例如用户点开练习前） */
self.addEventListener('message', e => {
  const d = e.data || {};
  if (d.type === 'warm') warm();
  if (d.type === 'warmExpl') warmExpl();
  if (d.type === 'skipWaiting') self.skipWaiting();
});