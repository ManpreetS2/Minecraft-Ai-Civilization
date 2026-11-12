/* eslint-disable */
// Preload for the CLI subprocesses: records and blocks ANY network or DNS attempt. Log file: $NET_GUARD_LOG.
const fs = require("node:fs");
const log = (what) => { try { fs.appendFileSync(process.env.NET_GUARD_LOG, `${what}\n`); } catch {} };
const net = require("node:net");
const origConnect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
  const o = Array.isArray(args[0]) ? args[0][0] : args[0];
  const ipc = o && typeof o === "object" && typeof o.path === "string" && o.port === undefined; // tsx talks to itself over a unix pipe: not network
  if (ipc) return origConnect.apply(this, args);
  log(`net.connect ${JSON.stringify(args[0])}`);
  throw new Error("NET_GUARD: blocked connect");
};
const dns = require("node:dns");
for (const fn of ["lookup", "resolve", "resolve4", "resolve6"]) { const o = dns[fn]; dns[fn] = function (...a) { log(`dns.${fn} ${a[0]}`); throw new Error("NET_GUARD: blocked dns"); }; void o; }
for (const mod of ["node:http", "node:https"]) { const m = require(mod); for (const fn of ["request", "get"]) { m[fn] = function (...a) { log(`${mod}.${fn} ${String(a[0])}`); throw new Error("NET_GUARD: blocked http"); }; } }
globalThis.fetch = function (...a) { log(`fetch ${String(a[0])}`); throw new Error("NET_GUARD: blocked fetch"); };
