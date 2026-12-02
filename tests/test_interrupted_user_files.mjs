import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, openSync, closeSync, readFileSync, realpathSync,
  rmSync, symlinkSync, writeFileSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import test from 'node:test';
import { InstallTransaction } from '../scripts/install-transaction.mjs';

for (const oldManaged of [false, true]) {
  for (const newManaged of [false, true]) {
    const layout = managed => managed ? 'generation' : 'directory';
    test(`rollback retains user saves in the published candidate (${layout(oldManaged)} → ${layout(newManaged)})`, t => {
      const dir = realpathSync(mkdtempSync(join(tmpdir(), 'relay-preserve-files-')));
      t.after(() => rmSync(dir, { recursive:true, force:true }));
      const tx = new InstallTransaction(dir);
      t.after(() => tx.lock.close());
      if (oldManaged) {
        const previous = join(tx.generations, randomUUID());
        mkdirSync(previous, { recursive:true });
        symlinkSync(relative(dirname(tx.destination), previous), tx.destination);
      } else mkdirSync(tx.destination);
      writeFileSync(join(tx.destination, 'old-user-file'), 'old content');
      tx.begin();
      writeFileSync(join(tx.stage, 'managed-file'), 'distributed content');
      let openDraft, candidate, interruptedId;
      assert.throws(() => tx.switch({ version:'old', files:{} }, null, { data:[] }, {
        version:'new', buildId:newManaged ? 'a'.repeat(64) : null, commit:null,
      }, () => {
        candidate = realpathSync(tx.destination);
        interruptedId = JSON.parse(readFileSync(tx.journal, 'utf8')).id;
        writeFileSync(join(tx.destination, 'managed-file'), 'my local edit');
        openDraft = openSync(join(tx.destination, 'draft.md'), 'wx');
        writeSync(openDraft, 'before rollback');
        throw Error('interrupted before committing the generation');
      }), /interrupted before committing/);
      try {
        tx.recover();
        tx.recover();
        writeSync(openDraft, ' and after rollback');
      } finally { closeSync(openDraft); }
      assert.equal(readFileSync(join(tx.destination, 'old-user-file'), 'utf8'), 'old content');
      assert.equal(existsSync(join(tx.destination, 'draft.md')), false);
      const retained = newManaged ? candidate : join(tx.generations, interruptedId);
      assert.equal(readFileSync(join(retained, 'draft.md'), 'utf8'), 'before rollback and after rollback');
      assert.equal(readFileSync(join(retained, 'managed-file'), 'utf8'), 'my local edit');
      assert.equal(existsSync(tx.work), false);
    });
  }
}
