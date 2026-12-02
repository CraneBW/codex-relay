import assert from 'node:assert/strict';
import test from 'node:test';
import { replyRouteFromServer, validReplyRoute } from '../src/reply-route.mjs';

test('reply routes distinguish desktop and SSH while surviving restart and upgrades', () => {
  const dir = '/home/user/.gemini/antigravity';
  const desktop = replyRouteFromServer('/opt/Antigravity/resources/bin/language_server',
    ['--app_data_dir', dir, '--https_server_port=23456']);
  const first = replyRouteFromServer('/home/user/.antigravity-hub-server/bin/2.36.0-x64/language_server',
    ['--app_data_dir='+dir, '--https_server_port=12345']);
  const restarted = replyRouteFromServer('/opt/Antigravity/resources/bin/language_server',
    ['--app_data_dir='+dir+'/', '--https_server_port=54321', '--persistent_mode', '--workspace_id=another-live-session']);
  const otherProfile = replyRouteFromServer('/opt/Antigravity/resources/bin/language_server',
    ['--app_data_dir=/home/user/another-profile', '--persistent_mode=true']);
  assert(validReplyRoute(desktop) && validReplyRoute(first));
  assert.equal(first, restarted);
  assert.notEqual(desktop, first);
  assert.notEqual(otherProfile, first);
  assert.equal(validReplyRoute('../private.sock'), false);
});
