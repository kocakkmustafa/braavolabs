import { describe, expect, it } from "vitest";
import { codeJobSchema, codeJobTemplates, codeJobWork } from "../code-job";
import { remoteStep } from "../remote-input";

const job = (more: object) => codeJobSchema.safeParse({ companyId: "c", name: "Tests", remote: "docker", target: "web", template: "npm-test", ...more });
const work = (more: object) => codeJobWork(job(more).data!);

describe("KOD-02: the stored work of a code job", () => {
  it("every template gives work in the exact form of the host, in a container and on a server", () => {
    for (const { id } of codeJobTemplates) {
      for (const place of [{ remote: "docker", target: "web-1" }, { remote: "ssh", target: "dev@build.example" }]) {
        for (const folder of [undefined, "/srv/my-app"]) {
          expect(remoteStep(codeJobWork(job({ template: id, ...place, folder }).data!))).not.toBeNull();
        }
      }
    }
    expect(work({ folder: "app" })).toEqual({ kind: "computer.remote-exec", remote: "docker", target: "web",
      operations: ["docker exec web npm --prefix app test"], command: "docker exec web npm --prefix app test" });
    expect(work({ remote: "ssh", target: "dev@build.example" })).toMatchObject({ operations: ["npm test"], command: "ssh dev@build.example npm test" });
  });

  it("an own command: plain words, or one quoted text for the shell of a server", () => {
    expect(work({ template: "own", command: "cargo test 'fast'" })).toMatchObject({ operations: ["docker exec web cargo test fast"] });
    expect(work({ template: "own", remote: "ssh", command: "'cd app && npm test'" })).toMatchObject({ operations: ["cd app && npm test"] });
    expect(work({ template: "own", command: `echo "it's"` })).toMatchObject({ operations: ["docker exec web echo it's"] });
    for (const command of ["npm test > out", "npm test; ls", "echo $HOME", "a | b", "ls *.js", "écho a", "a\nb"]) {
      expect(() => work({ template: "own", command }), command).toThrow(expect.objectContaining({ code: "CODE_JOB_COMMAND" }));
    }
    for (const command of ["-p 22 ls", "-oProxyCommand=x ls"]) {
      expect(() => work({ template: "own", remote: "ssh", command }), command).toThrow(expect.objectContaining({ code: "CODE_JOB_COMMAND" }));
    }
  });

  it("refuses options as place or folder, and anything a template does not take", () => {
    for (const bad of [{ target: "-u root" }, { target: "--privileged" }, { target: "a b" }, { target: "" }, { folder: "--version" }, { folder: "a b" }, { folder: "a;b" }, { folder: "$&" },
      { command: "ls" }, { template: "own" }, { template: "own", command: "ls", folder: "a" }, { template: "claude" }, { remote: "local" }, { name: " " }, { extra: 1 }]) {
      expect(job(bad).success, JSON.stringify(bad)).toBe(false);
    }
  });
});
