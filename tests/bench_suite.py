#!/usr/bin/env python3
"""Run the benchmark inventory serially. Defaults only exercise fixtures.
Pass --native for real model calls, --ssh ALIAS for cross-host fixtures and --browser for a headless browser.
Records may contain locally generated thread IDs. Keep raw output private.
"""
import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import time

def main():
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument('--output', required=True, type=Path)
    ap.add_argument('--checkout', type=Path, default=Path(__file__).resolve().parents[1])
    ap.add_argument('--native', action='store_true')
    ap.add_argument('--ssh')
    ap.add_argument('--browser', action='store_true')
    ap.add_argument('--desktop-codex', type=Path, help='Verify actual installed skill discovery in a temporary profile')
    ap.add_argument('--previous', type=Path, help='Prior checkout to install in the desktop fixture first')
    ap.add_argument('--extended', action='store_true')
    ap.add_argument('--faults', action='store_true',help='Exercise isolated host loss and concurrent writes')
    ap.add_argument('--user-service',action='store_true',help='Exercise ephemeral systemd or launchd services')
    ap.add_argument('--gemini-peer',help='Private checkout under /tmp/relay-… on the --ssh host')
    ap.add_argument('--encoding')
    ap.add_argument('--only', help='Comma-separated cases, still requires the corresponding opt-ins')
    ap.add_argument('--list', action='store_true')
    opt = ap.parse_args()
    if opt.ssh and not re.fullmatch(r'[a-zA-Z0-9_][\w.-]*',opt.ssh):
        ap.error('use a configured SSH alias')
    root, output = opt.checkout.resolve(), opt.output.resolve()
    py, node = [sys.executable, '-B'], ['node', '--disable-warning=ExperimentalWarning', '--expose-gc']
    tok = ['--encoding',opt.encoding] if opt.encoding else []
    suite = {}
    def add(key, args, outbound=False):
        suite[key] = (args,outbound)
    def js(name,*args):
        return [*node, 'tests/benchmark_'+name+'.mjs', '.', *args]
    def python(name,*args,checkout=True):
        return [*py,'tests/benchmark_'+name+'.py',*(['--checkout','.'] if checkout else []),*args]
    add('core',js('core','10000','151'))
    add('history',js('history','10000','256'))
    add('board-residency',js('history','10000','256','--board-residency'))
    add('checkpoints',js('checkpoints','151'))
    if opt.extended and (root/'tests/benchmark_file_pages.mjs').exists():
        add('file-pages',js('file_pages','5'))
    for workload in ['short','long','mixed']:
        add('streaming-'+workload,js('streaming',workload,'350','8'))
    add('recovery-history',js('recovery_history','41'))
    add('review-transactions',js('review_transactions','8','101'))
    add('hooks',python('hooks','--samples','41'))
    add('host-context',python('host_context',*tok))
    add('mcp-receipts',python('mcp_receipts',*tok))
    add('plugin-receipts',python('mcp_receipts','--plugin-entry',*tok))
    add('review-protocol',python('review_protocol',*tok))
    add('lifecycle',python('lifecycle'))
    for key,flags in [('review',['--group-review']),('accept',['--group-review','--group-accept']),
                      ('activity',['--group-review','--group-accept','--parallel-activity']),
                      ('streaming',['--parallel-streaming'])]:
        count={'review':3,'accept':1,'activity':20,'streaming':8}[key] if opt.extended else 1
        add('parallel-'+key,python('lifecycle','--count','32','--case','parallel','--rounds',str(count),*flags))
    if opt.extended:
        add('parallel-60',python('lifecycle','--case','parallel','--rounds','60'))
        add('parallel-activity-12',python('lifecycle','--case','parallel','--rounds','12','--parallel-activity'))
    add('shared-capacity',js('capacity'))
    add('entry-transports', [*node,'--test','tests/test_entry.mjs'])
    add('clean-context',python('clean_context',checkout=False))
    add('incidents',python('incidents',checkout=False))
    add('native-start',python('native_start','--threads','8','--rounds','5',checkout=False))
    add('prompt-wire',python('prompt_wire','--builtin-provider',*tok))
    add('prompt-inputs',python('prompt_wire','--builtin-provider','--input-snapshots',*tok))
    add('native-history',python('native_history'))
    if (root/'tests/benchmark_gemini.py').exists():
        add('gemini',python('gemini',checkout=False))
    if (root/'tests/benchmark_adapters.py').exists():
        add('adapters',python('adapters',checkout=False))
    if opt.faults:
        trials='3' if opt.extended else '1'
        cases='client-exit,term,kill,missing,drop-complete,split-return,split-wrong,split-offline'
        add('failover',[*py,'tests/failover/faultlab.py','.',trials,cases])
        add('burst',[*py,'tests/failover/burst.py','.',trials])
    if opt.user_service:
        add('user-service',python('service','--user-service','--rounds','4' if opt.extended else '2',checkout=False),True)
        add('worker-loss',python('service','--user-service','--worker-loss','--rounds','2' if opt.extended else '1',checkout=False),True)
    if opt.gemini_peer:
        if not opt.ssh: ap.error('--gemini-peer requires --ssh')
        add('gemini-ssh',python('gemini','--ssh',opt.ssh,'--peer',opt.gemini_peer,checkout=False),True)
    if opt.browser:
        add('browser',[*node,'scripts/benchmark.mjs'])
    if opt.previous and not opt.desktop_codex:
        ap.error('--previous requires --desktop-codex')
    if opt.desktop_codex:
        previous = ['--previous',str(opt.previous.resolve())] if opt.previous else []
        add('desktop-skill',python('desktop_skill','--codex',str(opt.desktop_codex.resolve()),*previous))
    if opt.ssh:
        for compression in ('no','yes'):
            add('ssh-'+compression,js('ssh',opt.ssh,'8',compression),True)
    if opt.native:
        for case in ['simple','complex','long','discussion']:
            add('native-'+case,python('lifecycle','--native','--case',case),True)
        add('native-paired',python('lifecycle','--native','--case','simple','--rounds','3','--compare-input-snapshots'),True)
        add('native-dependencies',python('native_dependencies',checkout=False),True)
        add('native-peers',python('peers',checkout=False),True)
        add('native-goal',python('native_goal',checkout=False),True)
        if opt.user_service:
            add('native-host-loss',python('service','--user-service','--native','--modes','write',
                '--rounds','2' if opt.extended else '1',checkout=False),True)
        if opt.ssh:
            add('native-ssh',python('lifecycle','--native','--host',opt.ssh,'--case','simple'),True)
        if (root/'tests/benchmark_gemini.py').exists():
            add('native-gemini',python('gemini','--native',checkout=False),True)
            if opt.gemini_peer:
                add('native-gemini-ssh',python('gemini','--native','--ssh',opt.ssh,'--peer',opt.gemini_peer,checkout=False),True)
    if opt.only:
        keys = opt.only.split(',')
        if set(keys)-suite.keys(): ap.error('unavailable or missing opt-in: '+str(set(keys)-suite.keys()))
        suite = {k:suite[k] for k in keys}
    if opt.list:
        print('\n'.join(suite));return 0
    output.mkdir(parents=True,mode=0o700,exist_ok=True)
    if (output/'runs.jsonl').exists() or any((output/(key+ext)).exists() for key in suite for ext in ('.out','.err')):
        output = Path(tempfile.mkdtemp(prefix='run-',dir=output))
        print('Recording a separate run in',output,flush=True)
    revision = subprocess.check_output(['git','rev-parse','HEAD'],cwd=root,text=True).strip()
    manifest = json.loads((root/'dist/runtime-manifest.json').read_text())
    node_version = subprocess.check_output(['node','--version'],cwd=root,text=True).strip()
    failed = []
    with tempfile.TemporaryDirectory(prefix='bench-home-',dir='/tmp') as temp:
        Path(temp,'.codex').mkdir(mode=0o700)
        for key,(args,outbound) in suite.items():
            env = {k:v for k,v in os.environ.items() if not k.startswith(('CODEX_RELAY_', 'ANTIGRAVITY_','RELAY_FIXTURE'))}
            if not outbound:
                env.update(HOME=temp,CODEX_HOME=temp+'/.codex',XDG_STATE_HOME=temp+'/state',
                           XDG_CONFIG_HOME=temp+'/config',XDG_CACHE_HOME=temp+'/cache',GIT_CONFIG_NOSYSTEM='1')
            start=time.monotonic()
            with (output/(key+'.out')).open('w') as out, (output/(key+'.err')).open('w') as err:
                result=subprocess.run(args,cwd=root,env=env,stdin=subprocess.DEVNULL,stdout=out,stderr=err)
            row=dict(name=key,revision=revision,buildId=manifest['buildId'],node=node_version,
                     python=sys.version.split()[0],sha256=hashlib.sha256((output/(key+'.out')).read_bytes()).hexdigest(),
                     platform=sys.platform,ok=result.returncode==0,code=result.returncode,
                     elapsed_s=round(time.monotonic()-start,3))
            if result.returncode:failed.append(key)
            with (output/'runs.jsonl').open('a') as log:print(json.dumps(row),file=log)
            print('PASS' if row['ok'] else 'FAIL',key,row['elapsed_s'],flush=True)
    return int(bool(failed))

if __name__=='__main__':sys.exit(main())
