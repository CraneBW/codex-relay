#!/usr/bin/env python3
"""Offline failover experiment. python3 -B faultlab.py /path/to/codex-relay [iterations] [case,...].
All child processes, databases, sockets, git project and target leases use a disposable test directory.
The launcher reads the named checkout only. There is no real model, SSH, desktop or agentapi.
"""
import os,sys,sqlite3,json,subprocess as sp,tempfile,time,shutil,uuid,signal
from pathlib import Path
from contextlib import closing
os.umask(0o077)
src=Path(sys.argv[1]).resolve()
here=Path(__file__).resolve().parent
node=shutil.which('node')
build=json.loads((src/'dist/runtime-manifest.json').read_text())['buildId']
def ms():return round(time.monotonic()*1000)
def wait(f,s=9):
 end=time.monotonic()+s
 while time.monotonic()<end:
  r=f()
  if r:return r
  time.sleep(.025)
 raise TimeoutError(f.__name__)
def trial(action,mode,idx):
 with tempfile.TemporaryDirectory(prefix='relaylab-',dir='/tmp') as d:
  root=Path(d).resolve();(root/'fixture.flag').touch()
  tool=root/'fixture';shutil.copy(here/'fixture.py',tool);tool.chmod(0o700)
  project=root/'repo';project.mkdir()
  if mode=='worktree':
   for cmd in (['init','-q'],['-c','user.name=Fixture','-c','user.email=sandbox@example.invalid','commit','-qm','empty','--allow-empty']):
    sp.run(['git',*cmd],cwd=project,env={'HOME':str(root),'PATH':os.environ['PATH'],'GIT_CONFIG_NOSYSTEM':'1'},check=True)
  endpoint=root/'s';db=root/'db'/'tasks.sqlite'
  route='d-000000af'
  split=action.startswith('split')
  env=dict(HOME=str(root),TMPDIR=str(root),PATH=os.environ['PATH'],CODEX_HOME=str(root/'fake-codex'),PYTHONDONTWRITEBYTECODE='1',
    CODEX_RELAY_DATA=str(db.parent),CODEX_RELAY_TARGET_DATA=str(root/'leases'),CODEX_RELAY_SOCKET_DIR=str(endpoint),
    CODEX_RELAY_CODEX=str(tool),CODEX_RELAY_AGENTAPI=str(tool),RELAY_LAB=str(root),
    CODEX_RELAY_SSH='/usr/bin/false',CODEX_RELAY_RETENTION_DAYS='0',
    RELAY_DROP=str(int(action=='drop-complete')),GIT_CONFIG_NOSYSTEM='1')
  if not split:env.update(CODEX_RELAY_REPLY_ROUTE=route)
  if split:env.update(ANTIGRAVITY_LS_ADDRESS='offline-test')
  who=dict(origin=str(uuid.uuid4()),roots=[str(project)],replyRoute=route)
  records=[];trace=root/'trace'
  def events(k):
   if not trace.exists():return []
   return [json.loads(v) for v in trace.read_text().splitlines() if v.endswith('}') and json.loads(v)['k']==k]
  def get():
   if not db.exists():return {}
   with closing(sqlite3.connect(db.as_uri()+'?mode=rw',uri=True)) as c:
    if not c.execute("select 1 from sqlite_master where name='tasks'").fetchone():return {}
    rows=c.execute('select body from tasks').fetchall()
    assert len(rows)<=1
    return json.loads(rows[0][0]) if rows else {}
  def spawn(*args):
   p=sp.Popen([node,'--no-warnings',*map(str,args)],cwd=src,env=env,stdin=sp.DEVNULL,stdout=sp.PIPE,stderr=sp.PIPE)
   records.append(p);return p
  def boot():
   p=spawn('sidecars/events/worker.mjs')
   def ready():
    if p.poll()!=None:raise RuntimeError(p.stderr.read()[:360])
    return (endpoint/'events.sock').is_socket() and (endpoint/'context.key').exists()
   wait(ready);return p
  def adapter(route_override=None):
   p=spawn(here/'adapter.mjs','adapter',json.dumps({**who,'replyRoute':route_override or route}))
   if p.stdout.readline().strip()!=b'ready':raise RuntimeError(p.stderr.read()[:320])
   return p
  def call(method,**kw):
   p=spawn(here/'adapter.mjs',method,json.dumps({**who,**kw}))
   out,err=p.communicate(timeout=10)
   if p.returncode:raise RuntimeError(err[:450])
   return json.loads(out)
  def stop(p,hard=False):
   if p.poll()==None:
    if hard:p.kill()
    else:p.terminate()
    p.wait(timeout=11)
  def snapshot():
   t=get()
   return {k:t.get(k) for k in ('status','lease','turnPending','recovering','targetActive','targetStopPending','delivery')}
  result=dict(platform=sys.platform,case=action,mode=mode,iteration=idx,build=build[:12])
  try:
   w=boot()
   if split:sender=adapter()
   args=dict(mode='read' if mode=='read' else 'write',worktree=mode=='worktree',requestKey='once',cwd=str(project),title='counter',goal='local fixture')
   tid=call('dispatch',**args)['id']
   wait(lambda:len(events('tick'))>=3 and get().get('status')=='running')
   assert call('dispatch',**args)['id']==tid
   result['one_task_after_retry']=True
   before=get();seq=len(events('tick'));when=ms()
   if action in ('term','kill','missing'):
    stop(w,action!='term')
    result['stop_ms']=ms()-when
    time.sleep(.18)
    result['after_stop']=snapshot()
    if action=='missing':(root/'hide').touch()
    # Stale Unix domain socket can remain after SIGKILL.
    (endpoint/'events.sock').unlink(missing_ok=True)
    (root/'allow').touch()
    w=boot()
   elif split:
    stop(sender,True)
    time.sleep(.25)
    if action=='split-return':sender=adapter()
    (root/'allow').touch()
   else:
    time.sleep(.25)
    (root/'allow').touch()
   if action=='drop-complete':
    wait(lambda:get().get('status')=='blocked' and get().get('delivery')=='sent')
    first_notice=get()['noticeId']
    result['lost_ack']=snapshot()
    call('control',id=tid,action='resume',resumeIntent='recover',expectedNotice=get().get('noticeId'))
   wait(lambda:get().get('status') in ('blocked','review'))
   result['settled_ms']=ms()-when
   if action in ('split-offline','split-wrong'):
    wait(lambda:get().get('delivery')=='retry')
    result['offline']=snapshot()
    if action=='split-wrong':
     wrong=adapter('s-000000ab')
     time.sleep(.38)
     result['wrong_sends']=len(events('delivered'))
     assert result['wrong_sends']==0 and get().get('delivery')=='retry'
     stop(wrong)
    sender=adapter();started=ms()
   wait(lambda:events('delivered') and get().get('delivery')=='sent',40 if action in ('split-offline','split-wrong') else 5)
   if action in ('split-offline','split-wrong'):result['after_return_ms']=ms()-started
   after=get();turns=events('turn')
   messages=events('delivered')
   result.update(snapshot())
   result.update(starts=len(turns),effects=len(events('effect')),finished=len(events('finished')),interrupts=len(events('interrupt')),reconcile=len(events('reconcile')),
    same_thread=before['threadId']==after['threadId'],same_turn=before['turnId']==after['turnId'],markers=len(set(r['marker'] for r in turns)),
    preserved_ticks=len([e for e in events('tick') if e['turn']==before['turnId']])-seq,
    deliveries=len(messages),correct_target=all(m['target']==who['origin'] and tid in m['message'] for m in messages))
   result['current_notice_sends']=sum(after['noticeId'] in m['message'] for m in messages)
   if action=='drop-complete':assert first_notice!=after['noticeId'] and first_notice in messages[0]['message']
   if after['status']=='review':
    call('inspect',id=tid,review=True,expectedNotice=after['noticeId'],include=['full'])
    call('control',id=tid,action='accept',expectedNotice=after['noticeId'],note='read fixture evidence and checked counter',**({'mergeStrategy':'skip'} if mode=='worktree' else {}))
    wait(lambda:get()['status']=='done')
    result['accepted']=True
   assert result['same_thread'] and result['correct_target'] and result['current_notice_sends']==1 and result['deliveries']==(2 if action=='drop-complete' else 1)
   if split or action=='client-exit':
    assert result['same_turn'] and result['effects']==1 and result['finished']==1
   if action=='missing':assert result['effects']==1 and result['status']=='blocked'
   if action in ('term','kill') and mode!='read':
    assert after.get('reconciliation') and after.get('lease') and after['status']=='blocked'
    assert result['same_turn'] and result['effects']==result['starts']==1
    call('control',id=tid,action='resume',resumeIntent='recover',expectedNotice=after['noticeId'])
    wait(lambda:get()['status']=='blocked' and get()['noticeId']!=after['noticeId'] and get().get('delivery')=='sent')
    assert len(events('effect'))==1 and len(events('turn'))==1
    next_notice=get()['noticeId']
    call('control',id=tid,action='resume',resumeIntent='followup',expectedNotice=next_notice,note='verify-existing-effect')
    wait(lambda:get()['status']=='review' and get().get('delivery')=='sent')
    assert get()['threadId']==after['threadId'] and len(events('verified'))==1 and len(events('effect'))==1
    result.update(verified_followup=True,recover_no_replay=True)
   return result
  except BaseException:
   print('failed',action,mode,snapshot(),'trace counts',[(k,len(events(k))) for k in ('turn','tick','effect','delivered','reconcile','completed','interrupted')],file=sys.stderr)
   raise
  finally:
   for x in reversed(records):
    try:stop(x)
    except sp.TimeoutExpired:stop(x,True)
    if x.returncode not in (0,-9,-15):
     try:print(x.stderr.read()[:300],file=sys.stderr)
     except:pass
if __name__=='__main__':
 cases=sys.argv[3].split(',') if len(sys.argv)>3 else ['client-exit','term','kill','missing','drop-complete','split-return']
 modes=sys.argv[4].split(',') if len(sys.argv)>4 else ['write','read','worktree']
 for i in range(int(sys.argv[2]) if len(sys.argv)>2 else 1):
  for action in cases:
   for mode in modes:
    print(json.dumps(trial(action,mode,i+1)),flush=True)
