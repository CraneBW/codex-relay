#!/usr/bin/env python3
"""Isolated Codex protocol fixture. The only external effect is a counter in LAB."""
import os,sys,signal,time,json,uuid,subprocess,select
from pathlib import Path
p=Path(os.environ.get('RELAY_LAB',Path.home()))
assert p.name.startswith('relaylab-') and Path.home()==p and (p/'fixture.flag').exists()
def log(k,**kw):
 with (p/'trace').open('a') as f:f.write(json.dumps(dict(k=k,ts=time.monotonic_ns()//1000000,**kw))+'\n')
def save():
 path=p/(thread+'.json')
 temp=p/(thread+'.tmp');temp.write_text(json.dumps(turns));temp.replace(path)
def emit(**kw):print(json.dumps(kw),flush=True)
def answer(x,**kw):emit(id=x['id'],result=kw)
def send(method,**kw):emit(method=method,params=dict(threadId=thread,**kw))
def halt(*_):raise SystemExit(0)
if len(sys.argv)>1 and sys.argv[1]=='send-message':
 log('delivered',target=sys.argv[2],message=sys.argv[3])
 print('{}')
 sys.exit(0)
if len(sys.argv)>1 and sys.argv[1]=='tick':
 # A real, finite subprocess. It appends once before doing work.
 tag=sys.argv[2]
 log('effect',turn=tag,pid=os.getpid(),group=Path('/proc/self/cgroup').read_text().strip() if sys.platform=='linux' else None)
 for i in range(1000):
  if (p/'allow').exists():log('finished',turn=tag);sys.exit(0)
  if os.getppid()!=int(sys.argv[3]):log('lost_parent',turn=tag);sys.exit(17)
  log('tick',turn=tag)
  time.sleep(.015)
 sys.exit(20)
signal.signal(signal.SIGTERM,halt)
signal.signal(signal.SIGHUP,halt)
child=None;turn=None
def finish(state):
 global child
 if child:
  if child.poll() is None:child.terminate()
  child.wait(timeout=3);child=None
 turn['status']=state
 if state=='completed':
  turn['items'].append(dict(type='agentMessage',phase='final_answer',text=json.dumps(dict(outcome='done',summary='OK',evidence='local-counter',next=''))))
 save()
 log(state,turn=turn['id'])
 if state=='completed' and os.getenv('RELAY_DROP')=='1' and len(turns)==1:
  log('dropped_completion')
  sys.exit(0)
 send('turn/completed',turn=turn)
try:
 buf=b''
 while True:
  if child is not None and child.poll() is not None:
   if child.returncode:raise SystemExit(19)
   send('item/completed',turnId=turn['id'],item=dict(type='commandExecution',command='tick',id='cmd',status='completed',exitCode=0))
   finish('completed')
  if b'\n' not in buf:
   if not select.select([0],[],[],.01)[0]:continue
   more=os.read(0,65536)
   if not more:break
   buf+=more
   if b'\n' not in buf:continue
  raw,buf=buf.split(b'\n',1)
  x=json.loads(raw);m=x.get('method');a=x.get('params',{})
  if m=='initialize':answer(x,userAgent='offline-test',platformOs=sys.platform)
  elif m in ('thread/start','thread/resume'):
   thread=a.get('threadId') or str(uuid.uuid4())
   path=p/(thread+'.json')
   turns=json.loads(path.read_text()) if path.exists() else []
   log(m,thread=thread)
   answer(x,thread=dict(id=thread,cwd=a['cwd'],turns=[],status=dict(type='idle')),instructionSources=[])
  elif m=='thread/turns/list':
   log('reconcile')
   answer(x,data=[] if (p/'hide').exists() else list(reversed(turns)),nextCursor=None)
  elif m=='turn/start':
   turn=dict(id=str(uuid.uuid4()),items=[dict(type='userMessage',content=a['input'])],status='inProgress')
   turns.append(turn);save()
   log('turn',thread=thread,turn=turn['id'],marker=a['input'][0]['text'].split('\n')[0])
   answer(x,turn=turn);send('turn/started',turn=turn)
   if 'verify-existing-effect' in a['input'][0]['text']:
    log('verified',turn=turn['id'])
    finish('completed')
    continue
   send('item/started',turnId=turn['id'],item=dict(type='commandExecution',command='tick',id='cmd',status='inProgress'))
   child=subprocess.Popen([sys.executable,'-B',__file__,'tick',turn['id'],str(os.getpid())],stdin=subprocess.DEVNULL,stdout=subprocess.DEVNULL)
  elif m=='turn/interrupt':
   log('interrupt',turn=a.get('turnId'));answer(x)
   if turn and turn['status']=='inProgress':finish('interrupted')
  elif 'id' in x:answer(x)
finally:
 if child and child.poll() is None:child.terminate();child.wait(timeout=3)
