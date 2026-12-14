#!/usr/bin/env node
// empujon.mjs — V4 ordenado (P720, corrección del Capitán 2026-12-10).
//
// El mensajero: mira .swarm/inbox/*.jsonl y empuja UNA tarea a la vez, en orden.
// Solo teclea "/tarea <id>" + Enter en el pane destino. No decide, no guarda,
// no restaura, no escribe actas. La extensión hace todo lo demás (§8 v4).
//
// Orden (sin pisarse):
//  - Un solo vuelo a la vez en todo el sistema: no empuja otra hasta que la
//    anterior tiene acta en entregados/ (o vence 240 s y se libera asentando).
//  - Por inbox se procesa la PRIMERA línea pendiente (orden del archivo).
//  - Antes de empujar exige: sin acta previa para la clave, pane destino libre
//    (sin Working/Thinking/Compacting en su captura) y slot libre en el
//    registro (dueno vacío y estado != ocupado). Si algo está ocupado, la
//    línea NO se consume: se reintenta en la siguiente vuelta.
//  - Si no hay pane mapeado o la llave ya tiene acta, esa línea se consume
//    sin empujar (ya entregada o indirigible), para no atorarse ahí.
//
// La primera vez que ve un archivo lo toma como base (no empuja backlog):
// los buzones de prueba se pre-crean vacíos antes de arrancarlo.
//
// Uso CLI: node empujon.mjs [--casa <dir padre de .swarm>] [--segundos N] [--una-vez] [--seco]

import * as fs from "node:fs";
import * as path from "node:path";
import { execFileSync } from "node:child_process";

const VUELO_MAX_MS_DEF = 240_000;

export function crearEmpujon(opciones) {
  const CASA = path.join(opciones.casa, ".swarm");
  const pInbox = path.join(CASA, "inbox");
  const pPanes = path.join(CASA, "panes.json");
  const pEntregados = path.join(CASA, "entregados");
  const pRegistro = path.join(CASA, "slot-dueno.json");
  const pCursor = path.join(CASA, "empujon-cursor.json"); // cursor durable de actas procesadas (vía B)
  const vistos = new Map(); // archivo -> lineas ya consumidas (empujadas o cerradas)
  const pushes = [];
  let enCurso = null; // {clave, pane, desde}

  function leePanes() { try { return JSON.parse(fs.readFileSync(pPanes, "utf8")); } catch { return {}; } }
  function resolvePane(panes, destino) {
    if (!destino) return null;
    if (panes[destino]) return panes[destino];
    if (panes[`${destino}.jsonl`]) return panes[`${destino}.jsonl`];
    const norm = (k) => path.basename(String(k)).replace(/\.jsonl$/, "");
    const k = Object.keys(panes).find((kk) => norm(kk) === norm(destino));
    return k ? panes[k] : null;
  }
  function hayActa(clave) { try { return fs.existsSync(path.join(pEntregados, `${clave}.json`)); } catch { return false; } }
  // Wake-on-acta para la batuta (dictamen diseño 2026-12-12): solo si se declara
  // --batuta <sesion>. Al caer el resultado de un frente en el buzón de la batuta,
  // el empujón sintetiza UN recordatorio-tarea idempotente (clave wake:...) para
  // despertarla en su siguiente turno; el resto de resultados se omite como hoy.
  const BATUTA = opciones.batuta ? path.basename(String(opciones.batuta)).replace(/\.jsonl$/, "") : null;
  function esBatuta(destino) { return !!BATUTA && path.basename(String(destino || "")).replace(/\.jsonl$/, "") === BATUTA; }
  function yaHayWake(pBatuta, wakeClave) {
    try { return fs.readFileSync(pBatuta, "utf8").split("\n").filter(Boolean).some((l) => { try { return JSON.parse(l).clave_idempotencia === wakeClave; } catch { return false; } }); } catch { return false; }
  }
  const VUELO_MAX_MS = opciones.vueloMaxMs ?? VUELO_MAX_MS_DEF;
  const empujadas = new Map(); // clave -> {idTarea, idMensaje} de vuelos que ESTA instancia empujó
  const wakesEmitidos = new Set();
  function sintetizaWake(clave, metaReg) {
    if (!BATUTA || clave.startsWith("wake:")) return false; // un wake nunca despierta otro wake
    const wakeClave = `wake:${clave}`;
    if (wakesEmitidos.has(clave) || hayActa(wakeClave)) return false;
    const pB = path.join(pInbox, `${BATUTA}.jsonl`);
    if (yaHayWake(pB, wakeClave)) { wakesEmitidos.add(clave); return false; }
    let lineasB = [];
    try { lineasB = fs.readFileSync(pB, "utf8").split("\n").filter(Boolean); } catch {}
    const vistosB = vistos.get(pB) ?? lineasB.length;
    if (lineasB.length > vistosB) { console.log(`OMITE wake ${clave} (batuta ya tiene pendiente)`); return false; }
    const rec = { id_tarea: `wake-${metaReg.idTarea}`, id_mensaje: metaReg.idMensaje, origen: "empujon", destino: BATUTA, regreso_a: BATUTA, tipo: "recordatorio", clave_idempotencia: wakeClave, payload: `wake:${clave}`, ts: Date.now() };
    try { fs.appendFileSync(pB, JSON.stringify(rec) + "\n"); } catch { return false; }
    if (!vistos.has(pB)) vistos.set(pB, lineasB.length); // recién reiniciado: la línea del wake no es backlog, es nueva
    wakesEmitidos.add(clave);
    console.log(`DESPIERTA ${BATUTA} ${clave} -> wake-${metaReg.idTarea}`);
    return true;
  }
  // Vía durable (B, dictamen Meta 2026-12-12): el wake se deriva de las ACTAS
  // en entregados/ (fuente primaria append-only), no del registro en memoria
  // de empujadas. Cubre reinicio del empujón y dispatch manual del operador.
  // Cursor durable: última acta procesada; sin cursor se siembra al final
  // (no se reprocesa historial). Candidata: acta de un frente (de != batuta)
  // cuya devolución es a la batuta o a sí mismo, sin cierre, sin wake previo.
  function guardaCursor(nombre) {
    try { fs.writeFileSync(pCursor + ".tmp", JSON.stringify({ ultima_acta_procesada: nombre, ts: Date.now() }, null, 2) + "\n"); fs.renameSync(pCursor + ".tmp", pCursor); } catch {}
  }
  function procesaActasNuevas() {
    let archivos = [];
    try {
      archivos = fs.readdirSync(pEntregados).filter((f) => f.endsWith(".json"))
        .map((f) => ({ f, m: fs.statSync(path.join(pEntregados, f)).mtimeMs }))
        .sort((x, y) => x.m - y.m || x.f.localeCompare(y.f)).map((x) => x.f);
    } catch { return; }
    let cursor = undefined;
    try { cursor = JSON.parse(fs.readFileSync(pCursor, "utf8")).ultima_acta_procesada ?? null; } catch {}
    if (cursor === undefined) {
      guardaCursor(archivos.length ? archivos[archivos.length - 1] : null);
      return;
    }
    let desde = 0;
    if (cursor) { const i = archivos.indexOf(cursor); desde = i >= 0 ? i + 1 : 0; }
    for (const f of archivos.slice(desde)) {
      const avanzar = () => guardaCursor(f);
      const clave = f.replace(/\.json$/, "");
      if (clave.startsWith("wake:")) { avanzar(); continue; }
      let acta = null;
      try { acta = JSON.parse(fs.readFileSync(path.join(pEntregados, f), "utf8")); } catch {}
      if (!acta) { avanzar(); continue; }
      // cierre_cadena NO frena: en esta casa la continuación va por wake a la
      // batuta (ella deposita el siguiente al leer el resultado), no solo por
      // forwarding del frente. Cierre real = frenado_por_tope (o acta de la propia batuta, abajo).
      if (acta.frenado_por_tope === true) { console.log(`OMITE cierre ${clave} (cadena cerrada)`); avanzar(); continue; }
      const norm = (x) => path.basename(String(x || "")).replace(/\.jsonl$/, "");
      const deN = norm(acta.de), paraN = norm(acta.para);
      if (deN === BATUTA) { avanzar(); continue; } // acta de la propia batuta: no se multi-despierta
      if (paraN !== BATUTA && paraN !== deN) { avanzar(); continue; } // destino ajeno: anti-eco
      const wakeClave = `wake:${clave}`;
      if (hayActa(wakeClave) || yaHayWake(path.join(pInbox, `${BATUTA}.jsonl`), wakeClave) || wakesEmitidos.has(clave)) { avanzar(); continue; }
      const meta = { idTarea: acta.id_tarea || clave.split(":")[0], idMensaje: acta.id_mensaje || clave.split(":")[1] || "m1" };
      if (sintetizaWake(clave, meta)) { avanzar(); continue; }
      return; // batuta con pendiente sin consumir o fallo de append: reintentar la siguiente vuelta sin avanzar
    }
  }
  function slotLibre() {
    try {
      const r = JSON.parse(fs.readFileSync(pRegistro, "utf8"));
      return !r.dueno && r.estado !== "ocupado";
    } catch { return true; }
  }
  function paneOcupado(pane) {
    if (opciones.enviar) return false; // en el arnés, el stub decide sin tmux
    try {
      const out = execFileSync("tmux", ["capture-pane", "-t", pane, "-p"], { encoding: "utf8" });
      // Solo el pie visible (spinner/input): el transcript puede mencionar
      // Working/Thinking al dictaminar sobre este mismo detector (falso positivo).
      const pie = out.split("\n").slice(-8).join("\n");
      return /\bWorking\b|\bThinking\b|\bCompacting\b/.test(pie);
    } catch { return true; } // sin captura no se empuja a ciegas
  }
  function empuja(pane, id) {
    pushes.push({ pane, id });
    if (opciones.enviar) { opciones.enviar(pane, id); return; }
    if (opciones.seco) { console.log(`PUSH ${pane} /tarea ${id}`); return; }
    try { execFileSync("tmux", ["send-keys", "-t", pane, `/tarea ${id}`, "Enter"], { stdio: "ignore" }); console.log(`PUSH ${pane} /tarea ${id}`); }
    catch (e) { console.log(`PUSH_FALLIDO ${pane} /tarea ${id}: ${String(e).slice(0, 80)}`); }
  }

  function sembrarVistos() {
    // Siembra la base de TODOS los buzones al arrancar, antes de la primera
    // vuelta: sin esto, una linea depositada mientras un vuelo esta en curso
    // (la vuelta retorna tras empujar y no escanea el resto de archivos) se
    // toma como base al liberar y nunca se empuja.
    try {
      for (const f of fs.readdirSync(pInbox).filter((x) => x.endsWith(".jsonl")).sort()) {
        const pp = path.join(pInbox, f);
        try { vistos.set(pp, fs.readFileSync(pp, "utf8").split("\n").filter(Boolean).length); } catch {}
      }
    } catch {}
  }

  function unaVuelta() {
    if (enCurso) {
      if (hayActa(enCurso.clave)) { console.log(`LIBERA ${enCurso.clave} (acta puesta)`); enCurso = null; }
      else if (Date.now() - enCurso.desde > VUELO_MAX_MS) { console.log(`LIBERA ${enCurso.clave} (vencido sin acta; queda pendiente registrada)`); enCurso = null; }
      else return; // un solo vuelo a la vez
    }
    if (BATUTA) procesaActasNuevas();
    const panes = leePanes();
    let archivos = [];
    try { archivos = fs.readdirSync(pInbox).filter((f) => f.endsWith(".jsonl")).sort(); } catch { return; }
    for (const f of archivos) {
      const p = path.join(pInbox, f);
      let lineas;
      try { lineas = fs.readFileSync(p, "utf8").split("\n").filter(Boolean); } catch { continue; }
      const prev = vistos.get(p);
      if (prev === undefined) { vistos.set(p, lineas.length); continue; } // base: no empuja backlog
      if (lineas.length <= prev) continue;
      let sobre; try { sobre = JSON.parse(lineas[prev]); } catch {
        // Línea a medio escribir: si es la última y el archivo es reciente, no consumir (reintentar).
        let reciente = false;
        try { reciente = Date.now() - fs.statSync(p).mtimeMs < 2000; } catch {}
        if (prev === lineas.length - 1 && reciente) return;
        console.log(`LINEA INVALIDA ${p} #${prev + 1} (consumida sin empujar)`);
        vistos.set(p, prev + 1); continue;
      }
      if (sobre.tipo === "resultado") { vistos.set(p, prev + 1); console.log(`OMITE resultado ${sobre.id_tarea}:${sobre.id_mensaje} (sin despertar)`); continue; }
      const id = sobre.id_tarea, destino = sobre.destino;
      const clave = String(sobre.clave_idempotencia || `${sobre.id_tarea}:${sobre.id_mensaje}:${destino}`);
      if (!id || !destino || hayActa(clave) || !resolvePane(panes, destino)) { vistos.set(p, prev + 1); continue; }
      if (!slotLibre()) { console.log(`ESPERA slot ocupado para ${clave}`); return; }
      const pane = resolvePane(panes, destino);
      if (paneOcupado(pane)) { console.log(`ESPERA pane ocupado ${pane} para ${clave}`); return; }
      empuja(pane, id);
      vistos.set(p, prev + 1);
      enCurso = { clave, pane, desde: Date.now() };
      if (!clave.startsWith("wake:")) empujadas.set(clave, { idTarea: id, idMensaje: sobre.id_mensaje });
      console.log(`VUELA ${clave} -> ${pane}`);
      return; // un solo empuje por vuelta
    }
  }
  return { unaVuelta, pushes, sembrarVistos, get enCurso() { return enCurso; } };
}

// ---------- Envoltura CLI ----------
const esDirecto = process.argv[1] && process.argv[1].endsWith("empujon.mjs");
if (esDirecto) {
  const arg = (name, defecto) => { const i = process.argv.indexOf(name); return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : defecto; };
  const CASA = arg("--casa", process.cwd());
  const SEG = Number(arg("--segundos", "3"));
  const UNA_VEZ = process.argv.includes("--una-vez");
  const SECO = process.argv.includes("--seco");
  const BATUTA_ARG = arg("--batuta", "");
  const { unaVuelta, sembrarVistos } = crearEmpujon({ casa: CASA, seco: SECO, batuta: BATUTA_ARG || undefined });
  sembrarVistos();
  console.log(`empujón v4 ordenado arrancado: casa=${CASA} seg=${SEG}${BATUTA_ARG ? ` batuta=${BATUTA_ARG}` : ""}${UNA_VEZ ? " una-vuelta" : ""}${SECO ? " SECO" : ""}`);
  unaVuelta();
  if (UNA_VEZ) process.exit(0);
  setInterval(unaVuelta, SEG * 1000);
}
