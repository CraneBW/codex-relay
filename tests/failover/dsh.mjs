import { appendFileSync, existsSync } from 'node:fs';
import { basename, join } from 'node:path';
import { pathToFileURL } from 'node:url';

const root = process.env.RELAY_LAB;
if (root !== process.env.HOME || !basename(root).startsWith('relaylab-') ||
    !existsSync(join(root,'fixture.flag'))) throw Error('test directory required');
const { apply } = await import(pathToFileURL(join(process.cwd(),'dist','dsh.mjs')));
const agent = {
  id:'fixture-owner', session:{ header:{ cwd:join(root,'repo') } },
  steer(event) {
    appendFileSync(join(root,'trace'), JSON.stringify({ k:'delivered', target:this.id,
      message:event.content[0].text }) + '\n');
  },
};
const tools = new Map(), cleanup = [];
const ctx = {
  tools:{ register(tool) { tools.set(tool.name, tool); } },
  agents:{ list:() => [agent], get:id => agent.id === id ? agent : undefined },
  connection:{ fetch:{ register() {} } },
  effect(start) { cleanup.push(start()); },
  systemPrompt:{ section() {} }, on() {}, get() {},
  sessionPersistence:{ async flush() {} },
  logger:{ warn:console.error },
  subprocess:{ spawn() { throw Error('unexpected inline worker'); } },
};
apply(ctx);
await tools.get('relay_templates').execute({}, { agent, signal:new AbortController().signal });
process.on('SIGTERM', async () => {
  for (const close of cleanup.reverse()) await close();
  process.exit(0);
});
