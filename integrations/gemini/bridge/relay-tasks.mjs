import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const home = homedir();
const directory = join(home, '.local/share/gemini-arch-bridge');
const profile=JSON.parse(readFileSync(join(directory,'profile.json'),'utf8'));
const contract=JSON.parse(readFileSync(join(directory,'relay_contract.json'),'utf8'));
const root = realpathSync(join(home,profile.root,profile.target));
const plugin = realpathSync(join(home, '.gemini/config/plugins/codex-relay'));
const model = 'gpt-6.2-sol';
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const uid = process.getuid();

function privatePath(path, kind) {
  const stat = lstatSync(path);
  if (stat.uid !== uid || (stat.mode & 0o077) || !stat[kind]())
    throw Error('Unexpected ownership or permissions on the private Tasks endpoint.');
}

const grantPath = join(directory, 'relay-grant.json');
privatePath(directory, 'isDirectory');
privatePath(grantPath, 'isFile');
const grant = JSON.parse(readFileSync(grantPath, 'utf8'));
if (!uuid.test(grant.origin) || !uuid.test(grant.source) || grant.origin === grant.source ||
    grant.root !== root || !Array.isArray(grant.ids) || !grant.ids.length || grant.ids.length > 32 ||
    new Set(grant.ids).size !== grant.ids.length ||
    grant.ids.some(id => !uuid.test(id))) throw Error('Invalid Tasks host grant.');

const load = name => import(pathToFileURL(join(plugin, 'src', name)).href);
const { socketDir, socketPath } = await load('paths.mjs');
const { WorkerClient } = await load('worker-client.mjs');
const { sign, signAdoption, contextKey } = await load('context.mjs');
privatePath(socketDir, 'isDirectory');
privatePath(socketPath, 'isSocket');
privatePath(contextKey, 'isFile');

function exact(request, keys) {
  if (!request || Object.getPrototypeOf(request) !== Object.prototype ||
      Object.keys(request).some(key => !keys.includes(key))) throw Error('Invalid Tasks Relay fields.');
}

function note(value, limit) {
  if (typeof value !== 'string' || !value.trim() || value.includes('\0') || value.length > limit)
    throw Error('Provide concrete evidence or a scoped follow-up.');
  return value.trim();
}

const client = new WorkerClient(socketPath, plugin);
const id = process.argv[2];
const raw = readFileSync(0);
try {
  if (!/^[a-z0-9][a-z0-9-]{0,54}$/.test(id) || raw.length > contract.inboxBytes) throw Error('Invalid request envelope.');
  const { project, action, ...args } = JSON.parse(raw.toString('utf8'));
  if (project !== profile.name) throw Error('The Relay Tasks host is registered only for the approved project.');
  const caller = { origin: grant.origin, roots: [root] };
  const call = (method, fields = {}) => client.request(method, {
    ...fields, ...caller, hostProof: sign(caller.origin, caller.roots)
  }, AbortSignal.timeout(20000));

  async function inspect(target, fields = {}) {
    if (!grant.ids.includes(target)) throw Error('Task ID is outside the approved transfer.');
    return call('inspect', { id: target, ...fields });
  }

  let result;
  if (action === 'relay_adopt') {
    exact(args, []);
    const tasks = [];
    for (const target of grant.ids) {
      let task;
      try { task = await inspect(target); }
      catch {
        const adopted = await call('adopt', {
          id: target, fromOrigin: grant.source, includeRemote: false,
          adoptionProof: signAdoption(caller.origin, caller.roots, target)
        });
        if (adopted.adoptedCount !== 1) throw Error('Original Relay did not confirm transfer.');
        task = await inspect(target);
      }
      tasks.push(task);
    }
    result = { hostOrigin: grant.origin, source: grant.source, tasks };
  } else if (action === 'relay_inspect') {
    exact(args, ['target', 'expectedNotice', 'review', 'acknowledge', 'include',
      'filesKey','filesOffset','replyKey','replyOffset']);
    for (const name of ['files','reply']) {
      const key=args[name+'Key'], offset=args[name+'Offset'];
      if (key === undefined && offset === undefined) continue;
      if (typeof key !== 'string' || !key || key.length>200 || (name==='files' && !uuid.test(key)) ||
          !Number.isSafeInteger(offset) || offset<0 || args.include || args.review || args.acknowledge)
        throw Error('Use the current key and offset for a separate page read.');
    }
    if (args.review !== undefined && typeof args.review !== 'boolean' ||
        args.acknowledge !== undefined && typeof args.acknowledge !== 'boolean' ||
        (args.review || args.acknowledge) && !uuid.test(args.expectedNotice || '') ||
        args.expectedNotice !== undefined && !uuid.test(args.expectedNotice) ||
        args.review && args.acknowledge ||
        args.include !== undefined && (!Array.isArray(args.include) || args.include.length > 3 ||
          args.include.some(x => !['goal', 'diff', 'activity'].includes(x))))
      throw Error('Invalid review parameters or missing current notice.');
    const { target, ...fields } = args;
    result = await inspect(target, fields);
  } else if (['relay_accept', 'relay_resume', 'relay_recover', 'relay_ask_user'].includes(action)) {
    const recover = action === 'relay_recover';
    exact(args, recover ? ['target', 'expectedNotice'] : ['target', 'expectedNotice', 'note']);
    if (!uuid.test(args.expectedNotice || '')) throw Error('The current notice ID is required.');
    const task = await inspect(args.target, { expectedNotice: args.expectedNotice });
    const accept = action === 'relay_accept';
    const ask = action === 'relay_ask_user';
    if (accept && task.status !== 'review') throw Error('This task is not ready for acceptance.');
    if (recover && task.status !== 'blocked') throw Error('Only a blocked task can be reconciled.');
    if (!['blocked', 'review', 'waiting_user'].includes(task.status)) throw Error('This task cannot be resumed from the current state.');
    const fields = { id: args.target, expectedNotice: args.expectedNotice,
                     action: accept ? 'accept' : ask ? 'ask_user' : 'resume' };
    if (!recover) fields.note = note(args.note, task.kind === 'discussion' && !ask
      ? contract.discussionNote : contract.limits[ask ? 'ask_user' : accept ? 'accept' : 'followup']);
    if (accept && task.worktree) fields.waitForMerge = false;
    if (recover) fields.resumeIntent = 'recover';
    if (action === 'relay_resume') Object.assign(fields, { model, effort: 'high', resumeIntent: 'followup' });
    result = await call('control', fields);
  } else {
    throw Error('Unknown Tasks Relay action.');
  }
  console.log(JSON.stringify({ id, project, action, status: 'completed', relay: result }));
} catch (error) {
  console.log(JSON.stringify({ id, project: profile.name, status: 'rejected', error: String(error.message).slice(0, 500) }));
} finally {
  client.close();
}
