/**
 * Loaded with `node -r` into the extra API process of a journey spec (second-api.ts). Never part of the product.
 * - Its queues get their own Redis prefix, so the suite's main API never takes its jobs, and it never takes the main one's.
 * - With E2E_PAID_MODEL_ORIGIN set, requests for the cloud provider's address go to that loopback server instead:
 *   nothing leaves the machine.
 */
"use strict";
const Module = require("node:module");

const load = Module._load;
const prefix = process.env.E2E_QUEUE_PREFIX;
const paid = process.env.E2E_PAID_MODEL_ORIGIN;
let queues;
let guard;

Module._load = function (request, parent, isMain) {
  const exported = load.call(this, request, parent, isMain);
  if (request === "bullmq" && prefix) {
    if (!queues) {
      queues = { ...exported };
      queues.Queue = class extends exported.Queue {
        constructor(name, opts, ...rest) { super(name, { ...opts, prefix }, ...rest); }
      };
      queues.Worker = class extends exported.Worker {
        constructor(name, processor, opts, ...rest) { super(name, processor, { ...opts, prefix }, ...rest); }
      };
    }
    return queues;
  }
  if (paid && /(^|\/)ssrf$/.test(request) && typeof exported.safeExternalFetch === "function") {
    if (!guard) {
      guard = { ...exported };
      guard.safeExternalFetch = (url, ...rest) => {
        const target = new URL(String(url));
        if (target.hostname !== "api.openai.com") return exported.safeExternalFetch(url, ...rest);
        const init = rest[0] ?? {};
        return fetch(`${paid}${target.pathname}`, { method: init.method, headers: init.headers, body: init.body });
      };
    }
    return guard;
  }
  return exported;
};
