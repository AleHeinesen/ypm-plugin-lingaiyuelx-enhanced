import assert from 'node:assert/strict';
import test from 'node:test';

import * as accounts from '../shared/accounts.js';
import { credSet } from '../shared/credential-store.js';
import { playlist as qqPlaylistModel } from '../providers/qq/models.js';
import { playlists as qqPlaylists, reorderPlaylists as qqReorderPlaylists } from '../providers/qq/api.js';

const storage = new Map();
const files = new Map();
const invalidated = [];
const calls = [];
let handler = async () => ({ code: 0, req_0: { code: 0, data: {} } });

globalThis.host = {
  __console: true,
  dir: '/tmp/fake-plugin',
  platform: process.platform,
  t: (message) => String(message),
  setting: () => '',
  storage: {
    get: (key) => storage.get(key),
    set: (key, value) => storage.set(key, value),
    remove: (key) => storage.delete(key),
  },
  files: {
    readText: (name) => files.get(name) ?? '',
    write: (name, text) => files.set(name, text),
  },
  cache: { invalidate: (...args) => invalidated.push(args.flat()) },
  crypto: { md5: (text) => 'md5:' + String(text).length },
  ui: { toast: () => {} },
  openURL: () => {},
  spawn: () => ({ pid: 1, kill() {} }),
};

globalThis.fetch = async (url, options = {}) => {
  const u = String(url);
  const body = JSON.parse(options.body || '{}');
  const channel = u.includes('/cgi-bin/musicu.fcg') ? 'write' : 'cgi';
  const call = { channel, url: u, module: body.req_0?.module, method: body.req_0?.method, param: body.req_0?.param };
  calls.push(call);
  const res = await handler(call);
  return { ok: true, status: 200, json: async () => res };
};

let epochSeq = 8000;
function reset() {
  storage.clear();
  files.clear();
  invalidated.length = 0;
  calls.length = 0;
  accounts.clear('qq');
  credSet('p:qq:sessionEpoch', ++epochSeq);
  accounts.upsert('qq', {
    id: '100',
    name: 'u100',
    imageUrl: '',
    credential: { uin: '100', musickey: 'key-100', loginType: 6 },
  });
}

test('QQ playlists enable cloud reorder for created playlists and disable it for collected playlists', () => {
  const created = qqPlaylistModel({ tid: 1001, dirid: 3, dirName: 'My QQ List', song_cnt: 12 }, { mine: true });
  const liked = qqPlaylistModel({ tid: 1000, dirid: 201, dirName: '我喜欢', song_cnt: 50 }, { mine: true });
  const collected = qqPlaylistModel({ dissid: 2002, dissname: 'Saved QQ List', song_cnt: 20 }, { mine: false, saved: true });
  assert.notEqual(created.canReorder, false);
  assert.equal(liked.fixed, true);
  assert.equal(collected.canReorder, false);
});

test('QQ reorderPlaylists sends PlaylistSeqCtrl.SeqPlaylist with v_strTid and appends unlisted created playlists', async () => {
  reset();
  handler = async (call) => {
    if (call.module === 'music.musicasset.PlaylistBaseRead' && call.method === 'GetPlaylistByUin') {
      return {
        code: 0,
        req_0: {
          code: 0,
          data: {
            v_playlist: [
              { dirid: 201, tid: 999, dirName: '我喜欢' },
              { dirid: 1, tid: 1001, dirName: 'A' },
              { dirid: 2, tid: 1002, dirName: 'B' },
              { dirid: 3, tid: 1003, dirName: 'C' },
            ],
          },
        },
      };
    }
    if (call.module === 'music.musicasset.PlaylistSeqCtrl' && call.method === 'SeqPlaylist') {
      return { code: 0, req_0: { code: 0, data: { retCode: 0 } } };
    }
    throw new Error(`Unexpected call: ${call.module}.${call.method}`);
  };

  await qqReorderPlaylists({ ids: ['1002', '1001'], mine: true });

  const writeCall = calls.find((c) => c.channel === 'write');
  assert.ok(writeCall, 'expected SeqPlaylist write call');
  assert.equal(writeCall.module, 'music.musicasset.PlaylistSeqCtrl');
  assert.equal(writeCall.method, 'SeqPlaylist');
  assert.deepEqual(writeCall.param.v_strTid, ['1002', '1001', '1003']);
  assert.equal(writeCall.param.comm?.phonetype, 'MAC');
  assert.equal(writeCall.param.comm?.wid, 0);
  assert.ok(writeCall.param.comm?.guid);
  assert.ok(invalidated.some((paths) => paths.includes('library/playlists')));
});

test('QQ reorderPlaylists rejects collected playlists without sending write RPC', async () => {
  reset();
  await assert.rejects(
    () => qqReorderPlaylists({ ids: ['2002', '2001'], mine: false }),
    (err) => err?.code === 'unsupported',
  );
  assert.equal(calls.length, 0);
});

test('QQ playlists() sorts created playlists by sortWeight ascending with liked list first', async () => {
  reset();
  handler = async (call) => {
    if (call.module === 'music.musicasset.PlaylistBaseRead' && call.method === 'GetPlaylistByUin') {
      return {
        code: 0,
        req_0: {
          code: 0,
          data: {
            v_playlist: [
              { dirid: 1, tid: 1001, dirName: 'Second', sortWeight: 20002 },
              { dirid: 2, tid: 1002, dirName: 'First', sortWeight: 20001 },
              { dirid: 201, tid: 999, dirName: '我喜欢', sortWeight: 0 },
            ],
          },
        },
      };
    }
    return { code: 0, req_0: { code: 0, data: {} } };
  };
  const list = await qqPlaylists();
  assert.deepEqual(list.map((p) => p.name), ['First', 'Second']);
});
