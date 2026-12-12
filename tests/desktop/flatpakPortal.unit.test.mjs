import { describe, it, expect, afterEach } from 'vitest';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const portal = require(path.join(rootDir, 'flatpakPortal.cjs'));
const { TYPE } = portal;

const HANDLE = '/org/freedesktop/portal/desktop/request/1_42/onlykey_test';
const unixSockets = process.platform === 'win32' ? describe.skip : describe;

/**
 * A stand-in session bus on a Unix socket. It signs the client in, answers
 * Hello, and hands the RequestBackground call to `onRequest`, which decides
 * what the "portal" sends back.
 */
function fakeBus(onRequest, { auth = 'OK 0123456789abcdef' } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ok-bus-'));
  const socketPath = path.join(dir, 'bus');
  const seen = { authLine: '', calls: [] };
  const server = net.createServer((socket) => {
    let pending = Buffer.alloc(0);
    let phase = 'auth';
    const send = (message) => socket.write(portal.encodeMessage(message));
    socket.on('error', () => {});
    socket.on('data', (chunk) => {
      pending = Buffer.concat([pending, chunk]);
      if (phase === 'auth') {
        const end = pending.indexOf('\r\n');
        if (end < 0) return;
        seen.authLine = pending.toString('latin1', 0, end);
        pending = pending.subarray(end + 2);
        socket.write(`${auth}\r\n`);
        phase = 'begin';
      }
      if (phase === 'begin') {
        const end = pending.indexOf('\r\n');
        if (end < 0) return;
        pending = pending.subarray(end + 2);
        phase = 'messages';
      }
      for (;;) {
        const decoded = portal.decodeMessage(pending);
        if (!decoded) break;
        pending = pending.subarray(decoded.size);
        const call = decoded.message;
        seen.calls.push(call);
        if (call.member === 'Hello') {
          send({ type: TYPE.RETURN, serial: 1, replySerial: call.serial, signature: 's', body: [':1.42'] });
        } else {
          onRequest({ call, send, socket });
        }
      }
    });
  });
  return new Promise((resolve) => {
    server.listen(socketPath, () => {
      resolve({
        seen,
        env: { DBUS_SESSION_BUS_ADDRESS: `unix:path=${socketPath}` },
        close: () => {
          server.close();
          fs.rmSync(dir, { recursive: true, force: true });
        },
      });
    });
  });
}

function response(code, results) {
  const wrapped = Object.fromEntries(Object.entries(results).map(([key, value]) => [key, { signature: 'b', value }]));
  return {
    type: TYPE.SIGNAL,
    serial: 7,
    path: HANDLE,
    interface: 'org.freedesktop.portal.Request',
    member: 'Response',
    signature: 'ua{sv}',
    body: [code, wrapped],
  };
}

function handleReturn(call) {
  return { type: TYPE.RETURN, serial: 5, replySerial: call.serial, signature: 'o', body: [HANDLE] };
}

describe('D-Bus messages', () => {
  it('writes the Hello call byte for byte', () => {
    const hello = portal.encodeMessage({
      type: TYPE.CALL,
      serial: 1,
      path: '/org/freedesktop/DBus',
      interface: 'org.freedesktop.DBus',
      member: 'Hello',
      destination: 'org.freedesktop.DBus',
    });
    expect(hello.toString('hex')).toBe(
      '6c01000100000000010000006d00000001016f00150000002f6f72672f667265656465736b746f702f4442757300000002017300140000006f72672e667265656465736b746f702e4442757300000000030173000500000048656c6c6f00000006017300140000006f72672e667265656465736b746f702e4442757300000000'
    );
  });

  it('reads back what it writes, and waits for a complete message', () => {
    const bytes = portal.encodeMessage({
      type: TYPE.CALL,
      serial: 2,
      path: '/org/freedesktop/portal/desktop',
      interface: 'org.freedesktop.portal.Background',
      member: 'RequestBackground',
      destination: 'org.freedesktop.portal.Desktop',
      signature: 'sa{sv}',
      body: [
        '',
        {
          autostart: { signature: 'b', value: true },
          commandline: { signature: 'as', value: ['start-onlykey-app', '--hidden'] },
        },
      ],
    });
    expect(portal.decodeMessage(bytes.subarray(0, 12))).toBeNull();
    expect(portal.decodeMessage(bytes.subarray(0, bytes.length - 1))).toBeNull();
    const { size, message } = portal.decodeMessage(Buffer.concat([bytes, Buffer.from('next')]));
    expect(size).toBe(bytes.length);
    expect(message.member).toBe('RequestBackground');
    expect(message.body).toEqual(['', { autostart: true, commandline: ['start-onlykey-app', '--hidden'] }]);
  });

  it('finds the session bus socket', () => {
    expect(portal.sessionBusPath({ DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/flatpak/bus' })).toBe('/run/flatpak/bus');
    expect(portal.sessionBusPath({ DBUS_SESSION_BUS_ADDRESS: 'unix:abstract=/tmp/dbus-a%20b,guid=1' })).toBe(
      '\0/tmp/dbus-a b'
    );
    expect(portal.sessionBusPath({ XDG_RUNTIME_DIR: '/run/user/1000' })).toBe('/run/user/1000/bus');
    expect(portal.sessionBusPath({})).toBe('');
  });
});

unixSockets('requestBackground', () => {
  const buses = [];
  afterEach(() => {
    for (const bus of buses.splice(0)) bus.close();
  });

  async function bus(onRequest, options) {
    const created = await fakeBus(onRequest, options);
    buses.push(created);
    return created;
  }

  it('makes the call and resolves with the portal answer', async () => {
    const { seen, env } = await bus(({ call, send }) => {
      send(handleReturn(call));
      send(response(0, { background: true, autostart: true }));
    });
    const answer = await portal.requestBackground(
      { autostart: true, commandline: ['start-onlykey-app', '--hidden', '--onlykey-autostart'], reason: 'Why' },
      { env, uid: 1000, token: 'onlykey_test' }
    );
    expect(answer).toEqual({ response: 0, results: { background: true, autostart: true } });

    expect(seen.authLine).toBe('\0AUTH EXTERNAL 31303030');
    const call = seen.calls.find((message) => message.member === 'RequestBackground');
    expect(call.path).toBe('/org/freedesktop/portal/desktop');
    expect(call.interface).toBe('org.freedesktop.portal.Background');
    expect(call.destination).toBe('org.freedesktop.portal.Desktop');
    expect(call.signature).toBe('sa{sv}');
    expect(call.body).toEqual([
      '',
      {
        handle_token: 'onlykey_test',
        autostart: true,
        reason: 'Why',
        commandline: ['start-onlykey-app', '--hidden', '--onlykey-autostart'],
      },
    ]);
  });

  it('passes a refusal through', async () => {
    const { seen, env } = await bus(({ call, send }) => {
      send(handleReturn(call));
      send(response(1, { background: false, autostart: false }));
    });
    const answer = await portal.requestBackground({ autostart: false }, { env, uid: 1000 });
    expect(answer).toEqual({ response: 1, results: { background: false, autostart: false } });
    const call = seen.calls.find((message) => message.member === 'RequestBackground');
    expect(call.body[1].autostart).toBe(false);
    expect(call.body[1]).not.toHaveProperty('commandline');
    expect(call.body[1].handle_token).toMatch(/^onlykey_[0-9a-f]{16}$/);
  });

  it('accepts an answer that arrives before the request handle', async () => {
    const { env } = await bus(({ call, send }) => {
      send(response(0, { background: true, autostart: true }));
      send(handleReturn(call));
    });
    const answer = await portal.requestBackground({ autostart: true }, { env, uid: 1000 });
    expect(answer.results.autostart).toBe(true);
  });

  it('ignores answers meant for another request', async () => {
    const { env } = await bus(({ call, send }) => {
      send(handleReturn(call));
      send({ ...response(0, { background: true, autostart: true }), path: `${HANDLE}_other` });
      send(response(1, { background: false, autostart: false }));
    });
    const answer = await portal.requestBackground({ autostart: true }, { env, uid: 1000 });
    expect(answer.response).toBe(1);
  });

  it('rejects when the desktop has no Background portal', async () => {
    const { env } = await bus(({ call, send }) => {
      send({
        type: TYPE.ERROR,
        serial: 5,
        replySerial: call.serial,
        errorName: 'org.freedesktop.DBus.Error.UnknownMethod',
        signature: 's',
        body: ['No such interface “org.freedesktop.portal.Background”'],
      });
    });
    await expect(portal.requestBackground({ autostart: true }, { env, uid: 1000 })).rejects.toThrow(
      /UnknownMethod: No such interface/
    );
  });

  it('rejects when the bus refuses the sign-in', async () => {
    const { env } = await bus(() => {}, { auth: 'REJECTED EXTERNAL' });
    await expect(portal.requestBackground({ autostart: true }, { env, uid: 1000 })).rejects.toThrow(/refused/);
  });

  it('rejects when the portal never answers', async () => {
    const { env } = await bus(({ call, send }) => send(handleReturn(call)));
    await expect(portal.requestBackground({ autostart: true }, { env, uid: 1000, timeoutMs: 150 })).rejects.toThrow(
      /did not answer/
    );
  });

  it('rejects when the bus hangs up', async () => {
    const { env } = await bus(({ socket }) => socket.destroy());
    await expect(portal.requestBackground({ autostart: true }, { env, uid: 1000 })).rejects.toThrow();
  });

  it('rejects when there is no session bus', async () => {
    await expect(portal.requestBackground({ autostart: true }, { env: {}, uid: 1000 })).rejects.toThrow(
      /No D-Bus session bus/
    );
    const gone = path.join(os.tmpdir(), 'ok-bus-missing', 'bus');
    await expect(
      portal.requestBackground({ autostart: true }, { env: { DBUS_SESSION_BUS_ADDRESS: `unix:path=${gone}` }, uid: 1000 })
    ).rejects.toThrow();
  });
});
