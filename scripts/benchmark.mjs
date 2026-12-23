import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync, statfsSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { cpus } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const checkout = fileURLToPath(new URL('..', import.meta.url));
if (process.argv[2] === '--incidents') {
  const run = spawnSync('python3', ['-B', join(checkout, 'tests/benchmark_incidents.py'), ...process.argv.slice(3)],
    { cwd:checkout, stdio:'inherit' });
  if (run.error) throw run.error;
  process.exit(run.status ?? 1);
}
const root = resolve(process.argv[2] ?? checkout);
const iterations = 151;
const tasks = 200;
const messages = 100;
const activeDays = 14;
const diff = ('diff --git a/src/example.js b/src/example.js\n--- a/src/example.js\n+++ b/src/example.js\n' +
  '@@ -1,2000 +1,2000 @@\n' + '-const previous = calculate(originalValue);\n+const current = calculate(normalizedValue);\n'.repeat(2000))
  .slice(0, 131072);
const markdown = [
  '## 流式测试记录', '> **证据** [运行记录](https://example.test)', '',
  '公式 $x^2+\\frac{1}{2}$', '', '| 任务 | 状态 |', '| --- | --- |', '| 核对 | 已完成 |', '',
  '```js', ...Array.from({ length:18 }, (_, i) => `const result${i} = await calculate(${i});`), '```',
].join('\n');

function timing(samples) {
  const sorted = [...samples].sort((a, b) => a - b);
  const median = sorted[Math.floor(sorted.length / 2)];
  return { samples: sorted.length, p50Ms: +median.toFixed(5),
    p95Ms: +sorted[Math.ceil(sorted.length * 0.95) - 1].toFixed(5) };
}

function measure(fn, count = iterations, warmup = 25, batch = 1) {
  for (let i = 0; i < warmup; i++) fn(i);
  const samples = [];
  for (let i = 0; i < count; i++) {
    const start = performance.now();
    for (let j = 0; j < batch; j++) fn(i + warmup, j);
    samples.push((performance.now() - start) / batch);
  }
  return timing(samples);
}

function payloads(values) {
  return values.reduce((sum, value) => sum + Buffer.byteLength(JSON.stringify(value)), 0);
}

function seed(store) {
  for (let i = tasks - 1; i >= 0; i--) {
    const id = 'task-' + i;
    const kind = i === 1 ? 'discussion' : 'execution';
    const day = 1 + i % activeDays;
    const task = { id, requestKey:id, origin:'fixture', title:'Benchmark ' + i, kind, mode:'write',
      cwd:'/benchmark/project-' + i % 12, graphId:'group-' + Math.floor(i / 10),
      dependsOn:i % 10 === 0 ? [] : ['task-' + (i - 1)],
      status:i === 0 ? 'blocked' : i === 1 ? 'running' : ['review', 'done', 'queued'][i % 3],
      created:new Date(Date.UTC(2026, 0, day, 12)).toISOString(), durationMs:10000 + i,
      model:'gpt-6.2-sol', effort:'high', difficulty:'standard', turns:3, goal:markdown, result:markdown,
      usage:{ totalTokens:18000, inputTokens:14500, cachedInputTokens:6500, outputTokens:3500 },
      events:Array.from({ length:20 }, (_, j) => ({ time:'2026-01-01T12:00:00Z', kind:'command', text:'Event ' + j })),
      commands:[{ id:'command', command:'npm test', status:'running', output:'fixture output\n'.repeat(120) }] };
    task.command = task.commands[0];
    if (i === 0) Object.assign(task, { diff, diffTurnId:'turn-1',
      changedFiles:[{ path:'src/example.js', kind:'update', additions:1487, deletions:1487 }] });
    store.persist(task);
    if (kind === 'discussion') for (let n = 0; n < messages; n++) {
      store.persist(task, false, { key:'message-' + n, speaker:n % 2 ? 'Astra Max' : '反重力',
        text:markdown + '\n消息 ' + n });
    }
  }
  // Give pagination a fixed order even when several writes share one millisecond.
  for (let i = 0; i < tasks; i++) store.tasks.get('task-' + i).updated =
    new Date(Date.UTC(2026, 0, activeDays + 1, 0, 0, -i)).toISOString();
}

function writeMetrics(store, task, streaming) {
  // Drain the actual preview callback immediately. Its fixed 250 ms debounce is outside write latency.
  let flush;
  const setTimer = globalThis.setTimeout;
  if (streaming) globalThis.setTimeout = fn => { flush = fn; };
  try {
    const latency = measure(i => {
      task.command.output = (streaming ? 'preview' : 'critical') + ' ' + i + ' ' + 'x'.repeat(2400);
      if (streaming) { store.preview(task); flush(); }
      else store.persist(task);
    });
    const start = performance.now();
    for (let i = 0; i < iterations; i++) {
      task.command.output = 'throughput ' + i + ' ' + 'x'.repeat(2400);
      if (streaming) { store.preview(task); flush(); }
      else store.persist(task);
    }
    return { ...latency, writesPerSecond:+(iterations * 1000 / (performance.now() - start)).toFixed(2) };
  } finally { globalThis.setTimeout = setTimer; }
}

async function boardMetrics(dbDir) {
  const open = file => import(pathToFileURL(join(root, 'src', file)).href);
  const [{ Store }, { orderTasks }] = await Promise.all([open('store.mjs'), open('board/navigation.mjs')]);
  const store = new Store(dbDir);
  try {
    seed(store);
    const page = { limit:30, includeGraphs:false };
    const optimized = Object.keys(store.board({ summaryOnly:true })).length === 1;
    const initial = () => {
      const count = store.board(optimized ? { summaryOnly:true } : { limit:1, includeGraphs:false });
      const first = store.board(optimized ? { ...page, autoSelect:true } : page);
      return optimized ? [count, first] : [count, first, store.board({ ...page, selected:orderTasks(first.tasks)[0].id })];
    };
    const start = performance.now();
    const initialData = initial();
    const openBytes = payloads(initialData);
    const coldMs = +(performance.now() - start).toFixed(5);
    const first = initialData.at(-1);
    assert.equal(first.selected.id, 'task-0');
    assert.equal(first.total, tasks);
    assert.equal(first.stats.timeline.global.length, activeDays);
    const switchTask = discussionLimit => store.board({ ...page, selected:'task-1', discussionLimit,
      ...(optimized ? { knownRevision:first.revision, templatesVersion:first.templatesVersion } : {}) });
    assert.equal(switchTask(messages).selected.discussion.length, messages);
    const switching = discussionLimit => ({
      ...measure(() => payloads([switchTask(discussionLimit)])),
      jsonBytes:payloads([switchTask(discussionLimit)]),
    });
    const initialTiming = measure(() => payloads(initial()));
    const defaultSwitch = switching(undefined), fullDiscussion = switching(messages);
    const previewTask = store.tasks.get('task-0');
    previewTask.status = 'running';
    store.persist(previewTask);
    const firstRead = store.board({ ...page, selected:previewTask.id, ...(optimized ? { autoSelect:true } : {}) });
    previewTask.current = 'streaming output updated';
    store.persist(previewTask);
    const stream = () => store.board({ ...page, selected:previewTask.id, ...(optimized ? {
      knownRevision:firstRead.revision, templatesVersion:firstRead.templatesVersion, knownDiffKey:firstRead.selected.diffKey,
    } : {}) });
    return {
      open: { ...initialTiming, coldMs, firstPacketBytes:payloads([initialData[1]]), selectedPacketBytes:payloads([first]), jsonBytes:openBytes,
        boardQueries:initialData.length - 1 },
      switchTask:defaultSwitch,
      discussionWindow:fullDiscussion,
      streamRead: { ...measure(() => payloads([stream()])), jsonBytes:payloads([stream()]) },
      preview:writeMetrics(store, previewTask, true), persist:writeMetrics(store, previewTask, false),
      browser: { ...firstRead.selected, status:'review' }, stats:firstRead.stats.global,
    };
  } finally { store.close(); }
}

const webkit = process.env.BENCH_WEBKIT;
const browserPath = webkit || process.env.BENCH_FIREFOX || 'firefox';

async function browserMetrics(task, stats, scratch) {
  // Expose two private functions in the benchmark bundle for both old and new checkouts.
  const expose = {
    name:'benchmark-exports',
    setup(plugin) {
      plugin.onLoad({ filter:/\/board\/(?:stats|diff)\.mjs$/ }, ({ path }) => {
        const name = path.endsWith('/stats.mjs') ? 'boardDistributions' : 'diffFiles';
        const contents = readFileSync(path, 'utf8');
        if (!contents.includes('export function ' + name + '(')) return { contents:contents + '\nexport { ' + name + ' };' };
      });
    },
  };
  const fixture = `
    import { prose } from './src/board/markdown.mjs';
    import { diffFiles } from './src/board/diff.mjs';
    import { overviewEntries } from './src/board/content.mjs';
    import { boardDistributions } from './src/board/stats.mjs';
    import { createDetail } from './src/board/detail.mjs';
    import { patch } from './src/board/ui.mjs';

    async function main() {
      const timing = ${timing};
      const measure = ${measure};
      const iterations = ${iterations};
      const markdown = ${JSON.stringify(markdown)};
      const task = ${JSON.stringify(task)};
      const stats = ${JSON.stringify(stats)};
      const context = { onSelect(){}, showTab(){}, state:{} };
      const requests = [];
      const card = createDetail({ onSelect(){}, onOpenGraph(){}, onDiscussionWindow(){},
        onNeedDiff(id){ requests.push([id,0]); },
        onFileWindow(item,offset){ requests.push([item.id,offset]); } });
      const snapshots = Array.from({ length:24 }, () => structuredClone(task));
      const render = (_index, sample = 0) => card.render({ id:task.id, task:snapshots[sample] });
      const overview = document.createElement('div');
      patch(overview, overviewEntries(task, context));
      render();

      const cold = [], warm = [];
      for (let i = 0; i < iterations + 25; i++) {
        const text = markdown + '\\n\\nRun ' + i;
        const start = performance.now();
        const first = prose(text);
        const parsed = performance.now();
        const second = prose(text);
        const reused = performance.now();
        if (first === second || first.innerHTML !== second.innerHTML) throw Error('Markdown DOM mismatch');
        if (i >= 25) { cold.push(parsed - start); warm.push(reused - parsed); }
      }

      const distributions = document.createElement('div');
      const distribution = () => patch(distributions, [['stats', stats, boardDistributions]]);
      distribution();
      const hot = fn => measure(fn, iterations, 25, 24);
      const results = {
        proseCold:timing(cold), proseRepeat:timing(warm), diffFiles:hot(() => diffFiles(task)),
        overviewEntries:hot(() => patch(overview, overviewEntries(task, context))),
        boardDistributions:hot(distribution), detail:hot(render),
      };

      let copied;
      Object.defineProperty(navigator, 'clipboard', {
        configurable:true, value:{ async writeText(value) { copied = value; } },
      });
      const first = prose(markdown), second = prose(markdown);
      await second.querySelector('.copy').onclick();
      if (copied !== second.querySelector('pre').textContent || first.querySelector('.copy').textContent !== '复制' ||
          second.querySelector('a').target !== '_blank' || second.querySelector('a').rel !== 'noopener noreferrer') {
        throw Error('Markdown copy or link behavior changed');
      }
      if (${existsSync(join(root,'src/file-pages.mjs'))}) {
        // A file-only result has a manifest, but no patch to trigger lazy loading.
        const id='paged', total=152023;
        const renderPage=offset=>{
          const start=offset ?? 0;
          const count=offset==null ? 16 : Math.min(128-start%128,total-start);
          const changedFiles=Array.from({length:count},(_,i)=>({path:'data/文件'+(start+i)+'.txt',kind:'add',additions:1,deletions:0}));
          const page={ ...task,id,kind:'execution',diff:'',diffDeferred:false,diffKey:null,
            filesKey:'generation-one',changedFiles,changedFilesTotal:total,fileTotals:{count:total,added:total,deleted:0},
            filesOffset:offset,filesPreviousOffset:start?Math.floor((start-1)/128)*128:undefined,
            filesNextOffset:start+count<total?start+count:null,detailVersion:'r1:'+offset };
          card.render({id,task:page});
        };
        const selector=s=>document.querySelector('#detail-content '+s);
        const navButton=name=>Array.from(selector('.file-pages').querySelectorAll('button')).find(b=>b.textContent===name);
        const check=(ok,label)=>{if(!ok)throw Error('File paging: '+label);};
        renderPage();
        document.getElementById('tab-diff').click();
        check(requests.length===1 && requests[0][0]===id && requests[0][1]===0,'first read');
        renderPage(0);
        check(navButton('上一页').disabled && selector('.diff-index').children.length===128,'first page');
        navButton('下一页').click();
        check(requests.at(-1)[1]===128,'advance');
        renderPage(128);
        check(selector('.diff-index').firstChild.textContent.includes('文件128.txt'),'next page');
        navButton('上一页').click();
        check(requests.at(-1)[1]===0,'previous');
        const target=selector('.file-pages input');
        target.value=String(total+1);
        navButton('跳转').click();
        check(requests.length===3,'invalid jump');
        target.value=String(total);
        target.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter'}));
        check(requests.at(-1)[1]===total-1,'last index');
        renderPage(total-1);
        check(navButton('下一页').disabled && selector('.diff-index').children.length===1 &&
          selector('.diff-index').textContent.includes('文件152022.txt'),'last page');
        selector('.diff-jump').click();
        check(selector('#diff-file-0').open,'open file');
        results.filePaging={total,requests:requests.map(r=>r[1]),lastFile:true};
      }
      await fetch('/result', { method:'POST', body:JSON.stringify(results) });
    }

    main().catch(error => fetch('/result', { method:'POST', body:JSON.stringify({ error:error.stack || error.message }) }));
  `;
  const bundle = await build({ stdin:{ contents:fixture, resolveDir:root }, bundle:true, format:'esm', write:false, plugins:[expose] });
  const html = readFileSync(join(root, 'src/board.html'), 'utf8').replace('<!-- application -->', '<script type="module" src="/bench.js"></script>');
  let complete, fail;
  const result = new Promise((resolve, reject) => { complete = resolve; fail = reject; });
  const server = createServer(async (req, res) => {
    if (req.url === '/result' && req.method === 'POST') {
      try {
        let raw = '';
        for await (const chunk of req) raw += chunk;
        res.end('ok');
        const data = JSON.parse(raw);
        if (data.error) fail(Error(data.error));
        else complete(data);
      } catch (error) { fail(error); }
    } else if (req.url === '/bench.js') {
      res.setHeader('Content-Type', 'text/javascript');
      res.end(bundle.outputFiles[0].contents);
    } else {
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.end(html);
    }
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const profile = mkdtempSync(join(scratch, 'browser-'));
  writeFileSync(join(profile, 'user.js'), 'user_pref("privacy.reduceTimerPrecision", false);\n');
  const url = 'http://127.0.0.1:' + server.address().port;
  const child = spawn(browserPath, webkit ? [url] : ['--headless', '--no-remote', '--profile', profile, url],
    { env:{ ...process.env, TMPDIR:scratch, TMP:scratch, TEMP:scratch, XDG_CACHE_HOME:join(scratch, 'cache') },
      stdio:['ignore', 'ignore', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-4000); });
  const closed = new Promise(resolve => child.once('close', resolve));
  child.once('error', error => fail(Error('浏览器启动失败，请设置 BENCH_FIREFOX 或 BENCH_WEBKIT。', { cause:error })));
  child.once('exit', code => fail(Error('浏览器提前退出 (' + code + ')\n' + stderr)));
  const timer = setTimeout(() => fail(Error('浏览器 Benchmark 超时\n' + stderr)), 45000);
  try { return await result; }
  finally {
    clearTimeout(timer);
    child.kill();
    await closed;
    server.close();
  }
}

const scratch = mkdtempSync(join(checkout, '.bench-run.'));
try {
  process.env.CODEX_RELAY_TEMPLATES = JSON.stringify({ fixture:{ name:'性能夹具', goal:'测量看板路径。' } });
  process.env.CODEX_RELAY_MAX_CONCURRENT = '4';
  const { browser, stats, ...backend } = await boardMetrics(scratch);
  const frontend = await browserMetrics(browser, stats, scratch);
  const browserVersion = webkit ? 'macOS ' + execFileSync('/usr/bin/sw_vers', ['-productVersion'], { encoding:'utf8' }).trim() : execFileSync(browserPath, ['--version'], { encoding:'utf8', stdio:['ignore','pipe','ignore'] }).trim();
  console.log(JSON.stringify({
    environment:{ node:process.version, platform:process.platform, architecture:process.arch, cpu:cpus()[0]?.model, [webkit ? 'webkit' : 'firefox']:browserVersion,
      sqliteFilesystem:'0x' + statfsSync(scratch).type.toString(16) },
    fixture:{ tasks, diffBytes:Buffer.byteLength(diff), messages, activeDays },
    buildBytes:Object.fromEntries(['board.html', 'server.cjs'].map(path => [path, statSync(join(root, 'dist', path)).size])),
    backend, frontend,
  }, null, 2));
} finally {
  rmSync(scratch, { recursive:true, force:true });
}
