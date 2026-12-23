#!/usr/bin/env python3
"""Eight concurrent disposable writers, real Relay worker plus real sidecar as sender.
Use source scripts from a pinned local build. Replaces Codex and agentapi inside a new /tmp sandbox only."""
import os,sys,shutil,json,sqlite3,time,tempfile,subprocess as sp,uuid,collections as C
from contextlib import closing
from pathlib import Path
from faultlab import src,node,here,wait,ms,build
def trial(case,run):
 n=8
 with tempfile.TemporaryDirectory(prefix='relaylab-',dir='/tmp') as d:
  p=Path(d).resolve(); (p/'fixture.flag').touch()
  tool=p/'fixture';shutil.copy(here/'fixture.py',tool);tool.chmod(0o700)
  sender=p/'receiver'
  sender.write_text("""#!/usr/bin/env python3
import os,sys,time,json,sqlite3,re
from pathlib import Path
p=Path(os.environ['RELAY_LAB'])
assert p.name.startswith('relaylab-') and Path.home()==p and (p/'fixture.flag').is_file() and sys.argv[1]=='send-message'
ids=re.findall(r'expectedNotice\\s+([0-9a-f-]{36})',sys.argv[3])
assert ids
with sqlite3.connect(p/'inbox') as c:
 c.execute('create table if not exists inbox(target text, notice text, count int,primary key(target,notice))')
 c.execute('begin immediate')
 for notice in ids:
  c.execute('insert into inbox values(?,?,1) on conflict(target,notice) do update set count=count+1',(sys.argv[2],notice))
 dup=c.execute('select count from inbox where notice=?',(ids[0],)).fetchone()[0]>1
if os.getenv('INJECT')=='drop-ack' and not dup:sys.exit(1)
print('{}')
""");sender.chmod(0o700)
  route='d-0000aaba';endpoint=p/'socket';db=p/'data/tasks.sqlite'
  env=dict(HOME=str(p),TMPDIR=str(p),PATH=os.environ['PATH'],CODEX_HOME=str(p/'test-codex'),CODEX_RELAY_SOCKET_DIR=str(endpoint),CODEX_RELAY_DATA=str(db.parent),
   CODEX_RELAY_TARGET_DATA=str(p/'target'),CODEX_RELAY_CODEX=str(tool),CODEX_RELAY_AGENTAPI=str(sender),RELAY_LAB=str(p),INJECT=case,
   CODEX_RELAY_SSH='/usr/bin/false',CODEX_RELAY_RETENTION_DAYS='0',GIT_CONFIG_NOSYSTEM='1',PYTHONDONTWRITEBYTECODE='1')
  root=p/'repo';root.mkdir();origin=str(uuid.uuid4())
  who=dict(origin=origin,roots=[str(root)],replyRoute=route)
  procs=[]
  def rows():
   with closing(sqlite3.connect(db.as_uri()+'?mode=ro',uri=True)) as c:
    return [json.loads(z[0]) for z in c.execute('select body from tasks order by rowid')]
  def log(k):
   if not (p/'trace').exists():return []
   return [q for l in (p/'trace').read_text().splitlines() if l.endswith('}') and (q:=json.loads(l))['k']==k]
  def spawn(r=None,owner=False):
   en={**env}
   if r:en.update(CODEX_RELAY_REPLY_ROUTE=r)
   child=sp.Popen([node,'--no-warnings','sidecars/events/worker.mjs'],cwd=src,env=en,stdin=sp.DEVNULL,stdout=sp.DEVNULL,stderr=sp.PIPE)
   procs.append(child)
   def ready():
    if child.poll()!=None:raise RuntimeError(child.stderr.read()[:300])
    return (endpoint/('events.sock' if owner else 'n-'+r+'.sock')).is_socket()
   wait(ready,15)
   return child
  def kill(proc):
   if proc.poll()==None:proc.kill()
   proc.wait(timeout=7)
  def cli(method,**opts):
   a=sp.run([node,'--no-warnings',str(here/'adapter.mjs'),method,json.dumps({**who,**opts})],cwd=src,env=env,stdin=sp.DEVNULL,capture_output=True,timeout=12)
   if a.returncode:raise RuntimeError(a.stderr[:310])
   return json.loads(a.stdout)
  def progress(t):
   return C.Counter(r['turn'] for r in log('tick'))
  try:
   dual=case!='host-owner'
   if dual:
    service=spawn(None,True)
    host=spawn(route)
   else:host=service=spawn(route,True)
   ids=[]
   for i in range(n):
    sub=root/str(i);sub.mkdir()
    r=cli('dispatch',mode='write',cwd=str(sub),requestKey='trial-'+str(i),title='counter',goal='disposable counter')
    ids.append(r['id'])
   def all_started():
    current=rows()
    errors=[(i,r['status'],str((r.get('result') or {}).get('evidence',''))[:240])
     for i,r in enumerate(current) if r['status'] not in ('queued','starting','running')]
    if errors:raise RuntimeError((case,run,'unexpected startup result',errors))
    return len(progress(None))==n and all(r['status']=='running' for r in current)
   wait(all_started,15)
   initial=rows();assert [a['id'] for a in initial]==ids and len(log('turn'))==n
   started=ms();saved=progress(None)
   if case!='drop-ack':
    kill(host)
    time.sleep(.36)
    for name in ['n-'+route+'.sock']+(['events.sock'] if not dual else []):(endpoint/name).unlink(missing_ok=True)
    host=spawn(route,not dual)
   progressed=progress(None)
   continuous=sum(progressed[a['turnId']]-saved[a['turnId']]>=4 for a in initial)
   if dual:assert service.poll()==None
   (p/'allow').touch()
   outcome='review' if dual else 'blocked'
   wait(lambda:all(a['status']==outcome and a['delivery']=='sent' for a in rows()),19)
   duration=ms()-started
   final=rows()
   with closing(sqlite3.connect((p/'inbox').as_uri()+'?mode=ro',uri=True)) as c:received=c.execute('select * from inbox').fetchall()
   assert {(origin,r['noticeId'])for r in final}=={(e[0],e[1])for e in received} and len(received)==n
   preserved=sum(a.get('turnId')==b.get('turnId') for a,b in zip(initial,final))
   result=dict(case=case,run=run,platform=sys.platform,source=build[:12],tasks=n,
     same_threads=sum(a['threadId']==b['threadId'] for a,b in zip(initial,final)),same_turns=preserved,
     turns=len(log('turn')),effects=len(log('effect')),finished=len(log('finished')),retry_to_sent_ms=duration,
     receiver_observations=sum(x[2]for x in received),unique_received=len(received),
     in_flight_progress=continuous if case!='drop-ack' else None,all_routes_correct=True)
   if dual:
    assert preserved==n and result['effects']==n
    if case!='drop-ack':assert continuous==n
   else:
    assert preserved==n and result['effects']==n and result['finished']==0
    assert all(a.get('reconciliation') and a['lease'] for a in final)
    for a in final:
     cli('control',action='resume',id=a['id'],expectedNotice=a['noticeId'],resumeIntent='followup',note='verify-existing-effect')
    wait(lambda:all(a['status']=='review' and a['delivery']=='sent' for a in rows()),15)
    final=rows()
    result['verified_followups']=len(log('verified'))
    assert result['verified_followups']==n and len(log('effect'))==n
   assert result['same_threads']==n and result['finished']==(n if dual else 0)
   if case=='drop-ack':assert result['receiver_observations']==2*n and all(row[2]==2 for row in received)
   for item in final:
    cli('inspect',id=item['id'],expectedNotice=item['noticeId'],review=True,include=['full'])
    cli('control',id=item['id'],expectedNotice=item['noticeId'],action='accept',note='local fixture receipt')
   result['done']=sum(r['status']=='done' for r in rows());assert result['done']==n
   return result
  finally:
   for proc in reversed(procs):
    if proc.poll()==None:
     proc.terminate()
     try:proc.wait(timeout=10)
     except sp.TimeoutExpired:kill(proc)
if __name__=='__main__':
 for n in range(int(sys.argv[2]) if len(sys.argv)>2 else 1):
  for case in ['host-owner','split','drop-ack']:
   print(json.dumps(trial(case,n+1)),flush=True)
