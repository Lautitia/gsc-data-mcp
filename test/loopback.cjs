// Preload in test subprocesses: a missing proxy must fail, not contact Google.
const { appendFileSync } = require('node:fs');
const { Socket } = require('node:net');
const { dirname, join } = require('node:path');

const proxy = new URL(process.env.HTTPS_PROXY);
const connect = Socket.prototype.connect;
Socket.prototype.connect = function (...args) {
  const [options, host] = Array.isArray(args[0]) ? args[0] : args;
  const target = typeof options === 'object' ? options : { port: options, host };
  if (target.host !== '127.0.0.1' || Number(target.port) !== Number(proxy.port)) {
    appendFileSync(join(dirname(process.env.NODE_EXTRA_CA_CERTS), 'blocked'), '1');
    throw new Error('Offline tests allow only the local CONNECT proxy');
  }
  return connect.apply(this, args);
};
