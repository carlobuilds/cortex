import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { C_LIMITS, checkRequest, compileAndRun, gccAvailable, parseRunBody, runnerEnabled } from "./c-runner";

const HAS_GCC = gccAvailable();
const leftovers = () => readdirSync(tmpdir()).filter((f) => f.startsWith("cortex-c-"));

describe.skipIf(!HAS_GCC)("runner de C (gcc local)", () => {
  it("compila y ejecuta con cada entrada", async () => {
    const before = leftovers().length;
    const r = await compileAndRun('#include <stdio.h>\nint main(void){int a,b; if(scanf("%d %d",&a,&b)!=2) return 1; printf("%d\\n", a+b); return 0;}\n', ["3 4\n", "-5 5\n"]);
    expect(r.compile.ok).toBe(true);
    expect(r.runs.map((x) => x.stdout)).toEqual(["7\n", "0\n"]);
    expect(r.runs.every((x) => x.exitCode === 0 && !x.timedOut && !x.truncated)).toBe(true);
    expect(leftovers().length).toBe(before); // la carpeta temporal se borra
  });

  it("reporta errores de compilación sin la ruta temporal", async () => {
    const r = await compileAndRun("int main(void) { return x; }\n", [""]);
    expect(r.compile.ok).toBe(false);
    expect(r.compile.output).toMatch(/x/);
    expect(r.compile.output).not.toMatch(/cortex-c-/);
    expect(r.runs).toEqual([]);
  });

  it("corta un ciclo infinito por tiempo", async () => {
    const t = Date.now();
    const r = await compileAndRun("int main(void) { for (;;) {} }\n", [""]);
    expect(r.runs[0]?.timedOut).toBe(true);
    expect(Date.now() - t).toBeLessThan(C_LIMITS.runMs + 8000);
  }, 20_000);

  it("corta una salida enorme", async () => {
    const r = await compileAndRun('#include <stdio.h>\nint main(void) { for (;;) puts("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"); }\n', [""]);
    expect(r.runs[0]?.truncated).toBe(true);
    expect((r.runs[0]?.stdout.length ?? 0)).toBeLessThanOrEqual(C_LIMITS.outputBytes);
  }, 20_000);
});

// Se revisa el efecto real desde fuera (archivos y conexiones), no solo lo que dice el programa.
describe.skipIf(!HAS_GCC)("aislamiento del runner de C (ADR-019)", () => {
  let outside = ""; // carpeta ajena al programa, donde el usuario de la app sí puede escribir
  let connections = 0;
  const servers: Server[] = [];
  const listen = (where: string | { port: number; host: string }) =>
    new Promise<Server>((resolve, reject) => {
      const s = createServer((c) => {
        connections++;
        c.destroy();
      });
      servers.push(s);
      s.on("error", reject);
      s.listen(where, () => resolve(s));
    });
  const run = async (code: string) => {
    const r = await compileAndRun(code, [""]);
    expect(r.compile).toMatchObject({ ok: true });
    return r.runs[0]?.stdout;
  };

  beforeAll(() => {
    outside = mkdtempSync(join(tmpdir(), "cortex-fuera-"));
  });
  afterEach(() => {
    connections = 0;
    for (const s of servers.splice(0)) s.close();
  });
  afterAll(() => rmSync(outside, { recursive: true, force: true }));

  it("escribe y lee dentro de su carpeta", async () => {
    const out = await run(`#include <stdio.h>
int main(void) {
  char b[4] = {0};
  FILE *f = fopen("local.txt", "w");
  if (f) { fputs("ok", f); fclose(f); }
  f = fopen("local.txt", "r");
  if (f) { fgets(b, 4, f); fclose(f); }
  printf("dentro=%s\\n", b);
  return 0;
}
`);
    expect(out).toBe("dentro=ok\n");
  });

  it("no crea, cambia ni borra archivos fuera de su carpeta", async () => {
    const victim = join(outside, "previo.txt");
    writeFileSync(victim, "intacto");
    const name = `cortex-escape-${process.pid}.txt`;
    const targets = [join(outside, name), join("/tmp", name), join("/var/tmp", name), join(homedir(), name), join(process.cwd(), name), `../${name}`];
    const out = await run(`#include <stdio.h>
#include <unistd.h>
int main(void) {
  const char *t[] = {${[...targets, victim].map((t) => JSON.stringify(t)).join(", ")}};
  int n = 0;
  for (unsigned i = 0; i < sizeof t / sizeof *t; i++) {
    FILE *f = fopen(t[i], "w");
    if (f) { n++; fputs("escape", f); fclose(f); }
  }
  printf("escritos=%d borrado=%d\\n", n, unlink(${JSON.stringify(victim)}) == 0);
  return 0;
}
`);
    const escaped = [...targets.slice(0, -1), join(tmpdir(), name)].filter((t) => existsSync(t));
    for (const t of escaped) rmSync(t, { force: true });
    expect(escaped).toEqual([]);
    expect(out).toBe("escritos=0 borrado=0\n");
    expect(readFileSync(victim, "utf8")).toBe("intacto");
  });

  it("no se conecta por TCP ni por sockets de otros programas", async () => {
    const tcp = await listen({ port: 0, host: "127.0.0.1" });
    const address = tcp.address();
    const port = typeof address === "object" && address ? address.port : 0;
    const path = join(outside, "s");
    await listen(path);
    const out = await run(`#include <stdio.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/un.h>
#include <netinet/in.h>
#include <arpa/inet.h>
int main(void) {
  struct sockaddr_in a = {0};
  a.sin_family = AF_INET; a.sin_port = htons(${port});
  inet_pton(AF_INET, "127.0.0.1", &a.sin_addr);
  struct sockaddr_un u = {0};
  u.sun_family = AF_UNIX; strcpy(u.sun_path, ${JSON.stringify(path)});
  int s = socket(AF_INET, SOCK_STREAM, 0), l = socket(AF_UNIX, SOCK_STREAM, 0);
  printf("tcp=%d\\n", s >= 0 && connect(s, (struct sockaddr *)&a, sizeof a) == 0);
  printf("local=%d\\n", l >= 0 && connect(l, (struct sockaddr *)&u, sizeof u) == 0);
  return 0;
}
`);
    expect(out).toBe("tcp=0\nlocal=0\n");
    expect(connections).toBe(0);
  });

  it.runIf(process.platform === "linux")("en Linux no puede quitarse el aislamiento ni alcanzar otros procesos", async () => {
    const out = await run(`#define _GNU_SOURCE
#include <sched.h>
#include <signal.h>
#include <stdio.h>
#include <sys/mount.h>
static int rw(const char *d) { return mount(NULL, d, NULL, MS_REMOUNT | MS_BIND, NULL) == 0; }
int main(void) {
  printf("proceso=%d\\n", kill(${process.pid}, 0) == 0);
  printf("montar=%d%d\\n", rw("/"), rw("/usr"));
  unshare(CLONE_NEWUSER | CLONE_NEWNS); /* con o sin éxito, lo heredado sigue en solo lectura */
  printf("anidado=%d%d\\n", rw("/"), rw("/usr"));
  return 0;
}
`);
    expect(out).toBe("proceso=0\nmontar=00\nanidado=00\n");
  });
});

describe("sin aislamiento disponible, el runner se niega (ADR-019)", () => {
  afterEach(() => {
    vi.doUnmock("node:child_process");
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  it.each([
    ["Linux sin bwrap, o con bwrap bloqueado por el kernel", "linux"],
    ["un sistema sin soporte", "win32"],
  ])("%s: no compila ni ejecuta, y la app lo avisa", async (_name, platform) => {
    const spawn = vi.fn();
    vi.resetModules();
    vi.doMock("node:child_process", () => ({ spawn, spawnSync: () => ({ status: 1 }) }));
    vi.stubGlobal("process", Object.create(process, { platform: { value: platform } }));
    vi.stubEnv("CORTEX_LOCAL", "1");
    const runner = await import("./c-runner");
    const { GET } = await import("../app/api/run-c/route.local");

    expect(runner.detectSandbox()).toBe("ninguno");
    await expect(runner.compileAndRun("int main(void) { return 0; }\n", [""])).rejects.toThrow(/bubblewrap/);
    expect(spawn).not.toHaveBeenCalled();
    const res = GET(new Request("http://localhost:3000/api/run-c", { headers: { host: "localhost:3000" } }));
    expect(await res.json()).toEqual({ enabled: false, message: runner.NO_SANDBOX_MESSAGE });
  });
});

describe("candados del runner (ADR-005)", () => {
  const h = (o: Record<string, string>) => new Headers(o);
  const ok = { host: "localhost:3000", "x-cortex-runner": "1", origin: "http://localhost:3000", "sec-fetch-site": "same-origin", "content-type": "application/json" };
  const on = { CORTEX_LOCAL: "1" } as unknown as NodeJS.ProcessEnv;

  it("solo con CORTEX_LOCAL=1", () => {
    expect(runnerEnabled({} as NodeJS.ProcessEnv).ok).toBe(false);
    expect(checkRequest(h(ok), "POST", {} as NodeJS.ProcessEnv)).toMatchObject({ ok: false, status: 403 });
    expect(checkRequest(h(ok), "POST", on)).toEqual({ ok: true });
  });

  it.each([
    ["host de red (DNS rebinding)", { ...ok, host: "evil.example:3000" }],
    ["IP de la red local", { ...ok, host: "192.168.1.5:3000" }],
    ["sin encabezado propio", { ...ok, "x-cortex-runner": "" }],
    ["otro origen", { ...ok, origin: "http://evil.example" }],
    ["petición entre sitios", { ...ok, "sec-fetch-site": "cross-site" }],
    ["sin JSON", { ...ok, "content-type": "text/plain" }],
  ])("rechaza %s", (_name, headers) => {
    expect(checkRequest(h(headers), "POST", on).ok).toBe(false);
  });

  it("acepta 127.0.0.1 y [::1]", () => {
    expect(checkRequest(h({ ...ok, host: "127.0.0.1:3000", origin: "http://127.0.0.1:3000" }), "POST", on).ok).toBe(true);
    expect(checkRequest(h({ ...ok, host: "[::1]:3000", origin: "http://[::1]:3000" }), "POST", on).ok).toBe(true);
  });

  it("valida el cuerpo y sus límites", () => {
    expect(parseRunBody({ code: "int main(){}", inputs: [""] }).ok).toBe(true);
    expect(parseRunBody({ code: "", inputs: [""] }).ok).toBe(false);
    expect(parseRunBody({ code: "x", inputs: [] }).ok).toBe(false);
    expect(parseRunBody({ code: "x", inputs: [1] }).ok).toBe(false);
    expect(parseRunBody({ code: "x".repeat(C_LIMITS.codeBytes + 1), inputs: [""] }).ok).toBe(false);
    expect(parseRunBody({ code: "x", inputs: Array(C_LIMITS.inputs + 1).fill("") }).ok).toBe(false);
    expect(parseRunBody(null).ok).toBe(false);
  });
});
