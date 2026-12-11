import assert from "node:assert/strict";
import test from "node:test";
import { bindMobileRealtime, isWeChatCaptureNetworkError, recoverWeChatCaptureResult } from "../public/mobile-realtime.js";

function createHarness() {
  let time = 0;
  let nextTimer = 0;
  const timers = new Map();
  const created = [];
  const states = [];
  const notices = [];
  const syncs = [];
  const window = new EventTarget();
  const document = Object.assign(new EventTarget(), { visibilityState: "visible" });
  const flush = () => new Promise((resolve) => setImmediate(resolve));
  let health = null;
  let probes = 0;

  bindMobileRealtime({
    document,
    window,
    now: () => time,
    setTimer: (fn, delay) => {
      const id = ++nextTimer;
      timers.set(id, { fn, at: time + delay });
      return id;
    },
    clearTimer: (id) => timers.delete(id),
    connect: () => {
      const source = Object.assign(new EventTarget(), {
        closed: false,
        close() { this.closed = true; },
        emit(name, body) {
          this.dispatchEvent(new MessageEvent(name, { data: JSON.stringify(body) }));
        },
      });
      created.push(source);
      return source;
    },
    probe: async () => {
      probes++;
      return health;
    },
    bindEvents: (listen) => {
      listen("ready");
      listen("provider_event");
    },
    onState: (state) => states.push(state),
    onOffline: () => notices.push(time),
    onSync: () => syncs.push(time),
  });

  return {
    created, states, notices, syncs, document, window, flush,
    setHealth: (result) => { health = result; },
    get probes() { return probes; },
    async advance(ms) {
      const end = time + ms;
      for (;;) {
        const next = [...timers].filter(([, timer]) => timer.at <= end)
          .sort(([, a], [, b]) => a.at - b.at)[0];
        if (!next) break;
        const [id, timer] = next;
        time = timer.at;
        timers.delete(id);
        timer.fn();
        await flush();
      }
      time = end;
    },
  };
}

test("SSE activity extends the 35 s watchdog and a stale stream is replaced", async () => {
  const t = createHarness();
  const first = t.created[0];
  first.emit("ready", { bootId: "A" });
  await t.advance(15_000);
  first.emit("ping", { bootId: "A" });
  await t.advance(30_000);
  first.emit("provider_event", {});
  await t.advance(34_999);
  assert.equal(first.closed, false);
  await t.advance(1);
  assert.equal(first.closed, true);
  assert.equal(t.states.at(-1), "reconnecting");
  await t.advance(1_000);
  assert.equal(t.created.length, 2);
  first.emit("ready", { bootId: "old" });
  assert.equal(t.states.at(-1), "reconnecting");
  t.created[1].emit("ready", { bootId: "B" });
  assert.equal(t.states.at(-1), "online");
  assert.equal(t.syncs.length, 1);
});

test("SSE retries at 1, 2, 4, 8 and no more than 15 seconds", async () => {
  const t = createHarness();
  for (const delay of [1_000, 2_000, 4_000, 8_000, 15_000, 15_000]) {
    const count = t.created.length;
    t.created.at(-1).emit("error");
    await t.advance(delay - 1);
    assert.equal(t.created.length, count);
    await t.advance(1);
    assert.equal(t.created.length, count + 1);
  }
  assert.equal(t.notices.length, 1);
  assert.equal(t.notices[0], 12_000);
});

test("visibilitychange, online and pageshow probe health with foreground boot changes", async () => {
  const t = createHarness();
  t.created[0].emit("ready", { bootId: "A" });
  t.document.visibilityState = "hidden";
  t.document.dispatchEvent(new Event("visibilitychange"));
  await t.flush();
  assert.equal(t.probes, 0);
  t.document.visibilityState = "visible";
  t.setHealth({ bootId: "B" });
  t.document.dispatchEvent(new Event("visibilitychange"));
  t.window.dispatchEvent(new Event("pageshow"));
  await t.flush();
  assert.equal(t.probes, 1);
  assert.equal(t.created[0].closed, true);
  t.created[1].emit("ready", { bootId: "B" });
  t.window.dispatchEvent(new Event("online"));
  await t.flush();
  assert.equal(t.probes, 2);
  assert.equal(t.created.length, 2);
  assert.equal(t.syncs.length, 2);
});

test("relay host_offline gets a grace period and healthy HTTP clears an extended outage", async () => {
  const t = createHarness();
  t.created[0].emit("ready", { bootId: "A" });
  t.created[0].emit("host_offline");
  await t.advance(4_000);
  t.created.at(-1).emit("ready", { bootId: "B" });
  await t.advance(12_000);
  assert.equal(t.notices.length, 0);
  assert.equal(t.states.at(-1), "online");

  t.created.at(-1).emit("error");
  await t.advance(11_999);
  assert.equal(t.notices.length, 0);
  await t.advance(1);
  assert.equal(t.states.at(-1), "error");
  assert.equal(t.notices.length, 1);
  t.setHealth({ bootId: "C" });
  await t.advance(12_000);
  assert.equal(t.states.at(-1), "reconnecting");
  assert.equal(t.syncs.length, 2);
  assert.equal(t.notices.length, 1);
});

test("isWeChatCaptureNetworkError classifies transient network/gateway errors without swallowing 4xx", () => {
  assert.equal(isWeChatCaptureNetworkError(new TypeError("Failed to fetch")), true);
  assert.equal(isWeChatCaptureNetworkError(Object.assign(new Error("HTTP 504"), { status: 504 })), true);
  assert.equal(isWeChatCaptureNetworkError(Object.assign(new Error("HTTP 530"), { status: 530 })), true);
  assert.equal(isWeChatCaptureNetworkError(Object.assign(new Error("电脑已锁屏"), { status: 400 })), false);
  assert.equal(isWeChatCaptureNetworkError(Object.assign(new Error("Not Found"), { status: 404 })), false);
  assert.equal(isWeChatCaptureNetworkError(Object.assign(new Error("Unauthorized"), { status: 401 })), false);
});

test("recoverWeChatCaptureResult polls past transient errors and recovers newly completed PC batch", async () => {
  let nowMs = 10_000;
  let calls = 0;
  const responses = [
    () => { throw new TypeError("Failed to fetch"); },
    () => ({ ok: true, config: {}, items: [{ id: "wx_old", createdAtMs: 5_000, text: "旧内容" }] }),
    () => ({
      ok: true,
      config: { unreadCount: 0 },
      items: [
        { id: "wx_new", createdAtMs: 12_000, text: "新客户需求", files: [{ name: "a.png" }] },
        { id: "wx_old", createdAtMs: 5_000, text: "旧内容" },
      ],
    }),
  ];
  const result = await recoverWeChatCaptureResult({
    baselineId: "wx_old",
    baselineCreatedAtMs: 5_000,
    maxWaitMs: 20_000,
    intervalMs: 2_000,
    now: () => nowMs,
    sleep: async (ms) => { nowMs += ms; },
    fetchInbox: async () => responses[calls++](),
  });
  assert.equal(result.recovered, true);
  assert.equal(result.attempts, 3);
  assert.equal(result.res.id, "wx_new");
  assert.equal(result.res.text, "新客户需求");
  assert.equal(result.res.files.length, 1);
  assert.equal(result.res.items.length, 2);
});

test("recoverWeChatCaptureResult returns recovered=false on timeout without returning stale baseline", async () => {
  let nowMs = 10_000;
  const result = await recoverWeChatCaptureResult({
    baselineId: "wx_old",
    baselineCreatedAtMs: 5_000,
    maxWaitMs: 4_000,
    intervalMs: 2_000,
    now: () => nowMs,
    sleep: async (ms) => { nowMs += ms; },
    fetchInbox: async () => ({ ok: true, config: {}, items: [{ id: "wx_old", createdAtMs: 5_000, text: "旧内容" }] }),
  });
  assert.equal(result.recovered, false);
  assert.equal(result.attempts, 3);
});
