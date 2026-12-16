// tools/pi-kv-relevo/index.ts — V4 sencilla (P720/7012), casa temporal.
// Especificación: .swarm/meta-v4-todo-borde.md (§0–§13). Leyes §1–§2 como reglas
// duras. Adaptada a los contratos reales de esta casa (extensión viva sha
// 9a3b284e…): hooks reales de Pi, candado kv-auto.lock (pid+ts, latido 30s),
// POST /slots/0?action=restore|save {model, filename} con filename = BASENAME
// (bug cazado en prueba 7012: ruta completa regresa HTTP 400), verificación
// n_restored == n_saved del acta.
//
// LA FRASE (esqueleto §0): «Tengo mis paneles. Le doy una orden a mi relevo. Mi
// relevo la reparte. Si un paso no aporta, se salta. El último le contesta a
// quien se la encargó. Yo hablo y ya está listo, sin pagar peaje.»
//
// Reglas duras (§1–§2):
//  1. La sesión manda: su archivo .jsonl es la fuente de verdad.
//  2. El bin es una foto desechable: si cuadra, se usa; si no, se rehace al salir.
//  3. Montar antes, guardar al salir.
//  4. Si algo no cuadra, el mensaje no entra: se detiene afuera, se avisa en una
//     línea visible y se da salida reversible (§7). Nada en silencio, nada rojo.
//  5. Pi compacta, nosotros no estorbamos: solo nos damos cuenta (§5).
//  6. Misma simpleza con 2, 6 o 20 paneles: identidad por sesión, nada cableado.
//  7. Sin palabras de ceremonia: candado, marca, foto. Nada más.
//
// API real de Pi usada (docs/extensions.md):
//  - pi.on("input"): ve el texto crudo y puede continue/transform/handled — aquí
//    vive el PORTERO (§3): transform es como /tarea <id> trabaja su payload;
//    handled es como el mensaje «se queda afuera». before_agent_start es solo
//    notificación (no puede detener el mensaje), por eso el portero vive en input.
//  - pi.on("agent_settled"): al terminar de verdad → guardar, liberar, entregar.
//  - pi.on("session_compact"): nos damos cuenta de que Pi compactó (§5).
//  - pi.registerCommand("kv"): toggle visible (§9).
//  - ctx.sessionManager.getSessionFile(): identidad de sesión (§4).

import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import * as crypto from "node:crypto";

// ---------- Números, un solo par y uno solo (§1: sin maquinaria) ----------
const PISO_MIB = 1024;          // cabe-check (§7): MemAvailable - piso - bin > margen
const MARGEN_MIB = 150;
const LATIDO_MS = 30_000;       // latido del candado existente
const MUERTO_MS = 180_000;     // candado sin latido 180s = dueño ya no late (5 latidos perdidos)
const ESPERA_FILA_MS = 600_000; // fila: esperar en turno hasta 10 min antes de detener afuera

export const PAQUETE = "tools/pi-kv-relevo (ruta leída de settings.json → packages; no inventada)";

// ---------- Ámbito inyectable (pruebas con stubs sin duplicar lógica) ----------
export type AmbitoV4 = {
  swarmDir: string;     // .swarm: registro, sesiones.json, inbox/, entregados/, eventos, flag, panes
  kvAutoDir: string;    // dir del candado real (~/.pi/agent/kv-auto)
  slotsDir: string;     // dir de bins (~/.local/state/strata/slots)
  strata: string;       // endpoint del motor
  modelo?: string;      // modelo de respaldo si /v1/models no responde
  fetch?: typeof fetch;
  memAvailableMib?: () => number;
  now?: () => number;
  notify?: (msg: string, nivel?: string) => void;  // una línea visible (§7)
  esperaFilaMs?: number;   // cuánto esperar en fila (§3); default ESPERA_FILA_MS
  avisoEfimeroMs?: number; // ttl del aviso info en el pie (§7); default 30_000; 0 = nunca se esfuma
};

export function ambitoRealV4(): AmbitoV4 {
  const cwd = process.cwd();
  return {
    swarmDir: path.join(cwd, ".swarm"),
    kvAutoDir: path.join(os.homedir(), ".pi", "agent", "kv-auto"),
    // Hueco 3/S38: KV_SLOTS_DIR manda si existe; si no, la ruta historica
    // (un enlace simbolico a la carpeta real del motor se sigue solo).
    slotsDir: process.env.KV_SLOTS_DIR || path.join(os.homedir(), ".local/state/strata/slots"),
    strata: "http://127.0.0.1:8087",
  };
}

// ---------- Núcleo (lo usan el wrapper de Pi y el arnés) ----------
export function crearNucleoV4(a: AmbitoV4) {
  const doFetch = a.fetch ?? globalThis.fetch;
  const now = a.now ?? (() => Date.now());
  const avisa = a.notify ?? ((m: string) => console.log(m));
  const pRegistro = path.join(a.swarmDir, "slot-dueno.json");
  const pSesiones = path.join(a.swarmDir, "sesiones.json");
  const pFlag = path.join(a.swarmDir, "kv-flag.json");
  const pEventos = path.join(a.swarmDir, "kv-eventos.jsonl");
  const pInbox = path.join(a.swarmDir, "inbox");
  const pEntregados = path.join(a.swarmDir, "entregados");
  const pLock = path.join(a.kvAutoDir, "kv-auto.lock");

  // ---------- Estado del proceso (lo que recuerda ESTE panel) ----------
  const ctx = {
    sesionId: "", sesionFile: "", bin: "", modelo: "",
    montoEsteTurno: false,   // ¿monté la foto en este proceso?
    pasoPortero: false,      // ¿el portero dejó pasar el mensaje bajo mi sesión?
    tarea: null as any,      // sobre de tarea activa (si este turno es /tarea)
    hashContenido: "",       // Hueco 1: hash del trabajo en curso (payload+destino+tipo+ficha)
    flagCongelado: "on" as "on" | "off",
    latido: null as NodeJS.Timeout | null,
  };

  // ---------- Archivo atómico y diario ----------
  function escribeAtomico(file: string, texto: string) {
    const tmp = `${file}.tmp.${process.pid}.${now()}`;
    fs.writeFileSync(tmp, texto);
    fs.renameSync(tmp, file);
  }
  function leeJson<T>(p: string, defecto: T): T {
    try { return JSON.parse(fs.readFileSync(p, "utf8")) as T; } catch { return defecto; }
  }
  function asiento(ev: Record<string, unknown>) {
    try { fs.appendFileSync(pEventos, JSON.stringify({ ts: new Date().toISOString(), ...ev }) + "\n"); } catch {}
  }
  function avisaUnaLinea(msg: string, nivel = "info") { try { avisa(msg, nivel); } catch {} asiento({ tipo: "aviso", msg, nivel }); }

  // ---------- Sesiones: el librero (§4) ----------
  type Ficha = { bin: string; bin_compactacion_id: string; ultima_compactacion_id: string; modelo?: string; bin_bytes?: number; bin_tokens?: number; bin_header_sha?: string };
  function leeSesiones(): Record<string, Ficha> { return leeJson<Record<string, Ficha>>(pSesiones, {}); }
  function guardaFicha(sesionId: string, ficha: Ficha) {
    const s = leeSesiones(); s[sesionId] = ficha; escribeAtomico(pSesiones, JSON.stringify(s, null, 2) + "\n");
  }
  // Marca mínima de compactación (§5): cuántas compactaciones lleva la sesión.
  function compactacionIdDe(sesionFile: string): string {
    try {
      const txt = fs.readFileSync(sesionFile, "utf8");
      const n = (txt.match(/"type":"compaction"/g) || []).length;
      return `comp-${String(n).padStart(3, "0")}`;
    } catch { return "comp-000"; }
  }

  // Hueco 3 (Meta msg20): huella barata del bin — tamanio + sha256 de los
  // primeros 4096 bytes. Una quant distinta cambia ambas aunque el id mienta.
  function huellaBin(pBin: string): { ok: boolean; bytes: number; header_sha: string } {
    try {
      const bytes = fs.statSync(pBin).size;
      const fd = fs.openSync(pBin, "r");
      try {
        const buf = Buffer.alloc(4096);
        const leidos = fs.readSync(fd, buf, 0, 4096, 0);
        const header_sha = crypto.createHash("sha256").update(buf.subarray(0, leidos)).digest("hex");
        return { ok: true, bytes, header_sha };
      } finally { fs.closeSync(fd); }
    } catch { return { ok: false, bytes: 0, header_sha: "" }; }
  }

  // ---------- Candado existente (pid+ts, latido 30s; fila, no robo solemne) ----------
  function pidVivo(pid: number) { if (!pid || pid <= 0) return false; try { process.kill(pid, 0); return true; } catch { return false; } }
  function leeLock(): { pid: number; ts: number } | null {
    try {
      const txt = fs.readFileSync(pLock, "utf8").trim();
      if (!txt) return null;
      return { pid: Number(txt.split(":")[0] || 0), ts: Number(txt.split(":")[1] || 0) };
    } catch { return null; }
  }
  function escribeLock() { escribeAtomico(pLock, `${process.pid}:${now()}`); }
  // Cadáver: pid muerto o latido vencido 180s. Eso no es robo: es candado abandonado.
  function lockCadaver(l: { pid: number; ts: number }) { return !pidVivo(l.pid) || (l.ts > 0 && now() - l.ts > MUERTO_MS); }

  async function tomarCandado(): Promise<{ ok: boolean; ocupante?: string }> {
    const deadline = now() + (a.esperaFilaMs ?? ESPERA_FILA_MS);
    let avisoFila = false;
    while (true) {
      const l = leeLock();
      if (!l || l.pid <= 0 || lockCadaver(l)) {
        if (l && l.pid > 0) asiento({ tipo: "candado_limpio", pid_previo: l.pid, ts_previo: l.ts });
        escribeLock();
        latir();
        return { ok: true };
      }
      if (!avisoFila) {
        avisoFila = true;
        avisaUnaLinea(`El panel ${l.pid} está en turno, tu mensaje queda en fila.`);
      }
      if (now() >= deadline) return { ok: false, ocupante: String(l.pid) };
      await new Promise((r) => setTimeout(r, 500));
    }
  }
  function latir() {
    if (ctx.latido) clearInterval(ctx.latido);
    ctx.latido = setInterval(() => {
      try {
        const l = leeLock();
        if (l && l.pid === process.pid) {
          escribeLock();
          const r = leeJson<any>(pRegistro, {});
          if (r.dueno === ctx.sesionId) escribeAtomico(pRegistro, JSON.stringify({ ...r, heartbeat_ts: now(), lease_until: now() + MUERTO_MS }, null, 2));
        }
      } catch {}
    }, LATIDO_MS);
    ctx.latido.unref?.();
  }
  function liberaCandado() {
    if (ctx.latido) { clearInterval(ctx.latido); ctx.latido = null; }
    try { const l = leeLock(); if (l && l.pid === process.pid) fs.unlinkSync(pLock); } catch {}
  }

  // ---------- Registro (§9: solo lo que hace falta) ----------
  type Registro = { dueno: string; epoch: number; lease_until: number; heartbeat_ts: number; pid: number; bin_id: string; estado: "libre" | "ocupado"; [k: string]: unknown };
  function leeRegistro(): Registro | null { return leeJson<Registro | null>(pRegistro, null); }
  function guardaRegistro(r: Registro) { escribeAtomico(pRegistro, JSON.stringify(r, null, 2) + "\n"); }
  function tomaSlotRegistro(epochViejo: number) {
    const r = leeRegistro() || ({ dueno: "", epoch: epochViejo } as Registro);
    const epoch = r.dueno && r.dueno !== ctx.sesionId ? Number(r.epoch || epochViejo) + 1 : Number(r.epoch || epochViejo);
    guardaRegistro({ ...r, dueno: ctx.sesionId, epoch, lease_until: now() + MUERTO_MS, heartbeat_ts: now(), pid: process.pid, bin_id: ctx.bin, estado: "ocupado" });
    return epoch;
  }
  function sueltaSlotRegistro() {
    const r = leeRegistro();
    if (!r) return;
    if (r.dueno && r.dueno !== ctx.sesionId) return;   // la marca de dueño: si ya no es mía, no toco
    guardaRegistro({ ...r, dueno: "", pid: 0, estado: "libre", lease_until: 0, heartbeat_ts: 0 });
  }

  // ---------- Cabe-check (§7): MemAvailable real de /proc/meminfo ----------
  function memAvailableMib(): number {
    if (a.memAvailableMib) return a.memAvailableMib();
    try {
      const m = fs.readFileSync("/proc/meminfo", "utf8").match(/^MemAvailable:\s+(\d+)\s+kB/m);
      if (m) return Math.floor(Number(m[1]) / 1024);
    } catch {}
    return Math.floor(os.freemem() / 1024 / 1024);
  }

  // ---------- Motor (POST con filename = BASENAME; ruta completa da HTTP 400) ----------
  // Adaptadores de motor (S41, spike 2026-12-13): el cuerpo (portero, slot,
  // buzon, ficha) es agnostico; esto es lo unico que habla el dialecto del motor.
  // KV_ENGINE=strata (default, probado en produccion) | llamacpp (spike calca:
  // POST /slots/0?action=save|restore {filename} -> n_saved/n_restored; el
  // servidor exige --slot-save-path y rechaza filenames con traversal).
  async function motor(action: "restore" | "save", filename: string) {
    if ((process.env.KV_ENGINE || "strata") === "llamacpp") {
      const r = await doFetch(`${a.strata}/slots/0?action=${action}`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ filename }),
      });
      if (!r.ok) { const e: any = new Error(`motor_${action}_http_${r.status}`); e.httpStatus = r.status; throw e; }
      return (await r.json()) as { n_restored?: number; n_saved?: number; error?: string };
    }
    const r = await doFetch(`${a.strata}/slots/0?action=${action}`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: ctx.modelo, filename }),
    });
    if (!r.ok) throw new Error(`motor_${action}_http_${r.status}`);
    return (await r.json()) as { n_restored?: number; n_saved?: number; error?: string };
  }
  async function modeloMontado(): Promise<string> {
    try {
      const mj: any = await (await doFetch(`${a.strata}/v1/models`, { signal: AbortSignal.timeout(5000) })).json();
      const loaded = (mj.data || []).find((x: any) => { const v = (x.status || {}).value; return v === undefined || v === null || v === "loaded"; });
      const idRaw = loaded?.id || a.modelo || "";
      // llama.cpp identifica el modelo por ruta de archivo; para nombres de bin
      // se normaliza a un slug seguro (sin diagonales ni caracteres raros).
      return (process.env.KV_ENGINE || "strata") === "llamacpp"
        ? idRaw.replace(/^.*\//, "").replace(/[^a-zA-Z0-9._-]/g, "-")
        : idRaw;
    } catch { return a.modelo || ""; }
  }

  // ---------- Buzón (§8) ----------
  function inboxDe(sesionId: string) { return path.join(pInbox, `${sesionId}.jsonl`); }
  function leeBuzon(sesionId: string): any[] {
    try { return fs.readFileSync(inboxDe(sesionId), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; }
  }
  function pidaEntregado(clave: string) { return path.join(pEntregados, `${clave}.json`); }
  function hayActa(clave: string) { return fs.existsSync(pidaEntregado(clave)); }
  // El acta se escribe ANTES de entregar; idempotencia por clave tarea:mensaje:destino (§8).
  function escribeActa(clave: string, cuerpo: object) {
    fs.mkdirSync(pEntregados, { recursive: true });
    escribeAtomico(pidaEntregado(clave), JSON.stringify({ clave, ts: now(), ...cuerpo }, null, 2) + "\n");
  }
  function entregaA(regresoA: string, sobre: object) {
    if (!regresoA || regresoA === ctx.sesionId) { asiento({ tipo: "entrega_local", sobre }); return; }
    fs.mkdirSync(pInbox, { recursive: true });
    fs.appendFileSync(inboxDe(regresoA), JSON.stringify({ ...sobre, ts: now() }) + "\n");
  }

  // ---------- Toggle (§9): apagada = transparente ----------
  function leeFlag(): "on" | "off" { try { return leeJson<any>(pFlag, { kv: "on" }).kv === "off" ? "off" : "on"; } catch { return "on"; } }
  function kvSet(on: boolean) { escribeAtomico(pFlag, JSON.stringify({ kv: on ? "on" : "off" }) + "\n"); }

  // ---------- Último texto del asistente (la sesión manda, §1) ----------
  function ultimoTextoAsistente(sesionFile: string, colaBytes = 200_000): string {
    try {
      const st = fs.statSync(sesionFile);
      const fd = fs.openSync(sesionFile, "r");
      try {
        const buf = Buffer.alloc(Math.min(colaBytes, st.size));
        fs.readSync(fd, buf, 0, buf.length, Math.max(0, st.size - buf.length));
        const lineas = buf.toString("utf8").split("\n").filter(Boolean);
        for (let i = lineas.length - 1; i >= 0; i--) {
          try {
            const e = JSON.parse(lineas[i]);
            if (e.type === "message" && e.message?.role === "assistant") {
              const c = e.message.content;
              if (typeof c === "string") return c;
              if (Array.isArray(c)) return c.filter((p: any) => p.type === "text").map((p: any) => p.text).join("\n");
            }
          } catch {}
        }
      } finally { fs.closeSync(fd); }
    } catch {}
    return "";
  }

  // ---------- Guardián anti-duplicado por contenido (Hueco 1, Meta msg20) ----------
  // Hash = payload normalizado (espacios) + destino + tipo + sesión + versión
  // de ficha. Fuera: id_mensaje, timestamp, clave, salto. Misma clave la caza ya
  // hayActa; este hash caza el mismo trabajo con otra clave. Decisión por estado
  // durable, no por reloj: completada (acta ok) -> bloquea; en vuelo (toma reciente
  // con candado vivo, sin entrega ni fallo) -> bloquea; fallida -> deja pasar.
  function hashContenido(sobre: any): string {
    const payloadNorm = String(sobre.payload || "").replace(/\s+/g, " ").trim();
    const destinoNorm = path.basename(String(sobre.destino || "")).replace(/\.jsonl$/, "");
    const fichaG = leeSesiones()[ctx.sesionId];
    const versionFicha = `${fichaG?.bin_compactacion_id || ""}|${fichaG?.bin || ""}|${fichaG?.modelo || ""}`;
    return crypto.createHash("sha256").update(JSON.stringify({ p: payloadNorm, d: destinoNorm, t: String(sobre.tipo || "tarea"), s: ctx.sesionId, f: versionFicha })).digest("hex");
  }
  function estadoContenido(hash: string): "completada" | "en_vuelo" | null {
    try {
      for (const f of fs.readdirSync(pEntregados).filter((x) => x.endsWith(".json"))) {
        const actaPrevia = leeJson<any>(path.join(pEntregados, f), {});
        if (actaPrevia.hash_contenido === hash && actaPrevia.ok !== false) return "completada";
      }
    } catch {}
    try {
      const lineas = fs.readFileSync(pEventos, "utf8").split("\n").filter(Boolean);
      const entregadas = new Set<string>(); const fallidas = new Set<string>();
      const tomas: { clave: string; ts: number }[] = [];
      for (const linea of lineas) {
        let ev: any; try { ev = JSON.parse(linea); } catch { continue; }
        if (ev.tipo === "entrega" && ev.clave) entregadas.add(ev.clave);
        if (ev.tipo === "fallo_devuelto" && ev.clave) fallidas.add(ev.clave);
        if (ev.tipo === "tarea" && ev.resultado === "tomada" && ev.hash_contenido === hash) tomas.push({ clave: ev.clave, ts: Date.parse(ev.ts) || 0 });
      }
      for (const t of tomas) {
        if (!entregadas.has(t.clave) && !fallidas.has(t.clave) && t.ts > 0 && now() - t.ts <= MUERTO_MS) return "en_vuelo";
      }
    } catch {}
    return null;
  }

  // ============ EL PORTERO (§3): antes de que el mensaje entre ============
  // Corre en el hook `input` (API real: continue/transform/handled).
  async function portero(opts: { texto: string; sesionFile: string; source?: string }): Promise<{ accion: "continue" | "transform" | "handled"; texto?: string }> {
    ctx.sesionFile = opts.sesionFile;
    ctx.sesionId = path.basename(opts.sesionFile).replace(/\.jsonl$/, "");
    ctx.montoEsteTurno = false; ctx.pasoPortero = false; ctx.tarea = null; ctx.hashContenido = "";
    ctx.flagCongelado = leeFlag();   // congelado al adquirir (§9)

    // Apagada = transparente: sin candado, sin restore, sin save (§9).
    if (ctx.flagCongelado === "off") {
      asiento({ tipo: "turno", sesion: ctx.sesionId, kv: "off", portero: "transparente" });
      return { accion: "continue" };
    }
    // Mensajes que inyecta otra extensión: no los proceso (evito lazo).
    if (opts.source === "extension") return { accion: "continue" };

    // /tarea <id>: lee el sobre de su buzón y trabaja el payload como prompt del turno.
    // §3: «un solo flujo, igual para tecleo del Capitán y tarea que viene de otro
    // panel». Así que /tarea NO retorna antes: fija el payload y CAE al flujo común
    // (candado, identidad, frescura, cabe-check, montaje). El turno trabaja el payload
    // con la foto de esta sesión montada.
    let textoEfectivo = opts.texto;
    const saleBien = () => (ctx.tarea ? { accion: "transform" as const, texto: textoEfectivo } : { accion: "continue" as const });
    const m = /^\/tarea\s+(\S+)/.exec(opts.texto.trim());
    if (m) {
      const id = m[1];
      // Una cadena reusa id_tarea en cada eslabón (m4 render, m5 ritmo, m6 pulido):
      // el empujón solo teclea /tarea <id_tarea>, así que entre los sobres que casan
      // se toma el pendiente MAS RECIENTE sin acta (el que el empujón acaba de
      // empujar; un wake viejo liberado sin acta queda atrás y no se re-toma); si
      // todos tienen acta, el primero (y el guardián de abajo frena como duplicado).
      const candidatos = leeBuzon(ctx.sesionId).filter((e) => e.id_tarea === id || e.id_mensaje === id);
      const claveDe = (e: any) => String(e.clave_idempotencia || `${e.id_tarea}:${e.id_mensaje}:${e.destino}`);
      const sobre = candidatos.filter((e) => !hayActa(claveDe(e))).pop() || candidatos[0];
      if (!sobre) {
        avisaUnaLinea(`No encontré la tarea ${id} en tu buzón; se queda como la escribiste.`, "warning");
        asiento({ tipo: "tarea", sesion: ctx.sesionId, id, resultado: "no_encontrada" });
        return { accion: "handled" };
      }
      const clave = String(sobre.clave_idempotencia || `${sobre.id_tarea}:${sobre.id_mensaje}:${sobre.destino}`);
      if (hayActa(clave)) {
        avisaUnaLinea(`Esa tarea ya se entregó (acta ${clave}); no se re-trabaja.`);
        asiento({ tipo: "tarea", sesion: ctx.sesionId, id, resultado: "duplicado", clave });
        return { accion: "handled" };
      }
      // Guardián Hueco 1: mismo trabajo (distinta clave) ya completado o en
      // vuelo -> no se re-trabaja; fallido sin acta -> pasa (reintento legitimo).
      const hashC = hashContenido(sobre);
      const estadoPrevio = estadoContenido(hashC);
      if (estadoPrevio) {
        avisaUnaLinea(`Esa tarea ya ${estadoPrevio === "completada" ? "se hizo" : "esta en curso en otro turno"} (mismo contenido); no se re-trabaja.`);
        asiento({ tipo: "tarea", sesion: ctx.sesionId, id, resultado: "duplicado_por_contenido", clave, hash_contenido: hashC, estado_previo: estadoPrevio });
        return { accion: "handled" };
      }
      ctx.hashContenido = hashC;
      ctx.tarea = sobre;
      textoEfectivo = String(sobre.payload || opts.texto);
      asiento({ tipo: "tarea", sesion: ctx.sesionId, id, resultado: "tomada", clave, payload_bytes: String(sobre.payload || "").length, hash_contenido: hashC });
      // cae al flujo común (no retorna aquí)
    }

    // Tarea pendiente sin acta (y este turno no es /tarea): aviso visible (nunca en
    // silencio, §8); el mensaje tecleado manda. Se retoma con /tarea <id> o se devuelve
    // fallo (devolverFallo).
    if (!ctx.tarea) {
      const pendientes = leeBuzon(ctx.sesionId).filter((e) => !e.ts_entrega && !hayActa(String(e.clave_idempotencia || `${e.id_tarea}:${e.id_mensaje}:${e.destino}`)));
      if (pendientes.length > 0) {
        const id = pendientes[0].id_tarea;
        avisaUnaLinea(`Tienes la tarea ${id} pendiente; escríbela con /tarea ${id} para retomarla.`);
        asiento({ tipo: "tarea_pendiente", sesion: ctx.sesionId, id });
      }
    }

    // 1. ¿De quién es esta sesión? Su ficha en el librero (§4). Sin ficha = primer turno frío.
    //    (El modelo se resuelve primero: la ficha sin bin necesita su nombre.)
    ctx.modelo = await modeloMontado();
    const ficha = leeSesiones()[ctx.sesionId];
    const binEsperado = `${ctx.modelo || "modelo"}--${ctx.sesionId}.bin`;
    // Hueco 3: re-ligado automatico y VISIBLE si la ficha trae el bin de otro
    // modelo (nunca pedir el bin ajeno: eso era el 404 que detenia el mensaje).
    let religadoDesde: string | null = null;
    if (ctx.modelo && ficha?.bin && ficha.bin !== binEsperado) {
      religadoDesde = ficha.bin;
      guardaFicha(ctx.sesionId, { ...ficha, bin: binEsperado });
    }
    const binNombre = religadoDesde ? binEsperado : (ficha?.bin || binEsperado);
    ctx.bin = binNombre;
    const pBin = path.join(a.slotsDir, binNombre);
    const pActa = pBin + ".json";

    // 2. Candado: fila si está ocupado, sin robo solemne (§3 paso 3).
    const candado = await tomarCandado();
    if (!candado.ok) {
      avisaUnaLinea(`El slot sigue ocupado (panel ${candado.ocupante}); tu mensaje queda afuera. Vuelve a escribirlo cuando se libere.`, "warning");
      asiento({ tipo: "turno", sesion: ctx.sesionId, portero: "detenido_afuera", motivo: "slot_ocupado", ocupante: candado.ocupante });
      return { accion: "handled" };
    }
    const epoch = tomaSlotRegistro(leeRegistro()?.epoch ?? 0);

    // Sin foto todavía: primer turno. Corre frío y al salir se hace la foto (§1, §6).
    if (!fs.existsSync(pBin)) {
      ctx.pasoPortero = true;
      if (religadoDesde) avisaUnaLinea(`sin_foto, re-ligado a ${binNombre} (antes ${religadoDesde}); corro frio y al salir hago foto nueva.`);
      asiento({ tipo: "restore", sesion: ctx.sesionId, resultado: "omitido", motivo: religadoDesde ? "sin_foto_religado_modelo" : "sin_foto_aun", ...(religadoDesde ? { bin_anterior: religadoDesde } : {}), epoch });
      return saleBien();
    }

    // 3. Identidad: ¿la foto es de esta sesión? (§4) Acta dice sesión; si no, el nombre.
    const acta = leeJson<any>(pActa, {});
    const esMia = (acta.sesion && acta.sesion === ctx.sesionFile) || binNombre.includes(ctx.sesionId);
    if (!esMia) {
      liberaCandado(); sueltaSlotRegistro();
      avisaUnaLinea("Esa foto no es de esta sesión. No se manda. ¿Restaura la correcta o lo dejamos así?", "warning");
      asiento({ tipo: "turno", sesion: ctx.sesionId, portero: "detenido_afuera", motivo: "foto_de_otro", epoch });
      return { accion: "handled" };
    }

    // 3b. Huella (Hueco 3): si la ficha trae bytes/header, deben calzar con el
    //     bin presente; si no calza, frio + re-ligado visible (jamas detener).
    if (ficha?.bin_header_sha || ficha?.bin_bytes) {
      const huella = huellaBin(pBin);
      const calza = huella.ok && (!ficha.bin_bytes || ficha.bin_bytes === huella.bytes) && (!ficha.bin_header_sha || ficha.bin_header_sha === huella.header_sha);
      if (!calza) {
        ctx.pasoPortero = true;
        avisaUnaLinea(`sin_foto, re-ligado a ${binNombre} (la huella del bin no calza con la ficha); corro frio y al salir hago foto nueva.`);
        asiento({ tipo: "restore", sesion: ctx.sesionId, resultado: "omitido", motivo: "huella_no_calza", bin: binNombre, bytes_ficha: ficha.bin_bytes ?? null, bytes_reales: huella.bytes, epoch });
        return saleBien();
      }
    }

    // 4. Frescura por compactación (§5): la foto sirve solo si su marca casa con la
    //    última compactación de la sesión. Si no: NO se monta, se corre con la sesión
    //    compactada y al salir se hace foto nueva (§5 y §10: «corre con sesión
    //    compactada»). No es «detener afuera»: estorbar la compactación violaría §2.
    const compActual = compactacionIdDe(ctx.sesionFile);
    const marcaFoto = ficha?.bin_compactacion_id || acta.compactacion_id || "comp-000";
    if (marcaFoto !== compActual) {
      ctx.pasoPortero = true;   // corre frío con la sesión compactada; al salir, foto nueva
      avisaUnaLinea(`Tu foto quedó antes del resumen (${marcaFoto} ≠ ${compActual}); sigo con la sesión compactada y al salir hago foto nueva.`);
      asiento({ tipo: "restore", sesion: ctx.sesionId, resultado: "omitido", motivo: "bin_stale_por_compactacion", marca_foto: marcaFoto, comp_actual: compActual, epoch });
      return saleBien();
    }

    // 5. Cabe-check (§7): MemAvailable - piso - tamaño bin > margen. Antes de POST.
    const tamMib = Math.floor(fs.statSync(pBin).size / 1024 / 1024);
    const mem = memAvailableMib();
    const resto = mem - PISO_MIB - tamMib;
    if (resto <= MARGEN_MIB) {
      liberaCandado(); sueltaSlotRegistro();
      const faltan = MARGEN_MIB - resto;
      avisaUnaLinea(`Faltan ${faltan} megas (MemAvailable ${mem}, bin ${tamMib}, piso ${PISO_MIB}, margen ${MARGEN_MIB}). ¿Compacto tu sesión, espero a que se libere memoria, o lo mando frío sabiendo que va a releer?`, "warning");
      asiento({ tipo: "restore", sesion: ctx.sesionId, resultado: "omitido", motivo: "restore_omitido_por_RAM", memAvailableMib: mem, tamanoBinMib: tamMib, resto, faltan });
      return { accion: "handled" };
    }

    // 6. Montar (POST con basename; verificación n_restored == n_saved del acta).
    try {
      const res = await motor("restore", path.basename(pBin));
      const n = Number(res.n_restored ?? 0);
      const nSaved = Number(acta.n_saved || 0);
      if (res.error || n < 1 || (nSaved > 0 && n !== nSaved)) {
        liberaCandado(); sueltaSlotRegistro();
        avisaUnaLinea(`La foto no montó (n=${n}, esperado ${nSaved}); tu mensaje queda afuera. Escríbelo de nuevo y se rehace.`, "warning");
        asiento({ tipo: "restore", sesion: ctx.sesionId, resultado: "fallido", motivo: "n_restored_no_casa", n_restored: n, n_saved_acta: nSaved, epoch });
        return { accion: "handled" };
      }
      ctx.montoEsteTurno = true; ctx.pasoPortero = true;
      const r = leeRegistro();
      if (r) guardaRegistro({ ...r, bin_id: acta.bin_id || "" });
      asiento({ tipo: "restore", sesion: ctx.sesionId, resultado: "montado", n_restored: n, bin: binNombre, epoch });
      return saleBien();
    } catch (e: any) {
      if (e?.httpStatus === 400) {
        // El motor rechazo el bin (invalido o de otro formato): frio + re-ligado
        // visible, jamas detener el mensaje por un bin que no calza.
        ctx.pasoPortero = true;
        avisaUnaLinea(`sin_foto, re-ligado a ${binNombre} (el motor rechazo el bin, HTTP 400); corro frio y al salir hago foto nueva.`);
        asiento({ tipo: "restore", sesion: ctx.sesionId, resultado: "omitido", motivo: "motor_rechazo_bin", bin: binNombre, epoch });
        return saleBien();
      }
      liberaCandado(); sueltaSlotRegistro();
      avisaUnaLinea(`El motor no respondió al montar (${String(e).slice(0, 80)}); tu mensaje queda afuera.`, "warning");
      asiento({ tipo: "restore", sesion: ctx.sesionId, resultado: "fallido", motivo: String(e), epoch });
      return { accion: "handled" };
    }
  }

  // Cuidado de la basura (doctrina del Capitán): cero respaldos. Tras un guardado
  // exitoso se borran TODOS los .viejo-* de esta sesión (barre los legacy que dejó
  // el apartado viejo); el bin vivo — nombre fijo anclado a la sesión — jamás se
  // toca aquí: el motor ya lo escribió encima en el mismo lugar.
  function purgaViejos(binNombre: string) {
    try {
      const prefijo = `${binNombre}.viejo-`;
      const viejos = fs.readdirSync(a.slotsDir).filter((f) => f.startsWith(prefijo) && !f.endsWith(".json"));
      if (viejos.length === 0) return;
      for (const f of viejos) {
        fs.unlinkSync(path.join(a.slotsDir, f));
        try { fs.unlinkSync(path.join(a.slotsDir, f + ".json")); } catch {}
      }
      asiento({ tipo: "purga_viejo", sesion: ctx.sesionId, borrados: viejos.length, nombres: viejos });
    } catch (e) {
      asiento({ tipo: "purga_viejo", sesion: ctx.sesionId, resultado: "fallido", motivo: String(e).slice(0, 80) });
    }
  }

  // ============ AL SALIR (§3): guardar, liberar, entregar ============
  // Decisión documentada de CUÁNDO se guarda: solo si el portero dejó pasar el
  // mensaje bajo ESTA sesión (montoEsteTurno o pasoPortero). Porqué: si no monté,
  // el slot trae la foto de otra sesión o el mensaje quedó afuera; guardar ahí
  // pisaría la foto ajena con mi contexto — la contaminación que §1 prohíbe.
  async function alSalir(): Promise<void> {
    try {
      if (ctx.flagCongelado === "off") return;   // apagada = transparente, sin save
      if (!ctx.pasoPortero) { liberaCandado(); sueltaSlotRegistro(); return; } // mensaje afuera: liberar siempre (inputs encolados pueden resetear pasoPortero a mitad de turno)
      const marca = leeRegistro();
      if (marca && marca.dueno && marca.dueno !== ctx.sesionId) {
        asiento({ tipo: "save", sesion: ctx.sesionId, resultado: "omitido", motivo: "dueno_cambio_durante_turno" });
        liberaCandado(); // mi latido/candado propio sí se suelta; el slot ajeno no se toca
        return;   // la marca de dueño: el slot ya es de otro; mi foto queda pendiente de rehacer (§6)
      }
      if (!ctx.bin) { liberaCandado(); sueltaSlotRegistro(); return; }
      const pBin = path.join(a.slotsDir, ctx.bin);
      const pActa = pBin + ".json";
      // Doctrina del Capitán: la foto se queda en su lugar, con su nombre fijo
      // anclado a la sesión, y el guardado la escribe encima. Nada de apartarla
      // con nombre de fecha: un respaldo de un bin desechable es basura, y si
      // el guardado sale mal la sesión rehace la foto desde su .jsonl.
      const compActual = compactacionIdDe(ctx.sesionFile);
      // Guardar (POST con basename).
      try {
        const res = await motor("save", path.basename(pBin));
        const n = Number(res.n_saved ?? 0);
        if (res.error || n < 1) {
          // §6: «si una guardada no se pudo hacer, la conversación no se detiene ni
          // se contamina. El bin queda pendiente de rehacer en el siguiente movimiento.»
          asiento({ tipo: "save", sesion: ctx.sesionId, resultado: "fallido", motivo: "post_no_confirmado", n_saved: n });
          avisaUnaLinea("No pude guardar tu foto; la conversación sigue y la foto se rehace sola al siguiente turno.");
          return;
        }
        const acta = { n_saved: n, modelo: ctx.modelo, saved_at: new Date().toISOString(), sesion: ctx.sesionFile, compaction_id: compActual, bin: ctx.bin };
        escribeAtomico(pActa, JSON.stringify(acta, null, 2) + "\n");
        // Librero actualizado (§4/§5): la foto nueva nace con la marca de ahora.
        const huella = huellaBin(pBin);
        guardaFicha(ctx.sesionId, { bin: ctx.bin, bin_compactacion_id: compActual, ultima_compactacion_id: compActual, modelo: ctx.modelo || undefined, bin_bytes: huella.ok ? huella.bytes : undefined, bin_tokens: n, bin_header_sha: huella.ok ? huella.header_sha : undefined });
        const r = leeRegistro();
        if (r && (!r.dueno || r.dueno === ctx.sesionId)) guardaRegistro({ ...r, dueno: "", pid: 0, estado: "libre", bin_id: "" });
        asiento({ tipo: "save", sesion: ctx.sesionId, resultado: "guardado", n_saved: n, bin: ctx.bin, compaction_id: compActual });
        purgaViejos(ctx.bin); // basura fuera solo tras guardar bien; si el save falló no se llega aquí
        // Entrega de tarea (§8): acta ANTES de entregar; idempotencia por clave.
        if (ctx.tarea) {
          const t = ctx.tarea;
          const clave = String(t.clave_idempotencia || `${t.id_tarea}:${t.id_mensaje}:${t.destino}`);
          if (!hayActa(clave)) {
            const resultado = ultimoTextoAsistente(ctx.sesionFile);
            // Dictamen Meta bordes (2026-12-11): dos campos separados.
            // guardado_ok lo pone la extensión (este bloque solo corre con SAVE bueno).
            // tarea_ok lo pone el agente con su marca de cierre; la extensión solo la
            // copia, no interpreta el texto. Sin marca = null (sin señal), nunca true.
            // `ok` queda como alias histórico de guardado_ok (no es veredicto de tarea).
            const lineasRes = String(resultado).split("\n").map((l) => l.trim()).filter(Boolean);
            const ultimaLinea = lineasRes.length ? lineasRes[lineasRes.length - 1] : "";
            const tareaOk = ultimaLinea === "TAREA: OK" ? true : ultimaLinea === "TAREA: FALLO" ? false : null;
            // Wake durable (dictamen Meta 2026-12-12): cierre_cadena=true solo si
            // este turno cierra SIN depositar siguiente (el empujón no reabre eso).
            const sig = t.siguiente_sobre;
            const claveSigPre = sig && sig.destino ? String(sig.clave_idempotencia || `${sig.id_tarea}:${sig.id_mensaje}:${sig.destino}`) : "";
            const saltoSigPre = (Number.isFinite(Number(sig?.salto)) ? Number(sig.salto) : 1) + 1;
            const depositaSig = !!(sig && sig.destino && !hayActa(claveSigPre) && saltoSigPre <= 12);
            escribeActa(clave, { id_tarea: t.id_tarea, id_mensaje: t.id_mensaje, de: ctx.sesionId, para: t.regreso_a, resultado, guardado_ok: true, tarea_ok: tareaOk, ok: true, cierre_cadena: !depositaSig, hash_contenido: ctx.hashContenido || undefined });
            entregaA(String(t.regreso_a || ""), { id_tarea: t.id_tarea, id_mensaje: t.id_mensaje, origen: ctx.sesionId, destino: t.regreso_a, tipo: "resultado", resultado, guardado_ok: true, tarea_ok: tareaOk, ok: true });
            asiento({ tipo: "entrega", sesion: ctx.sesionId, clave, regreso_a: t.regreso_a, resultado_bytes: resultado.length });
            // Forwarding por código (ruta sin chofer): si el sobre trae el siguiente
            // ya armado (`siguiente_sobre`), la extensión lo deposita en el buzón
            // destino. Ningún agente teclea comandos de depósito; si el siguiente
            // ya tiene acta, no se duplica el sobre.
            if (sig && sig.destino) {
              const destId = path.basename(String(sig.destino)).replace(/\.jsonl$/, "");
              const claveSig = claveSigPre;
              if (hayActa(claveSig)) {
                asiento({ tipo: "reenvio", sesion: ctx.sesionId, resultado: "duplicado_omitido", clave: claveSig });
              } else if ((Number.isFinite(Number(sig.salto)) ? Number(sig.salto) : 1) + 1 > 12) {
                // Tope de saltos por cadena (dictamen Meta): contador, no esquema.
                // Clave repetida ya frena arriba; esto frena el ciclo con claves nuevas.
                const saltoSig = saltoSigPre;
                escribeActa(`${claveSig}:frenado`, { clave: claveSig, frenado_por_tope: true, salto: saltoSig, tope: 12, de: ctx.sesionId, para: sig.destino });
                asiento({ tipo: "reenvio", sesion: ctx.sesionId, resultado: "frenado_por_tope", clave: claveSig, salto: saltoSig });
              } else {
                const saltoSig = saltoSigPre;
                fs.mkdirSync(pInbox, { recursive: true });
                fs.appendFileSync(inboxDe(destId), JSON.stringify({ ...sig, salto: saltoSig, ts: now() }) + "\n");
                asiento({ tipo: "reenvio", sesion: ctx.sesionId, clave: claveSig, destino: sig.destino, salto: saltoSig });
              }
            }
          } else {
            asiento({ tipo: "entrega", sesion: ctx.sesionId, resultado: "duplicado_ignorado", clave });
          }
          ctx.tarea = null;
        }
      } catch (e) {
        asiento({ tipo: "save", sesion: ctx.sesionId, resultado: "fallido", motivo: String(e) });
      } finally {
        liberaCandado();
        sueltaSlotRegistro();
        ctx.montoEsteTurno = false; ctx.pasoPortero = false;
      }
    } catch { /* §7: nada cae en silencio ante el usuario; esto es el último red de seguridad */ }
  }

  // ============ COMPACTACIÓN (§5): Pi hace su chamba, nosotros no estorbamos ============
  // Solo me doy cuenta: actualizo la marca última en el librero. La foto vieja ya
  // no casará (marca != última) y el portero la dejará fuera; al salir se hace nueva.
  function alCompactar(opts: { sesionFile: string }) {
    try {
      const sesionId = path.basename(opts.sesionFile).replace(/\.jsonl$/, "");
      const comp = compactacionIdDe(opts.sesionFile);
      const s = leeSesiones();
      const ficha = s[sesionId] || { bin: `${ctx.modelo || "modelo"}--${sesionId}.bin`, bin_compactacion_id: "comp-000" };
      s[sesionId] = { ...ficha, ultima_compactacion_id: comp };
      escribeAtomico(pSesiones, JSON.stringify(s, null, 2) + "\n");
      asiento({ tipo: "compactacion", sesion: sesionId, ultima_compactacion_id: comp, foto_vieja: ficha.bin_compactacion_id });
    } catch {}
  }

  // ---------- Devolver fallo (§8: «el origen devuelve fallo a regreso_a con motivo») ----------
  function devolverFallo(sobre: any, motivo: string) {
    const clave = String(sobre.clave_idempotencia || `${sobre.id_tarea}:${sobre.id_mensaje}:${sobre.destino}`);
    if (hayActa(clave)) { asiento({ tipo: "entrega", resultado: "duplicado_ignorado", clave }); return; }
    escribeActa(clave, { id_tarea: sobre.id_tarea, id_mensaje: sobre.id_mensaje, de: sobre.destino, para: sobre.regreso_a, ok: false, motivo, hash_contenido: hashContenido(sobre) });
    entregaA(String(sobre.regreso_a || ""), { id_tarea: sobre.id_tarea, id_mensaje: sobre.id_mensaje, origen: sobre.destino, destino: sobre.regreso_a, tipo: "fallo", motivo, ok: false });
    asiento({ tipo: "fallo_devuelto", clave, regreso_a: sobre.regreso_a, motivo });
  }

  // ---------- Estado visible (§9) ----------
  function kvEstado() {
    const r = leeRegistro();
    const slot = r?.estado === "ocupado" ? `ocupado (panel ${r.dueno || r.pid})` : "libre";
    return `KV: ${ctx.flagCongelado === "off" ? "apagado" : "encendido"} | sesión: ${ctx.sesionId || "(ninguna)"} | bin: ${ctx.bin || "(ninguno)"} | slot: ${slot} | epoch: ${r?.epoch ?? 0}`;
  }

  return { portero, alSalir, alCompactar, kvSet, kvEstado, devolverFallo, leeRegistro, leeSesiones, compactacionIdDe, hayActa, __ctx: ctx };
}

// ---------- Envoltura real de Pi ----------
export default function kvAutoV4(pi: any, ambitoInyectado?: AmbitoV4): void {
  // S35 (avisos visibles en el pane): la ui del último evento lleva el aviso
  // a pantalla — notify temporal + setStatus en el pie. Los avisos INFO se
  // esfuman solos al ttl (default 30 s) si nadie los reemplaza: una nota
  // vieja en el pie se lee como pendiente/error aunque ya esté saldada.
  // warning/error persisten hasta el siguiente aviso (esos sí se miran).
  // Decoración de ventana: no entra a la conversación ni al bin.
  let uiActual: any = null;
  let avisoTimer: any = null;
  const capturaUi = (ctx: any) => { if (ctx?.ui) uiActual = ctx.ui; };
  const AVISO_TTL_MS = (ambitoInyectado as any)?.avisoEfimeroMs ?? 30_000;
  const nucleo = crearNucleoV4({
    ...(ambitoInyectado ?? ambitoRealV4()),
    notify: (m: string, nivel = "info") => {
      try { pi.events?.emit?.("kv", m); } catch {}
      try { uiActual?.notify?.(m, nivel === "warning" || nivel === "error" ? nivel : "info"); } catch {}
      try { uiActual?.setStatus?.("kv", m); } catch {}
      if (avisoTimer) { clearTimeout(avisoTimer); avisoTimer = null; }
      if (nivel === "info" && AVISO_TTL_MS > 0) {
        avisoTimer = setTimeout(() => {
          avisoTimer = null;
          try { uiActual?.setStatus?.("kv", undefined); } catch {}
        }, AVISO_TTL_MS);
        avisoTimer.unref?.();
      }
    },
  });
  const sessFile = (ctx: any) => String(ctx?.sessionManager?.getSessionFile?.() ?? ctx?.sessionManager?.sessionFile ?? "");

  // PORTERO (§3): antes de que el mensaje entre. `input` es la API real que puede
  // transformar (payload de /tarea) o detener afuera (handled). before_agent_start
  // es notificación pura (docs: «Return values are ignored»), no sirve para detener.
  pi.on("input", async (event: any, ctx: any) => {
    capturaUi(ctx);
    const sf = sessFile(ctx);
    if (!sf) return { action: "continue" };
    try {
      const r = await nucleo.portero({ texto: String(event.text || ""), sesionFile: sf, source: event.source });
      if (r.accion === "transform") return { action: "transform", text: r.texto };
      if (r.accion === "handled") return { action: "handled" };
    } catch { /* sin silencio ante el usuario; pero tampoco rojo: el turno sigue frío */ }
    return { action: "continue" };
  });

  pi.on("agent_settled", async (_event: any, ctx: any) => { capturaUi(ctx); try { await nucleo.alSalir(); } catch {} });

  pi.on("session_compact", (_event: any, ctx: any) => {
    capturaUi(ctx);
    const sf = sessFile(ctx);
    if (sf) { try { nucleo.alCompactar({ sesionFile: sf }); } catch {} }
  });

  // Toggle visible (§9), con acuse de una línea. Default al instalar: encendida.
  pi.registerCommand("kv", {
    description: "kv on | off | estado — la foto de memoria de tu sesión",
    handler: async (args: string, ctx: any) => {
      capturaUi(ctx);
      const p = String(args || "").trim().toLowerCase();
      if (p === "on") { nucleo.kvSet(true); ctx?.ui?.notify?.("KV encendido. Tu bin se montará al hablar.", "info"); return; }
      if (p === "off") { nucleo.kvSet(false); ctx?.ui?.notify?.("KV apagado. Pi pelón, sin tocar disco.", "info"); return; }
      ctx?.ui?.notify?.(nucleo.kvEstado(), "info");
    },
  });
}
