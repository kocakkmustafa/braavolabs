import { readFileSync } from "node:fs";
import ts from "typescript";
import { afterEach, expect, it, vi } from "vitest";

const source = ts.createSourceFile("login.tsx", readFileSync(new URL("../../../ui/app/login/page.tsx", import.meta.url), "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const found = new Map<string, string>();
function visit(node: ts.Node) {
  if (ts.isFunctionDeclaration(node) && (node.name?.text === "handleSubmit" || node.name?.text === "finishSignIn")) found.set(node.name.text, node.getText(source));
  ts.forEachChild(node, visit);
}
visit(source);
if (found.size !== 2) throw new Error("LoginPage handleSubmit or finishSignIn source is missing");
const submitSource = [...found.values()].join("\n");
const submitJs = ts.transpileModule(submitSource, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;

async function harness(mode: "login" | "register") {
  vi.resetModules();
  const storage = new Map<string, string>();
  const localStorage = { getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, value: string) => storage.set(key, value), removeItem: (key: string) => storage.delete(key) };
  vi.stubGlobal("localStorage", localStorage);
  vi.stubGlobal("window", { localStorage });
  const store = await import("../../../ui/lib/store");
  const { closedAccountPass } = await import("../../../ui/lib/closed-account");
  const { secondStepHandle } = await import("../../../ui/lib/second-step");
  let resolve!: (data: unknown) => void;
  let reject!: (error: unknown) => void;
  const pending = new Promise((done, fail) => { resolve = done; reject = fail; });
  const router = { replace: vi.fn() };
  const mounted = { current: true };
  const bindings = {
    mode, mounted, formOwnsNavigation: { current: false }, email: "synthetic@example.test", password: "Synthetic-Password-1", name: "Synthetic", tenantName: "Synthetic", ref: "",
    validate: () => null, setError: vi.fn(), setLoading: vi.fn(), apiFetch: vi.fn(() => pending),
    setAuth: store.useAppStore.getState().setAuth, router, t: (key: string) => key, authErrorKey: () => "synthetic-error",
    closedAccountPass, secondStepHandle, setPassword: vi.fn(), setClosed: vi.fn(), setHalf: vi.fn(),
    captureAuthSession: store.captureAuthSession, isAuthSessionCurrent: store.isAuthSessionCurrent,
  };
  // Execute the actual consumer closure against the real Zustand store. The
  // API is already resolved at this boundary; its own guard cannot own this commit.
  const submit = new Function(...Object.keys(bindings), `${submitJs}\nreturn handleSubmit;`)(...Object.values(bindings));
  return { ...bindings, store: store.useAppStore, submit, resolve, reject };
}

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });
const bundle = { token: "A-token", refreshToken: "A-refresh", tenant: { id: "tenant-A" } };

it.each(["login", "register"] as const)("%s cannot commit a resolved A result after B signs in", async (mode) => {
  const h = await harness(mode);
  const request = h.submit({ preventDefault() {} });
  h.store.getState().setAuth("B-token", "tenant-B", "B-refresh");
  h.resolve(bundle);
  await request;
  expect(h.store.getState().token).toBe("B-token");
  expect(h.router.replace).not.toHaveBeenCalled();
});

it.each(["login", "register"] as const)("%s cannot commit after its screen unmounts", async (mode) => {
  const h = await harness(mode);
  const request = h.submit({ preventDefault() {} });
  h.mounted.current = false;
  h.resolve(bundle);
  await request;
  expect(h.store.getState().token).toBeNull();
  expect(h.router.replace).not.toHaveBeenCalled();
});

it.each(["login", "register"] as const)("%s still commits and navigates for its current owner", async (mode) => {
  const h = await harness(mode);
  const request = h.submit({ preventDefault() {} });
  h.resolve(bundle);
  await request;
  expect(h.store.getState().token).toBe("A-token");
  expect(h.router.replace).toHaveBeenCalledWith(mode === "login" ? "/dashboard" : "/onboarding");
});

it("a login that needs the second step opens the code field and signs nobody in", async () => {
  const h = await harness("login");
  const { ApiRequestError } = await import("../../../ui/lib/api");
  const request = h.submit({ preventDefault() {} });
  h.reject(new ApiRequestError(401, "synthetic", "SECOND_STEP_REQUIRED", undefined, undefined, undefined, "synthetic-handle"));
  await request;
  expect(h.setHalf).toHaveBeenCalledWith("synthetic-handle");
  expect(h.setPassword).toHaveBeenCalledWith("");
  expect(h.store.getState().token).toBeNull();
  expect(h.router.replace).not.toHaveBeenCalled();
});

it("a second-step question that arrives after B signed in is dropped", async () => {
  const h = await harness("login");
  const { ApiRequestError } = await import("../../../ui/lib/api");
  const request = h.submit({ preventDefault() {} });
  h.store.getState().setAuth("B-token", "tenant-B", "B-refresh");
  h.reject(new ApiRequestError(401, "synthetic", "SECOND_STEP_REQUIRED", undefined, undefined, undefined, "synthetic-handle"));
  await request;
  expect(h.setHalf).not.toHaveBeenCalled();
  expect(h.store.getState().token).toBe("B-token");
});
