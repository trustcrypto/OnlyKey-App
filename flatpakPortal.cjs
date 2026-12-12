/**
 * Asks the XDG Background portal to turn login autostart on or off, and waits
 * for the portal's answer.
 *
 * The portal answers in two steps. The method call returns a request handle
 * straight away; the result arrives later as a Response signal addressed to
 * the connection that made the call. A one-shot tool such as `gdbus call` has
 * disconnected by then and never sees it, so the call and the wait share one
 * D-Bus connection here. Only the part of the D-Bus wire format this exchange
 * needs is implemented.
 */
'use strict';

const crypto = require('crypto');
const net = require('net');

const PORTAL_NAME = 'org.freedesktop.portal.Desktop';
const PORTAL_PATH = '/org/freedesktop/portal/desktop';
const BACKGROUND_INTERFACE = 'org.freedesktop.portal.Background';
const REQUEST_INTERFACE = 'org.freedesktop.portal.Request';
const BUS_NAME = 'org.freedesktop.DBus';
const BUS_PATH = '/org/freedesktop/DBus';

const TYPE = { CALL: 1, RETURN: 2, ERROR: 3, SIGNAL: 4 };
const FIELD = {
  PATH: 1,
  INTERFACE: 2,
  MEMBER: 3,
  ERROR_NAME: 4,
  REPLY_SERIAL: 5,
  DESTINATION: 6,
  SENDER: 7,
  SIGNATURE: 8,
};
const ALIGNMENT = {
  y: 1,
  b: 4,
  n: 2,
  q: 2,
  i: 4,
  u: 4,
  h: 4,
  x: 8,
  t: 8,
  d: 8,
  s: 4,
  o: 4,
  g: 1,
  v: 1,
  a: 4,
  '(': 8,
  '{': 8,
};
const MAX_MESSAGE_BYTES = 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 60000;

/** Index just past the complete type that starts at `index`. */
function typeEnd(signature, index) {
  const code = signature[index];
  if (code === 'a') return typeEnd(signature, index + 1);
  if (code === '(' || code === '{') {
    const close = code === '(' ? ')' : '}';
    let next = index + 1;
    while (signature[next] !== close) {
      if (next >= signature.length) throw new Error(`Bad D-Bus signature: ${signature}`);
      next = typeEnd(signature, next);
    }
    return next + 1;
  }
  if (!ALIGNMENT[code]) throw new Error(`Unsupported D-Bus type in signature: ${signature}`);
  return index + 1;
}

function splitTypes(signature) {
  const types = [];
  let index = 0;
  while (index < signature.length) {
    const end = typeEnd(signature, index);
    types.push(signature.slice(index, end));
    index = end;
  }
  return types;
}

class Writer {
  constructor() {
    this.parts = [];
    this.length = 0;
  }

  raw(buffer) {
    this.parts.push(buffer);
    this.length += buffer.length;
  }

  align(size) {
    const over = this.length % size;
    if (over) this.raw(Buffer.alloc(size - over));
  }

  byte(value) {
    this.raw(Buffer.from([value & 0xff]));
  }

  uint32(value) {
    this.align(4);
    const buffer = Buffer.alloc(4);
    buffer.writeUInt32LE(value >>> 0, 0);
    this.raw(buffer);
    return buffer;
  }

  string(value) {
    const text = Buffer.from(String(value), 'utf8');
    this.uint32(text.length);
    this.raw(text);
    this.byte(0);
  }

  signature(value) {
    const text = Buffer.from(String(value), 'ascii');
    this.byte(text.length);
    this.raw(text);
    this.byte(0);
  }

  /** Length prefix, padding to the element alignment, then the items. */
  array(alignment, writeItems) {
    const length = this.uint32(0);
    this.align(alignment);
    const start = this.length;
    writeItems();
    length.writeUInt32LE(this.length - start, 0);
  }

  toBuffer() {
    return Buffer.concat(this.parts, this.length);
  }
}

/** A variant is written from `{ signature, value }`; a dictionary from a plain object. */
function writeValue(writer, type, value) {
  const code = type[0];
  switch (code) {
    case 'y':
      writer.byte(value);
      return;
    case 'b':
      writer.uint32(value ? 1 : 0);
      return;
    case 'u':
      writer.uint32(value);
      return;
    case 's':
    case 'o':
      writer.string(value);
      return;
    case 'g':
      writer.signature(value);
      return;
    case 'v':
      writer.signature(value.signature);
      writeValue(writer, value.signature, value.value);
      return;
    case 'a': {
      const element = type.slice(1);
      const items = element[0] === '{' ? Object.entries(value) : value;
      writer.array(ALIGNMENT[element[0]], () => {
        for (const item of items) writeValue(writer, element, item);
      });
      return;
    }
    case '(':
    case '{': {
      writer.align(8);
      splitTypes(type.slice(1, -1)).forEach((member, index) => writeValue(writer, member, value[index]));
      return;
    }
    default:
      throw new Error(`Unsupported D-Bus type: ${code}`);
  }
}

function encodeBody(signature, values) {
  const writer = new Writer();
  splitTypes(signature).forEach((type, index) => writeValue(writer, type, values[index]));
  return writer.toBuffer();
}

function encodeMessage(message) {
  const body = message.signature ? encodeBody(message.signature, message.body || []) : Buffer.alloc(0);
  const writer = new Writer();
  writer.byte(0x6c); // little endian
  writer.byte(message.type);
  writer.byte(message.flags || 0);
  writer.byte(1); // protocol version
  writer.uint32(body.length);
  writer.uint32(message.serial);
  writer.array(8, () => {
    const field = (code, type, value) => {
      if (value === undefined || value === null || value === '') return;
      writer.align(8);
      writer.byte(code);
      writeValue(writer, 'v', { signature: type, value });
    };
    field(FIELD.PATH, 'o', message.path);
    field(FIELD.INTERFACE, 's', message.interface);
    field(FIELD.MEMBER, 's', message.member);
    field(FIELD.ERROR_NAME, 's', message.errorName);
    field(FIELD.REPLY_SERIAL, 'u', message.replySerial);
    field(FIELD.DESTINATION, 's', message.destination);
    field(FIELD.SENDER, 's', message.sender);
    field(FIELD.SIGNATURE, 'g', message.signature);
  });
  writer.align(8);
  writer.raw(body);
  return writer.toBuffer();
}

class Reader {
  constructor(buffer, littleEndian) {
    this.buffer = buffer;
    this.offset = 0;
    this.littleEndian = littleEndian !== false;
  }

  align(size) {
    const over = this.offset % size;
    if (over) this.offset += size - over;
  }

  take(count) {
    if (this.offset + count > this.buffer.length) throw new Error('Truncated D-Bus message');
    const start = this.offset;
    this.offset += count;
    return start;
  }

  byte() {
    return this.buffer[this.take(1)];
  }

  uint16() {
    this.align(2);
    const at = this.take(2);
    return this.littleEndian ? this.buffer.readUInt16LE(at) : this.buffer.readUInt16BE(at);
  }

  uint32() {
    this.align(4);
    const at = this.take(4);
    return this.littleEndian ? this.buffer.readUInt32LE(at) : this.buffer.readUInt32BE(at);
  }

  uint64() {
    this.align(8);
    const at = this.take(8);
    return this.littleEndian ? this.buffer.readBigUInt64LE(at) : this.buffer.readBigUInt64BE(at);
  }

  double() {
    this.align(8);
    const at = this.take(8);
    return this.littleEndian ? this.buffer.readDoubleLE(at) : this.buffer.readDoubleBE(at);
  }

  string() {
    const length = this.uint32();
    const at = this.take(length + 1);
    return this.buffer.toString('utf8', at, at + length);
  }

  signature() {
    const length = this.byte();
    const at = this.take(length + 1);
    return this.buffer.toString('ascii', at, at + length);
  }
}

function readValue(reader, type) {
  const code = type[0];
  switch (code) {
    case 'y':
      return reader.byte();
    case 'b':
      return reader.uint32() !== 0;
    case 'n':
      return (reader.uint16() << 16) >> 16;
    case 'q':
      return reader.uint16();
    case 'i':
      return reader.uint32() | 0;
    case 'u':
    case 'h':
      return reader.uint32();
    case 'x':
      return Number(BigInt.asIntN(64, reader.uint64()));
    case 't':
      return Number(reader.uint64());
    case 'd':
      return reader.double();
    case 's':
    case 'o':
      return reader.string();
    case 'g':
      return reader.signature();
    case 'v':
      return readValue(reader, reader.signature());
    case 'a': {
      const element = type.slice(1);
      const length = reader.uint32();
      reader.align(ALIGNMENT[element[0]]);
      const end = reader.offset + length;
      if (end > reader.buffer.length) throw new Error('Truncated D-Bus message');
      const items = [];
      while (reader.offset < end) items.push(readValue(reader, element));
      return element[0] === '{' ? Object.fromEntries(items) : items;
    }
    case '(':
    case '{':
      reader.align(8);
      return splitTypes(type.slice(1, -1)).map((member) => readValue(reader, member));
    default:
      throw new Error(`Unsupported D-Bus type: ${code}`);
  }
}

/**
 * Decodes the first message in `buffer`. Returns null while the message is
 * still incomplete, otherwise `{ size, message }`. `message.body` is null when
 * the body uses a type this file does not read.
 */
function decodeMessage(buffer) {
  if (buffer.length < 16) return null;
  const littleEndian = buffer[0] === 0x6c;
  if (!littleEndian && buffer[0] !== 0x42) throw new Error('Not a D-Bus message');
  const read32 = (at) => (littleEndian ? buffer.readUInt32LE(at) : buffer.readUInt32BE(at));
  const bodyLength = read32(4);
  const headerEnd = 16 + read32(12);
  const bodyStart = headerEnd + ((8 - (headerEnd % 8)) % 8);
  const size = bodyStart + bodyLength;
  if (size > MAX_MESSAGE_BYTES) throw new Error('D-Bus message too large');
  if (buffer.length < size) return null;

  const fields = {};
  const header = new Reader(buffer.subarray(0, headerEnd), littleEndian);
  header.offset = 16;
  while (header.offset < headerEnd) {
    header.align(8);
    if (header.offset >= headerEnd) break;
    const code = header.byte();
    fields[code] = readValue(header, 'v');
  }

  const signature = fields[FIELD.SIGNATURE] || '';
  let body = null;
  try {
    const reader = new Reader(buffer.subarray(bodyStart, size), littleEndian);
    body = splitTypes(signature).map((type) => readValue(reader, type));
  } catch {
    body = null;
  }
  return {
    size,
    message: {
      type: buffer[1],
      serial: read32(8),
      path: fields[FIELD.PATH],
      interface: fields[FIELD.INTERFACE],
      member: fields[FIELD.MEMBER],
      errorName: fields[FIELD.ERROR_NAME],
      replySerial: fields[FIELD.REPLY_SERIAL],
      destination: fields[FIELD.DESTINATION],
      sender: fields[FIELD.SENDER],
      signature,
      body,
    },
  };
}

/** Socket path of the session bus. Abstract sockets start with a NUL byte. */
function sessionBusPath(env) {
  const address = String((env && env.DBUS_SESSION_BUS_ADDRESS) || '');
  for (const entry of address.split(';')) {
    if (!entry.startsWith('unix:')) continue;
    const options = {};
    for (const pair of entry.slice(5).split(',')) {
      const at = pair.indexOf('=');
      if (at < 0) continue;
      try {
        options[pair.slice(0, at)] = decodeURIComponent(pair.slice(at + 1));
      } catch {
        // skip a value that is not valid percent-encoding
      }
    }
    if (options.path) return options.path;
    if (options.abstract) return `\0${options.abstract}`;
  }
  if (env && env.XDG_RUNTIME_DIR) return `${env.XDG_RUNTIME_DIR}/bus`;
  return '';
}

/**
 * Calls org.freedesktop.portal.Background.RequestBackground and resolves with
 * the portal's answer: `{ response, results }`. `response` is 0 when the
 * request was granted; `results.autostart` says whether the app now starts at
 * login. Rejects when there is no session bus, no Background portal, or no
 * answer within the timeout.
 *
 * request: { autostart: boolean, commandline?: string[], reason?: string }
 */
function requestBackground(request, options) {
  const wanted = request || {};
  const settings = options || {};
  const env = settings.env || process.env;
  const timeoutMs = settings.timeoutMs || DEFAULT_TIMEOUT_MS;
  const connect = settings.connect || ((socketPath) => net.createConnection(socketPath));
  const uid = settings.uid !== undefined ? settings.uid : process.getuid();
  const token = settings.token || `onlykey_${crypto.randomBytes(8).toString('hex')}`;

  const portalOptions = {
    handle_token: { signature: 's', value: token },
    autostart: { signature: 'b', value: wanted.autostart === true },
  };
  if (wanted.reason) portalOptions.reason = { signature: 's', value: String(wanted.reason) };
  if (Array.isArray(wanted.commandline) && wanted.commandline.length) {
    portalOptions.commandline = { signature: 'as', value: wanted.commandline.map(String) };
  }

  return new Promise((resolve, reject) => {
    const socketPath = sessionBusPath(env);
    if (!socketPath) {
      reject(new Error('No D-Bus session bus to reach the desktop portal'));
      return;
    }

    let socket;
    let timer = null;
    let done = false;
    let authenticated = false;
    let handle = null;
    let pending = Buffer.alloc(0);
    const early = []; // Response signals seen before the handle is known

    const finish = (error, value) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try {
        socket.destroy();
      } catch {
        // already closed
      }
      if (error) reject(error);
      else resolve(value);
    };
    const send = (message) => socket.write(encodeMessage(message));
    const answer = (message) => {
      const body = message.body || [];
      finish(null, { response: body[0], results: body[1] || {} });
    };

    const onMessage = (message) => {
      const hello = message.replySerial === 1;
      const call = message.replySerial === 2;
      if (message.type === TYPE.ERROR && (hello || call)) {
        const detail = message.body && typeof message.body[0] === 'string' ? `: ${message.body[0]}` : '';
        finish(new Error(`${message.errorName || 'D-Bus error'}${detail}`));
      } else if (message.type === TYPE.RETURN && hello) {
        send({
          type: TYPE.CALL,
          serial: 2,
          path: PORTAL_PATH,
          interface: BACKGROUND_INTERFACE,
          member: 'RequestBackground',
          destination: PORTAL_NAME,
          signature: 'sa{sv}',
          body: ['', portalOptions],
        });
      } else if (message.type === TYPE.RETURN && call) {
        handle = message.body ? message.body[0] : '';
        const waiting = early.find((signal) => signal.path === handle);
        if (waiting) answer(waiting);
      } else if (
        message.type === TYPE.SIGNAL &&
        message.interface === REQUEST_INTERFACE &&
        message.member === 'Response'
      ) {
        if (handle === null) early.push(message);
        else if (message.path === handle) answer(message);
      }
    };

    try {
      socket = connect(socketPath);
    } catch (error) {
      reject(error);
      return;
    }
    timer = setTimeout(() => finish(new Error('The desktop portal did not answer in time')), timeoutMs);

    socket.on('connect', () => {
      socket.write(`\0AUTH EXTERNAL ${Buffer.from(String(uid), 'ascii').toString('hex')}\r\n`);
    });
    socket.on('data', (chunk) => {
      pending = Buffer.concat([pending, chunk]);
      try {
        if (!authenticated) {
          const end = pending.indexOf('\r\n');
          if (end < 0) return;
          const line = pending.toString('ascii', 0, end);
          pending = pending.subarray(end + 2);
          if (!line.startsWith('OK')) throw new Error(`D-Bus sign-in was refused: ${line}`);
          authenticated = true;
          socket.write('BEGIN\r\n');
          send({
            type: TYPE.CALL,
            serial: 1,
            path: BUS_PATH,
            interface: BUS_NAME,
            member: 'Hello',
            destination: BUS_NAME,
          });
        }
        while (!done) {
          const decoded = decodeMessage(pending);
          if (!decoded) break;
          pending = pending.subarray(decoded.size);
          onMessage(decoded.message);
        }
      } catch (error) {
        finish(error);
      }
    });
    socket.on('error', (error) => finish(error));
    socket.on('close', () => finish(new Error('The D-Bus connection closed before the desktop portal answered')));
  });
}

module.exports = {
  requestBackground,
  sessionBusPath,
  encodeMessage,
  encodeBody,
  decodeMessage,
  TYPE,
};
