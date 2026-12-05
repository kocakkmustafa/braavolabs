/** BRA-240 PR-B2 — sunucu sayısı (`GET /inbox/waiting-count`): ayrıştırma, rozet, yoklama denetleyicisi, zil, kenar çubuğu. */
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

vi.mock("../api", () => ({ api: { listApprovals: vi.fn(), inboxRuns: vi.fn(), waitingCount: vi.fn() } }));

import { badgeText, nextWaitingState, parseWaitingCount, shouldPoll, startForSession, startWaitingPoll, type WaitingState } from "./waiting-count";
import WaitingCountProvider from "../../components/inbox/WaitingCountProvider";
import { UnifiedBellView } from "../../components/NotificationBell";
import { navItemsFor } from "../../components/Sidebar";
import type { T } from "../../components/inbox/InboxParts";

const t: T = (key, v) => (v ? `${key}:${Object.values(v).join(",")}` : key);
const ok = { approvals: 3, stuck: 2, stuckWindowHours: 24 };
/** `onState` güncelleyici alır (React `setState` biçimi): burada gerçek durumu tutan basit bir kap. */
function sink() {
  let current: WaitingState = { status: "loading" };
  const states: WaitingState[] = [];
  return { states, onState: (update: (prev: WaitingState) => WaitingState) => { current = update(current); states.push(current); } };
}

describe("parseWaitingCount (savunmacı)", () => {
  it("geçerli gövde → iki sayı", () => {
    expect(parseWaitingCount(ok)).toEqual({ approvals: 3, stuck: 2 });
    expect(parseWaitingCount({ ...ok, extra: "yok sayılır" })).toEqual({ approvals: 3, stuck: 2 });
  });
  it.each([
    ["null", null], ["dizi", []], ["metin", "3"],
    ["eksik alan", { approvals: 1, stuckWindowHours: 24 }],
    ["negatif", { ...ok, approvals: -1 }], ["kesirli", { ...ok, stuck: 1.5 }], ["NaN", { ...ok, stuck: Number.NaN }],
    ["metin sayı", { ...ok, approvals: "3" }], ["devasa", { ...ok, approvals: 1e12 }],
    ["pencere 24 saat değil (etiket yalan söylerdi)", { ...ok, stuckWindowHours: 48 }],
  ])("bozuk gövde (%s) → null (sessiz sıfır yok)", (_name, body) => {
    expect(parseWaitingCount(body)).toBeNull();
  });
});

describe("badgeText", () => {
  it("0 → rozet yok; 1..9 düz; 10+ → 9+", () => {
    expect(badgeText(0, "en")).toBeNull();
    expect(badgeText(1, "en")).toBe("1");
    expect(badgeText(9, "en")).toBe("9");
    expect(badgeText(10, "en")).toBe("9+");
    expect(badgeText(250, "en")).toBe("9+");
  });
});

describe("nextWaitingState", () => {
  const ready: WaitingState = { status: "ready", summary: { approvals: 1, stuck: 0 } };
  it("başarı → ready", () => {
    expect(nextWaitingState({ status: "loading" }, { ok: true, summary: { approvals: 2, stuck: 1 } })).toEqual({ status: "ready", summary: { approvals: 2, stuck: 1 } });
  });
  it("hata → error ve son iyi sayı korunur (hata asla boş/sıfır değil)", () => {
    expect(nextWaitingState(ready, { ok: false })).toEqual({ status: "error", last: { approvals: 1, stuck: 0 } });
    expect(nextWaitingState({ status: "error", last: { approvals: 1, stuck: 0 } }, { ok: false })).toEqual({ status: "error", last: { approvals: 1, stuck: 0 } });
    expect(nextWaitingState({ status: "loading" }, { ok: false })).toEqual({ status: "error", last: null });
  });
});

describe("startWaitingPoll", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });
  const flush = async () => { await vi.advanceTimersByTimeAsync(0); };

  it("hemen yükler, aralıkla yeniler, durdurulunca susar", async () => {
    const fetchCounts = vi.fn().mockResolvedValue(ok);
    const { states, onState } = sink();
    const poll = startWaitingPoll({ fetchCounts, onState, intervalMs: 30_000 });
    await flush();
    expect(fetchCounts).toHaveBeenCalledTimes(1);
    expect(states.at(-1)).toEqual({ status: "ready", summary: { approvals: 3, stuck: 2 } });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(fetchCounts).toHaveBeenCalledTimes(2);
    poll.stop();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(fetchCounts).toHaveBeenCalledTimes(2);
  });

  it("bozuk yanıt ve ağ hatası → error (önceki sayı korunur)", async () => {
    const fetchCounts = vi.fn().mockResolvedValueOnce(ok).mockResolvedValueOnce({ nope: 1 }).mockRejectedValueOnce(new Error("down"));
    const { states, onState } = sink();
    const poll = startWaitingPoll({ fetchCounts, onState, intervalMs: 1000 });
    await flush();
    await vi.advanceTimersByTimeAsync(1000);
    expect(states.at(-1)).toEqual({ status: "error", last: { approvals: 3, stuck: 2 } });
    await vi.advanceTimersByTimeAsync(1000);
    expect(states.at(-1)).toEqual({ status: "error", last: { approvals: 3, stuck: 2 } });
    poll.stop();
  });

  it("eski yanıt yeni yanıtı ezmez; durdurulduktan sonra gelen yanıt yok sayılır", async () => {
    let releaseFirst!: (v: unknown) => void;
    const fetchCounts = vi.fn()
      .mockImplementationOnce(() => new Promise((r) => { releaseFirst = r; }))
      .mockResolvedValueOnce({ approvals: 9, stuck: 9, stuckWindowHours: 24 });
    const { states, onState } = sink();
    const poll = startWaitingPoll({ fetchCounts, onState, intervalMs: 1000 });
    await vi.advanceTimersByTimeAsync(1000); // ikinci istek tamamlanır
    expect(states.at(-1)).toEqual({ status: "ready", summary: { approvals: 9, stuck: 9 } });
    releaseFirst(ok); // yavaş ilk istek sonradan döner
    await flush();
    expect(states.at(-1)).toEqual({ status: "ready", summary: { approvals: 9, stuck: 9 } });
    const before = states.length;
    poll.stop();
    await flush();
    expect(states.length).toBe(before);
  });

  // İkinci teyit (Yönetim): uç sunucuda bayrakla kapalı değil; istemci sıklığı sınırlar.
  function visibility(initial: boolean) {
    let visible = initial;
    const listeners = new Set<() => void>();
    return {
      api: { isVisible: () => visible, subscribe: (cb: () => void) => { listeners.add(cb); return () => { listeners.delete(cb); }; } },
      set(v: boolean) { visible = v; listeners.forEach((cb) => cb()); },
      listeners,
    };
  }

  it("sekme gizliyken aralık tikleri istek ATMAZ; görünür olunca (son istekten ≥ minGap sonra) bir kez yeniler", async () => {
    const fetchCounts = vi.fn().mockResolvedValue(ok);
    const vis = visibility(true);
    const poll = startWaitingPoll({ fetchCounts, onState: sink().onState, intervalMs: 30_000, minGapMs: 10_000, visibility: vis.api });
    await flush();
    expect(fetchCounts).toHaveBeenCalledTimes(1);
    vis.set(false);
    await vi.advanceTimersByTimeAsync(5 * 60_000); // 5 dk gizli: 10 tik, sıfır istek
    expect(fetchCounts).toHaveBeenCalledTimes(1);
    vis.set(true); // geri dönüş: son istek çok önce → hemen yenile
    await flush();
    expect(fetchCounts).toHaveBeenCalledTimes(2);
    poll.stop();
  });

  it("görünür olma olayları sık gelse de en az minGap aralık korunur (odak fırtınası)", async () => {
    const fetchCounts = vi.fn().mockResolvedValue(ok);
    const vis = visibility(true);
    const poll = startWaitingPoll({ fetchCounts, onState: sink().onState, intervalMs: 30_000, minGapMs: 10_000, visibility: vis.api });
    await flush();
    for (let i = 0; i < 20; i++) { vis.set(false); vis.set(true); await vi.advanceTimersByTimeAsync(100); } // ~2 sn içinde 20 geçiş
    expect(fetchCounts).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(9_000); // toplam ~11 sn
    vis.set(false); vis.set(true);
    await flush();
    expect(fetchCounts).toHaveBeenCalledTimes(2);
    poll.stop();
  });

  it("durdurulunca görünürlük dinleyicisi bırakılır", async () => {
    const vis = visibility(true);
    const poll = startWaitingPoll({ fetchCounts: vi.fn().mockResolvedValue(ok), onState: sink().onState, intervalMs: 30_000, minGapMs: 10_000, visibility: vis.api });
    await flush();
    expect(vis.listeners.size).toBe(1);
    poll.stop();
    expect(vis.listeners.size).toBe(0);
  });

  it("sağlayıcı kararı: bayrak KAPALI ya da oturum yok → hiç istek, zamanlayıcı ve dinleyici yok (davranış)", async () => {
    const vis = visibility(true);
    const fetchCounts = vi.fn().mockResolvedValue(ok);
    const base = { fetchCounts, onState: sink().onState, intervalMs: 30_000, minGapMs: 10_000, timeoutMs: 15_000, visibility: vis.api };
    expect(startForSession({ ...base, enabled: false, token: "tok" })).toBeNull();
    expect(startForSession({ ...base, enabled: true, token: null })).toBeNull();
    expect(startForSession({ ...base, enabled: false, token: null })).toBeNull();
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    vis.set(false); vis.set(true);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(fetchCounts).not.toHaveBeenCalled();
    expect(vis.listeners.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    // karşılaştırma: AÇIK + oturum varken aynı girdiyle istek atılır
    const on = startForSession({ ...base, enabled: true, token: "tok" });
    await flush();
    expect(fetchCounts).toHaveBeenCalledTimes(1);
    expect(fetchCounts.mock.calls[0][0]).toBe("tok");
    on!.stop();
  });

  it("sağlayıcı bayrak KAPALIyken aynı DOM'u üretir (sarmalayıcı işaretleme eklemez) ve api'ye dokunmaz", async () => {
    const { api } = await import("../api");
    const child = <main id="x"><b>içerik</b></main>;
    expect(renderToStaticMarkup(<WaitingCountProvider enabled={false}>{child}</WaitingCountProvider>)).toBe(renderToStaticMarkup(child));
    expect(api.waitingCount).not.toHaveBeenCalled();
  });

  it("yanıt gecikirse (timeout) 'yükleniyor'da takılmaz: hata olur, istek iptal edilir; sonraki tik toparlar", async () => {
    const signals: AbortSignal[] = [];
    let n = 0;
    const fetchCounts = vi.fn((signal: AbortSignal) => {
      signals.push(signal);
      return ++n === 1 ? new Promise<unknown>(() => {}) : Promise.resolve(ok); // ilk istek asla dönmez
    });
    const { states, onState } = sink();
    const poll = startWaitingPoll({ fetchCounts, onState, intervalMs: 30_000, timeoutMs: 15_000 });
    await flush();
    expect(states).toEqual([]); // hâlâ yükleniyor
    await vi.advanceTimersByTimeAsync(15_000);
    expect(states.at(-1)).toEqual({ status: "error", last: null });
    expect(signals[0].aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(15_000); // 30. sn: yeni istek
    expect(states.at(-1)).toEqual({ status: "ready", summary: { approvals: 3, stuck: 2 } });
    poll.stop();
  });

  it("stop() uçuştaki isteği iptal eder ve zaman aşımı zamanlayıcısını bırakır", async () => {
    let signal!: AbortSignal;
    const poll = startWaitingPoll({ fetchCounts: (s) => { signal = s; return new Promise<unknown>(() => {}); }, onState: sink().onState, intervalMs: 30_000, timeoutMs: 15_000 });
    await flush();
    poll.stop();
    expect(signal.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("refresh() elle yeniler (Try again)", async () => {
    const fetchCounts = vi.fn().mockResolvedValue(ok);
    const poll = startWaitingPoll({ fetchCounts, onState: sink().onState, intervalMs: 30_000 });
    await flush();
    poll.refresh();
    await flush();
    expect(fetchCounts).toHaveBeenCalledTimes(2);
    poll.stop();
  });
});

describe("zil (bayrak AÇIK): sunucu sayısı, doğru etiket, /inbox bağlantıları", () => {
  const view = (state: WaitingState, open = true) =>
    renderToStaticMarkup(<UnifiedBellView state={state} t={t} locale="en" open={open} panelId="p" titleId="h" onToggle={() => {}} onDismiss={() => {}} onRetry={() => {}} />);

  it("rozet = onaylar + takılanlar (tek sayı), 9+ üst sınırı", () => {
    expect(view({ status: "ready", summary: { approvals: 3, stuck: 2 } }, false)).toContain(">5<");
    expect(view({ status: "ready", summary: { approvals: 8, stuck: 5 } }, false)).toContain("9+");
    expect(view({ status: "ready", summary: { approvals: 0, stuck: 0 } }, false)).not.toContain("bv-pill");
  });
  it("rozet görsel olarak gizli: sayı düğmenin erişilebilir adında söylenir (ekran okuyucu)", () => {
    expect(view({ status: "ready", summary: { approvals: 3, stuck: 2 } }, false)).toContain('aria-label="app.notifications.title, app.inbox.waitingTitle: 5"');
    expect(view({ status: "ready", summary: { approvals: 0, stuck: 0 } }, false)).toContain('aria-label="app.notifications.title"');
    expect(view({ status: "error", last: { approvals: 1, stuck: 0 } }, false)).toContain('aria-label="app.notifications.title, app.inbox.waitingTitle: 1"');
  });
  it("panel: iki satır, ilgili sekmeye bağlantı; 'harcama' etiketi ve /approvals yok", () => {
    const html = view({ status: "ready", summary: { approvals: 3, stuck: 2 } });
    expect(html).toContain('href="/inbox?bucket=needs_approval"');
    expect(html).toContain('href="/inbox?bucket=stuck"');
    expect(html).toContain("app.inbox.waitingApprovals:3");
    expect(html).toContain("app.inbox.waitingStuck:2");
    expect(html).not.toContain("/approvals");
    expect(html).not.toContain("app.notifications.spend");
  });
  it("yalnız onay varsa takılan satırı yok ve tersi; boşsa 'hiçbir şey beklemiyor'", () => {
    const onlyApprovals = view({ status: "ready", summary: { approvals: 1, stuck: 0 } });
    expect(onlyApprovals).toContain("waitingApprovals");
    expect(onlyApprovals).not.toContain("waitingStuck");
    expect(view({ status: "ready", summary: { approvals: 0, stuck: 0 } })).toContain("app.inbox.waitingNone");
  });
  it("hata sessiz boş değil: uyarı + Try again; son sayı korunur", () => {
    const html = view({ status: "error", last: { approvals: 2, stuck: 0 } });
    expect(html).toContain("app.inbox.waitingError");
    expect(html).toContain("app.inbox.retryLoad");
    expect(html).toContain("app.inbox.waitingApprovals:2");
    expect(view({ status: "error", last: null })).not.toContain("app.inbox.waitingNone");
  });
  it("yükleniyor → boş denmez", () => {
    expect(view({ status: "loading" })).not.toContain("app.inbox.waitingNone");
  });
});

describe("kablolama (bayrak KAPALI = bu biletten önceki hâl)", () => {
  const read = (p: string) => readFileSync(join(process.cwd(), p), "utf8");
  it("kök yerleşim bayrağı istek anında okur ve AuthLayout'a verir; AuthLayout varsayılanı KAPALI", () => {
    expect(read("app/layout.tsx")).toContain("<AuthLayout uxInbox={uxInboxEnabled()}>");
    expect(read("app/AuthLayout.tsx")).toMatch(/uxInbox = false/);
  });
  it("AuthLayout: sağlayıcı yalnız bayrakla etkin; zil ve kenar çubuğu aynı bayrağı alır (iki kenar çubuğu da)", () => {
    const src = read("app/AuthLayout.tsx");
    expect(src).toContain("<WaitingCountProvider enabled={uxInbox}>");
    expect(src).toContain("<NotificationBell unified={uxInbox} />");
    expect(src).toContain("<Sidebar unifiedInbox={uxInbox} />");
    expect(src).toContain("<Sidebar drawer unifiedInbox={uxInbox} />");
  });
  it("zil: bayrak yoksa eski zil; yoklamayı yalnız sağlayıcı başlatır", () => {
    expect(read("components/NotificationBell.tsx")).toContain("unified ? <UnifiedNotificationBell /> : <LegacyNotificationBell />");
    // yoklama başlatan TEK yer sağlayıcıdır (zil, kenar çubuğu ve şerit sayıyı bağlamdan okur, kendi isteğini atmaz)
    for (const file of ["components/NotificationBell.tsx", "components/Sidebar.tsx", "components/inbox/WaitingStrip.tsx"]) {
      expect(read(file), file).not.toContain("api.waitingCount");
      expect(read(file), file).not.toContain("startWaitingPoll");
    }
  });
});

describe("kenar çubuğu girdileri", () => {
  const hrefs = (unified: boolean) => navItemsFor(true, unified).map((i) => i.href);
  it("bayrak KAPALI: bu biletten önceki liste birebir (Inbox ve Approvals ayrı)", () => {
    const h = hrefs(false);
    expect(h).toContain("/inbox");
    expect(h).toContain("/approvals");
    expect(h.indexOf("/approvals")).toBe(h.indexOf("/inbox") + 1);
  });
  it("bayrak AÇIK: tek Inbox girdisi (Approvals yok), sıra korunur; rozeti yalnız Inbox taşır", () => {
    const items = navItemsFor(true, true);
    expect(items.map((i) => i.href)).not.toContain("/approvals");
    expect(items.map((i) => i.href)).toContain("/inbox");
    expect(items.filter((i) => i.badge).map((i) => i.href)).toEqual(["/inbox"]);
    expect(navItemsFor(true, false).some((i) => i.badge)).toBe(false);
  });
  it("giriş yapılmamışsa liste değişmez (bayrak etkisiz)", () => {
    expect(navItemsFor(false, true).map((i) => i.href)).toEqual(navItemsFor(false, false).map((i) => i.href));
  });
});
