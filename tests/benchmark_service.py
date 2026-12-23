#!/usr/bin/env python3
"""Exercise host loss with disposable services. Only --native runs a signed-in Codex."""
import argparse
from contextlib import closing
from hashlib import sha256
import json
import os
from pathlib import Path
import shutil
import sqlite3
import subprocess as sp
import sys
import tempfile
import time
import uuid

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
NODE = shutil.which('node')
MAC = sys.platform == 'darwin'
DIGEST = lambda s: sha256(s.encode()).hexdigest()

def wait(check, seconds=12):
    end = time.monotonic() + seconds
    while time.monotonic() < end:
        data = check()
        if data:
            return data
        time.sleep(.02)
    raise TimeoutError(check.__name__)

NATIVE_STEP = """\
import json, os, time
from pathlib import Path

def record(kind, **fields):
    with Path('progress.jsonl').open('a') as out:
        print(json.dumps(dict(k=kind, pid=os.getpid(), **fields)), file=out, flush=True)

group = Path('/proc/self/cgroup')
record('effect', group=group.read_text().strip() if group.exists() else '')
for count in range(400):
    record('tick')
    if Path('allow').is_file():
        record('finished')
        print('VERIFIED_' + Path('allow').read_text().strip())
        break
    time.sleep(.1)
else:
    raise TimeoutError('No confirmation from harness')
"""


def run(profile, mode, iteration, hard, worker_loss=False, native=False):
    with tempfile.TemporaryDirectory(dir='/tmp', prefix='relaylab-') as base:
        home = Path(base).resolve()
        (home / 'fixture.flag').touch()
        tool = home / 'fixture'
        shutil.copy(HERE / 'failover/fixture.py', tool)
        tool.chmod(0o700)
        project = home / 'repo'
        project.mkdir()
        data = home / '.dsh/codex-relay' if profile == 'dsh' else home / 'data'
        data.mkdir(mode=0o700, parents=True)
        api = home / 's'
        origin, route = str(uuid.uuid4()), 'd-000000af'
        if profile == 'dsh':
            suffix = DIGEST(str(data))[:16]
            api = Path('/tmp') / ('codex-relay-dsh-' + str(os.getuid()) + '-' + suffix)
            route = 'h-' + suffix[:8]
            key=bytearray.fromhex(DIGEST('codex-relay:dsh\0fixture-owner')[:32])
            key[6]=(key[6]&15)|128
            key[8]=(key[8]&63)|128
            origin=str(uuid.UUID(bytes=bytes(key)))
        api.mkdir(mode=0o700)
        sig = json.dumps([str(data),str(api.resolve())],separators=(',',':'))
        unit = 'local.codex-relay.' + profile + '.' + DIGEST(sig)[:20]
        label = 'gui/' + str(os.getuid()) + '/' + unit if MAC else unit + '.service'
        info = ['launchctl','print',label] if MAC else ['systemctl','--user','show','--property=LoadState','--value',label]
        def registered():
            q = sp.run(info, capture_output=True)
            return q.returncode == 0 and (MAC or q.stdout.strip() != b'not-found')
        assert not registered()
        env = {k:v for k,v in os.environ.items() if k in
               ('PATH','LANG','USER','LOGNAME','XDG_RUNTIME_DIR','DBUS_SESSION_BUS_ADDRESS')}
        env.update(HOME=str(home), RELAY_LAB=str(home), CODEX_HOME=str(home/'fake-codex'),
                   CODEX_RELAY_DATA=str(data),CODEX_RELAY_TARGET_DATA=str(home/'leases'),
                   CODEX_RELAY_CODEX=str(tool),CODEX_RELAY_AGENTAPI=str(tool),CODEX_RELAY_SSH='/usr/bin/false',
                   CODEX_RELAY_SOCKET_DIR=str(api), CODEX_RELAY_REPLY_ROUTE=route,
                   CODEX_RELAY_HOST_MODE='service',CODEX_RELAY_RETENTION_DAYS='0',GIT_CONFIG_NOSYSTEM='1')
        if native:
            assert mode == 'write' and not worker_loss
            env.update(CODEX_RELAY_CODEX=shutil.which('codex'),
                       CODEX_HOME=os.environ.get('CODEX_HOME', str(Path.home()/'.codex')))
            assert env['CODEX_RELAY_CODEX'], 'Native test needs a signed-in Codex CLI'
            check_token = uuid.uuid4().hex
            (project/'step.py').write_text(NATIVE_STEP)
        if mode=='worktree':
            sp.run(['git','init','-q'],cwd=project,env=env,check=True)
            sp.run(['git','-c','user.name=Fixture','-c','user.email=fixture@example.invalid',
                    'commit','--allow-empty','-qm','initial'],cwd=project,env=env,check=True)
        db = data/'tasks.sqlite'
        trace = home/'trace'
        procs = []
        def task():
            if not db.exists():return {}
            with closing(sqlite3.connect(db.as_uri()+'?mode=ro',uri=True)) as con:
                rows=con.execute('SELECT body FROM tasks').fetchall()
            assert len(rows)<=1
            return json.loads(rows[0][0]) if rows else {}
        def events(kind):
            path = project/'progress.jsonl' if native and kind != 'delivered' else trace
            if not path.exists(): return []
            return [item for line in path.read_text().splitlines() if line.endswith('}')
                    for item in [json.loads(line)] if item['k']==kind]
        def start(override=route):
            path = HERE/'failover/dsh.mjs' if profile=='dsh' else ROOT/'sidecars/events/host.mjs'
            child = sp.Popen([NODE,'--no-warnings',str(path)],cwd=ROOT, stdin=sp.DEVNULL,
                             env={**env,'CODEX_RELAY_REPLY_ROUTE':override},stderr=sp.PIPE)
            procs.append(child)
            def ready():
                if child.poll() is not None:raise RuntimeError(child.stderr.read()[:800])
                return (api/'events.sock').is_socket() and (api/('n-'+override+'.sock')).is_socket()
            wait(ready)
            return child
        def call(method,**fields):
            args = dict(origin=origin,roots=[str(project)],replyRoute=route,**fields)
            return json.loads(sp.check_output([NODE,'--no-warnings',str(HERE/'failover/adapter.mjs'),
                              method,json.dumps(args)],cwd=ROOT,env=env,timeout=8))
        def stop(child,force=False):
            if child.poll() is None:
                child.kill() if force else child.terminate()
                child.wait(timeout=10)
        result = dict(platform=sys.platform,profile=profile,mode=mode,round=iteration,signal='KILL' if hard else 'TERM')
        try:
            start_time = time.monotonic()
            owner = start()
            health = call('health')
            assert health['service']==unit and health['executionOwner']==('launchd' if MAC else 'systemd')
            for verb in ['start','status']:
                check=json.loads(sp.check_output([NODE,'--no-warnings',str(ROOT/'scripts/managed-worker.mjs'),
                    verb,profile],env=env,timeout=10))
                assert check['service']==unit and check['managed'] and check['status']=='current'
            result.update(manager=health['executionOwner'],build=health['buildId'][:12],
                          startup_ms=round((time.monotonic()-start_time)*1000,1))
            opts = dict(mode='read' if mode=='read' else 'write',worktree=mode=='worktree',requestKey='one',
                        cwd=str(project),title='counter',goal='local fixture')
            if native:
                opts.update(model='gpt-6.2-sol',effort='high',goal=(
                    'Isolated process survival test. Run python3 -B step.py exactly once in this directory. '
                    'The script records local heartbeats until the harness confirms, then prints a random line. '
                    'Wait for it. Return that entire line as summary and outcome done. '
                    'Do not modify the script, write any other file yourself, access network or retry.'))
                result['native']=True
            tid = call('dispatch',**opts)['id']
            wait(lambda:len(events('tick'))>=3,120 if native else 12)
            before = task()
            assert before.get('turnId') and before.get('threadId')
            stop_cmd=[NODE,'--no-warnings',str(ROOT/'scripts/managed-worker.mjs'),'stop',profile]
            if iteration==1 and mode=='write' and not worker_loss:
                refusal=sp.run(stop_cmd,env=env,text=True,capture_output=True,timeout=12)
                assert refusal.returncode and '活动任务' in refusal.stderr and registered()
                result['activeStopRefused']=True
            if not MAC:
                group = events('effect')[0]['group']
                assert group.rstrip().endswith('.scope') and unit not in group, group
                result['separate_job_scope']=True
            if worker_loss:
                # The disposable manager label is derived from a fresh random
                # HOME and was verified absent before this trial.
                assert registered() and (home/'fixture.flag').is_file()
                cmd=(['launchctl','kill','SIGKILL',label] if MAC else
                    ['systemctl','--user','kill','--kill-whom=main','--signal=SIGKILL',label])
                at=time.monotonic()
                sp.run(cmd,check=True,timeout=10)
                wait(lambda:task().get('status')=='blocked' and task().get('delivery')=='sent',30)
                after=task()
                assert after['threadId']==before['threadId'] and after.get('lease') and after.get('reconciliation')
                assert 'resumeIntent=recover' in events('delivered')[0]['message']
                assert len(events('effect'))==len(events('turn'))==1
                assert call('health')['service']==unit and owner.poll() is None
                result.update(worker_loss=True,blocked_ms=round((time.monotonic()-at)*1000,1))
                call('control',id=tid,action='resume',resumeIntent='followup',
                     expectedNotice=after['noticeId'],note='verify-existing-effect')
                wait(lambda:task()['status']=='review' and task().get('delivery')=='sent')
                reviewed=task()
                assert reviewed['threadId']==after['threadId'] and len(events('verified'))==len(events('effect'))==1
                call('inspect',id=tid,review=True,expectedNotice=reviewed['noticeId'],include=['full'])
                call('control',id=tid,action='accept',expectedNotice=reviewed['noticeId'],note='counter verified',
                     **({'mergeStrategy':'skip'} if mode=='worktree' else {}))
                wait(lambda:task()['status']=='done')
                assert len(events('delivered'))==2
                result.update(effects=1,same_thread=True,reconciled=True,deliveries=2,accepted=True)
                return dict(result,removed=True)
            stop(owner,hard)
            n = len(events('tick'))
            wait(lambda:len(events('tick'))>n+4)
            assert call('dispatch',**opts)['id']==tid
            if native:
                (project/'allow').write_text(check_token)
            else:
                (home/'allow').touch()
            wait(lambda:task().get('delivery')=='retry' and task().get('noticeRouteWaiting'),120 if native else 12)
            if profile=='ag':
                wrong=start('s-000000ab')
                time.sleep(.12)
                assert not events('delivered') and task().get('delivery')=='retry'
                stop(wrong)
                result['wrong_route_sends']=0
            at=time.monotonic()
            start()
            wait(lambda:events('delivered') and task().get('delivery')=='sent',5)
            result['reconnect_ms']=round((time.monotonic()-at)*1000,1)
            after = task()
            assert before['threadId']==after['threadId'] and before['turnId']==after['turnId']
            assert len(events('effect'))==len(events('finished'))==1
            if native:
                assert after['status']=='review' and 'VERIFIED_'+check_token in json.dumps(after['result'])
                assert (project/'step.py').read_text()==NATIVE_STEP
                rows = events('effect')+events('tick')+events('finished')
                assert len(set(e['pid'] for e in rows))==1
                result.update(same_process=True,verified_output=True,ticks_after_exit=len(events('tick'))-n)
            else:
                assert len(events('turn'))==1
            sent=events('delivered')
            assert len(sent)==1 and sent[0]['target']==('fixture-owner' if profile=='dsh' else origin)
            assert after['noticeId'] in sent[0]['message'] and tid in sent[0]['message']
            call('inspect',id=tid,review=True,expectedNotice=after['noticeId'],include=['full'])
            call('control',id=tid,action='accept',expectedNotice=after['noticeId'],note='verified single effect',
                 **({'mergeStrategy':'skip'} if mode=='worktree' else {}))
            wait(lambda:task()['status']=='done')
            result.update(effects=1,same_thread=True,same_turn=True,deliveries=1,accepted=True)
        finally:
            for child in procs:
                stop(child)
            if result.get('accepted') and registered():
                status=json.loads(sp.check_output(stop_cmd,env=env,timeout=50))
                assert status['status']=='stopped' and status['service']==unit
                wait(lambda:not registered())
            if registered():
                cmd=['launchctl','bootout',label] if MAC else ['systemctl','--user','stop',label]
                sp.run(cmd,check=True,timeout=45)
                wait(lambda:not registered())
            assert not registered()
            if (data/'worker.log').exists() and not result.get('accepted'):
                print((data/'worker.log').read_text()[-800:], file=sys.stderr)
            if profile=='dsh':shutil.rmtree(api)
        return dict(result,removed=True)

if __name__=='__main__':
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--user-service',action='store_true',required=True)
    parser.add_argument('--worker-loss',action='store_true')
    parser.add_argument('--native', action='store_true', help='Real Codex in an isolated writable test directory')
    parser.add_argument('--rounds',type=int,default=2)
    parser.add_argument('--profiles',default='ag,dsh')
    parser.add_argument('--modes',default='read,write,worktree')
    opt=parser.parse_args()
    if opt.native and (opt.modes != 'write' or opt.worker_loss):
        parser.error('--native requires --modes write and host loss only')
    os.umask(0o077)
    # A launchd worker has no implicit access to the caller's Documents folder.
    # Exercise the same retained, verified install as the login services.
    with tempfile.TemporaryDirectory(dir='/tmp',prefix='relay-service-') as install:
        package=json.loads(sp.check_output([NODE,str(ROOT/'scripts/service-runtime.mjs')],
            env=dict(os.environ,HOME=install),cwd=ROOT,timeout=25))
        ROOT=Path(package['root'])
        assert ROOT.is_relative_to(Path(install).resolve())
        for i in range(opt.rounds):
            for profile in opt.profiles.split(','):
                for mode in opt.modes.split(','):
                    if opt.worker_loss and mode=='read':
                        continue
                    row=run(profile,mode,i+1,opt.worker_loss or not i%2,opt.worker_loss,opt.native)
                    assert row['build']==package['buildId'][:12]
                    print(json.dumps(row),flush=True)
