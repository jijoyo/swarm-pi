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
//    v1 msg32 (dictamen Meta 2026-12-14): NINGUNA rama consume en silencio.
//    Falta de destino se auto-repara desde el nombre del buzón (mecánico);
//    id/payload/regreso jamás se adivinan: línea irreparable se loguea y se
//    DEVUELVE al emisor (batuta) como tarea encolada, un intento por clave.
//    Candado singleton: una segunda instancia sobre la misma casa no arranca.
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
  const pLockEmpujon = path.join(CASA, "empujon.lock"); // singleton por casa (msg32): dos mensajeros, un cursor = corrupción
  const pEstado = path.join(CASA, "empujon-estado.json"); // A+: estado durable del mensajero (un solo escritor)
  function pidVivoL(pid) { if (!pid || pid <= 0) return false; try { process.kill(pid, 0); return true; } catch { return false; } }
  function tomaLockSingleton() {
    for (let intento = 0; intento < 2; intento++) {
      try {
        const fd = fs.openSync(pLockEmpujon, "wx");
        try { fs.writeFileSync(fd, `${process.pid}:${Date.now()}\n`); } finally { fs.closeSync(fd); }
        return true;
      } catch (e) {
        if (e.code !== "EEXIST") throw e;
        let pidOld = 0;
        try { pidOld = Number(String(fs.readFileSync(pLockEmpujon, "utf8")).trim().split(":")[0]); } catch {}
        if (pidOld && pidOld !== process.pid && pidVivoL(pidOld)) {
          console.log(`LOCK ocupado pid ${pidOld}: ya hay mensajero residente en esta casa, no arranco (pid ${process.pid})`);
          return false;
        }
        try { fs.unlinkSync(pLockEmpujon); } catch {} // cadáver: se toma
      }
    }
    return false;
  }
  function liberaLockSingleton() {
    try {
      const raw = String(fs.readFileSync(pLockEmpujon, "utf8")).trim();
      if (Number(raw.split(":")[0]) === process.pid) fs.unlinkSync(pLockEmpujon);
    } catch {}
  }
  const lockOk = tomaLockSingleton();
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
  // Wake sin acta: el recordatorio no deja acta al consumirse; liberarlo en cuanto
  // el pane receptor este ocioso y el slot libre (con edad minima de guarda),
  // en vez de quemar el timeout completo de vuelo (240 s) bloqueando la fila.
  const WAKE_LIBERA_MS = opciones.wakeLiberaSinActaMs ?? 20_000;
  const HUERFANA_MS = opciones.huerfanaMs ?? 180_000; // watchdog msg38: ventana sin deposito (default 3 min)
  const empujadas = new Map(); // clave -> {idTarea, idMensaje} de vuelos que ESTA instancia empujó
  const devolucionesEmitidas = new Set(); // claves ya devueltas por ESTA instancia (anti-loop msg32)
  let huerfana = null; // watchdog msg38: {beatId, claveActa, desde, intentos, proximoEn} | null
  let ultimoOmiteDuplicadoTs = 0;
  const wakesEmitidos = new Set();
  const avisados = new Set(); // A+: claves de aviso ya empujadas (directo o wake), una sola via por vuelo
  const claveAviso = (idTarea, idMensaje, origen) => `${idTarea}:${idMensaje || "m1"}:${path.basename(String(origen || "")).replace(/\.jsonl$/, "")}`;
  function persisteEstado() {
    if (!lockOk) return;
    try {
      const data = { v: 1, vistos: Object.fromEntries(vistos), enCurso, huerfana, ultimoOmiteDuplicadoTs, wakesEmitidos: [...wakesEmitidos], devolucionesEmitidas: [...devolucionesEmitidas], empujadas: Object.fromEntries(empujadas), avisados: [...avisados] };
      fs.writeFileSync(pEstado + ".tmp", JSON.stringify(data) + "\n");
      fs.renameSync(pEstado + ".tmp", pEstado);
    } catch {}
  }
  function cargaEstado() {
    try {
      const d = JSON.parse(fs.readFileSync(pEstado, "utf8"));
      for (const [k, v] of Object.entries(d.vistos || {})) vistos.set(k, v);
      enCurso = d.enCurso || null;
      huerfana = d.huerfana || null;
      ultimoOmiteDuplicadoTs = d.ultimoOmiteDuplicadoTs || 0;
      for (const c of d.wakesEmitidos || []) wakesEmitidos.add(c);
      for (const c of d.devolucionesEmitidas || []) devolucionesEmitidas.add(c);
      for (const [k, v] of Object.entries(d.empujadas || {})) empujadas.set(k, v);
      for (const c of d.avisados || []) avisados.add(c);
      return true;
    } catch { return false; }
  }
  cargaEstado();
  function sintetizaWake(clave, metaReg) {
    if (!BATUTA || clave.startsWith("wake:")) return false; // un wake nunca despierta otro wake
    const wakeClave = `wake:${clave}`;
    if (wakesEmitidos.has(clave) || hayActa(wakeClave)) return false;
    const pB = path.join(pInbox, `${BATUTA}.jsonl`);
    if (yaHayWake(pB, wakeClave)) { wakesEmitidos.add(clave); return false; }
    const avisoKeyW = claveAviso(metaReg.idTarea, metaReg.idMensaje, metaReg.de);
    if (avisados.has(avisoKeyW)) { console.log(`OMITE wake aviso-duplicado ${avisoKeyW}`); wakesEmitidos.add(clave); return true; }
    let lineasB = [];
    try { lineasB = fs.readFileSync(pB, "utf8").split("\n").filter(Boolean); } catch {}
    const vistosB = vistos.get(pB) ?? lineasB.length;
    if (lineasB.length > vistosB) { console.log(`OMITE wake ${clave} (batuta ya tiene pendiente)`); return false; }
    const rec = { id_tarea: `wake-${metaReg.idTarea}`, id_mensaje: metaReg.idMensaje, origen: "empujon", destino: BATUTA, regreso_a: BATUTA, tipo: "recordatorio", clave_idempotencia: wakeClave, payload: `wake:${clave} — procesa el resultado y deposita el siguiente eslabón del sobre vigente en este mismo turno; si no aplica, asienta por qué no. Crea tu acta anticipada en .swarm/actas-en-curso/ al inicio (ESTADO: EN_CURSO) y gírala a LISTO al cerrar.`, ts: Date.now() };
    try { fs.appendFileSync(pB, JSON.stringify(rec) + "\n"); } catch { return false; }
    if (!vistos.has(pB)) vistos.set(pB, lineasB.length); // recién reiniciado: la línea del wake no es backlog, es nueva
    wakesEmitidos.add(clave); avisados.add(avisoKeyW);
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
      if (acta.frenado_por_tope === true) { huerfana = null; console.log(`OMITE cierre ${clave} (cadena cerrada)`); avanzar(); continue; }
      const norm = (x) => path.basename(String(x || "")).replace(/\.jsonl$/, "");
      const deN = norm(acta.de), paraN = norm(acta.para);
      if (deN === BATUTA) { avanzar(); continue; } // acta de la propia batuta: no se multi-despierta
      if (paraN !== BATUTA && paraN !== deN) { avanzar(); continue; } // destino ajeno: anti-eco
      const meta = { idTarea: acta.id_tarea || clave.split(":")[0], idMensaje: acta.id_mensaje || clave.split(":")[1] || "m1", de: acta.de || "" };
      // Watchdog msg38: esta acta abre la ventana de vigilancia de su cadena.
      if (opciones.watchdogHuerfana) {
        if (/cierre/.test(meta.idTarea)) huerfana = null;
        else huerfana = { beatId: meta.idTarea, claveActa: clave, desde: Date.now(), intentos: 0, proximoEn: Date.now() + HUERFANA_MS };
      }
      const wakeClave = `wake:${clave}`;
      if (hayActa(wakeClave) || yaHayWake(path.join(pInbox, `${BATUTA}.jsonl`), wakeClave) || wakesEmitidos.has(clave)) { avanzar(); continue; }
      if (sintetizaWake(clave, meta)) { avanzar(); continue; }
      return; // batuta con pendiente sin consumir o fallo de append: reintentar la siguiente vuelta sin avanzar
    }
  }
  // Devolución al emisor (msg32): sobre irreparable NO se empuja ni se traga en
  // silencio — se encola como tarea siguiente a la batuta con la plantilla, UN
  // intento por clave (marca en el sobre + escaneo persistente del buzón).
  function emiteDevolucion(ctx) {
    if (!BATUTA) return false;
    const origClave = String(ctx.sobre.clave_idempotencia || `${ctx.sobre.id_tarea || "sin-id"}:${ctx.archivo}#${ctx.numLinea}`);
    if (devolucionesEmitidas.has(origClave)) { console.log(`DEVUELVE-OMITE ya devuelto ${origClave}`); return false; }
    const pB = path.join(pInbox, `${BATUTA}.jsonl`);
    try {
      const ya = fs.readFileSync(pB, "utf8").split("\n").filter(Boolean).some((l) => { try { return JSON.parse(l).devuelve_clave === origClave; } catch { return false; } });
      if (ya) { devolucionesEmitidas.add(origClave); console.log(`DEVUELVE-OMITE ya devuelto ${origClave}`); return false; }
    } catch {}
    const plantilla = `{"id_tarea":"<id>","id_mensaje":"m1","origen":"batuta-sola","destino":"<sesion>.jsonl","regreso_a":"<sesion>.jsonl","payload":"<instrucciones>","clave_idempotencia":"<id>:m1:<sesion>.jsonl","ts":"<epoch-ms>"}`;
    const rec = {
      id_tarea: `devolucion-${ctx.sobre.id_tarea || "sin-id"}`,
      id_mensaje: "m1",
      origen: "empujon",
      destino: `${BATUTA}.jsonl`,
      regreso_a: `${BATUTA}.jsonl`,
      tipo: "tarea",
      es_devolucion: true,
      intento: 1,
      devuelve_clave: origClave,
      clave_idempotencia: `devolucion:${origClave}`,
      payload: `DEVOLUCION: tu sobre ${origClave} venia malformado y NO se entrego. Faltantes: ${ctx.faltantes.join(", ")}. Linea original: ${String(ctx.lineaCruda).slice(0, 600)}. Redeposita como linea NUEVA (nunca editar en sitio) con este formato: ${plantilla}. El destino solo se deduce del buzon; id_tarea, payload y regreso_a jamas se adivinan.`,
      ts: String(Date.now()),
    };
    try { fs.appendFileSync(pB, JSON.stringify(rec) + "\n"); } catch { return false; }
    devolucionesEmitidas.add(origClave);
    console.log(`DEVUELVE ${origClave} -> ${BATUTA} (faltantes: ${ctx.faltantes.join(",")})`);
    return true;
  }
  // Watchdog cadena huerfana (msg38): si tras un acta no llega deposito valido
  // en la ventana, despierta a la batuta con marca propia (max 2 intentos) y
  // escala solo por journal. El mensajero no lee contenido de sobres: solo
  // metadata (beat_id, timestamps, slot, panes ociosos).
  function emiteWatchdogWake(h) {
    if (!BATUTA) return false;
    const n = h.intentos + 1;
    const pB = path.join(pInbox, `${BATUTA}.jsonl`);
    try {
      const ya = fs.readFileSync(pB, "utf8").split("\n").filter(Boolean).some((l) => { try { const r = JSON.parse(l); return r.devuelve_clave === h.claveActa && r.intento === n; } catch { return false; } });
      if (ya) { console.log(`WATCHDOG-OMITE ya emitido intento ${n} para ${h.claveActa}`); return false; }
    } catch {}
    const rec = {
      id_tarea: `watchdog-${h.beatId}`,
      id_mensaje: "m1",
      origen: "empujon",
      destino: `${BATUTA}.jsonl`,
      regreso_a: `${BATUTA}.jsonl`,
      tipo: "recordatorio",
      es_watchdog_huerfana: true,
      intento: n,
      devuelve_clave: h.claveActa,
      clave_idempotencia: `watchdog:${h.claveActa}:${n}`,
      payload: `[WATCHDOG-HUERFANA] intento=${n}/2 cadena_abierta_sin_siguiente_eslabon — deposita el siguiente eslabón del sobre vigente en este turno o asienta el motivo. Acta: ${h.claveActa}. Crea/actualiza tu acta anticipada en .swarm/actas-en-curso/ (ESTADO: EN_CURSO al inicio, LISTO al cerrar).`,
      ts: String(Date.now()),
    };
    try { fs.appendFileSync(pB, JSON.stringify(rec) + "\n"); } catch { return false; }
    console.log(`[WATCHDOG-HUERFANA] intento=${n}/2 ${h.claveActa} -> ${BATUTA}`);
    return true;
  }
  function hayDepositoValidoPendiente() {
    if (!huerfana) return false;
    try {
      const dirActas = path.join(CASA, "actas-en-curso");
      for (const f of fs.readdirSync(dirActas).filter((x) => x.endsWith(".md"))) {
        const txt = fs.readFileSync(path.join(dirActas, f), "utf8");
        const beat = (txt.match(/^BEAT_ID:\s*(\S+)/m) || [])[1];
        const estados = [...txt.matchAll(/^ESTADO:\s*(\S+)/gm)];
        const ultimo = estados.length ? estados[estados.length - 1][1] : "";
        if (beat && (beat === huerfana.beatId || beat.startsWith(huerfana.beatId + ":")) && ultimo === "LISTO") return true;
      }
    } catch {}
    try {
      for (const f of fs.readdirSync(pInbox).filter((x) => x.endsWith(".jsonl"))) {
        if (f === `${BATUTA}.jsonl`) continue;
        const lineas = fs.readFileSync(path.join(pInbox, f), "utf8").split("\n").filter(Boolean);
        const prev = vistos.get(path.join(pInbox, f)) ?? lineas.length;
        for (const l of lineas.slice(prev)) {
          try { const sob = JSON.parse(l); if (sob.id_tarea === huerfana.beatId && sob.payload && sob.tipo !== "resultado" && sob.tipo !== "acta" && sob.tipo !== "recordatorio") return true; } catch {}
        }
      }
    } catch {}
    return false;
  }
  function chequeaHuerfana() {
    if (!opciones.watchdogHuerfana || !huerfana || enCurso) return;
    const ahora = Date.now();
    if (ahora < huerfana.proximoEn) return;
    if (!slotLibre()) return;
    const panes0 = leePanes();
    const dests = [...new Set(Object.values(panes0))];
    if (dests.length && dests.some((p) => paneOcupado(p))) return;
    if (ultimoOmiteDuplicadoTs && ultimoOmiteDuplicadoTs >= huerfana.desde) {
      console.log(`WATCHDOG-CANCELA duplicado omitido reciente (${huerfana.claveActa})`);
      huerfana = null;
      return;
    }
    if (hayDepositoValidoPendiente()) {
      console.log(`WATCHDOG-CANCELA deposito valido reciente (${huerfana.beatId})`);
      huerfana = null;
      return;
    }
    if (huerfana.intentos >= 2) {
      console.log(`[WATCHDOG-HUERFANA] ESCALADO: cadena abierta sin siguiente eslabon tras 2 intentos. Slot libre, panes ociosos. Requiere wake manual humano. (${huerfana.claveActa})`);
      huerfana = null;
      return;
    }
    if (emiteWatchdogWake(huerfana)) {
      huerfana.intentos += 1;
      huerfana.proximoEn = ahora + HUERFANA_MS;
    }
  }
  function slotLibre() {
    try {
      const r = JSON.parse(fs.readFileSync(pRegistro, "utf8"));
      if (!r.dueno && r.estado !== "ocupado") return true;
      if (r.dueno && r.lease_until && r.lease_until < Date.now()) { console.log(`SLOT-VENCIDO libera dueno ${r.dueno} (lease vencido)`); return true; }
      return false;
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
        if (!vistos.has(pp)) { try { vistos.set(pp, fs.readFileSync(pp, "utf8").split("\n").filter(Boolean).length); } catch {} }
      }
    } catch {}
  }

  function unaVueltaImpl() {
    if (enCurso) {
      if (hayActa(enCurso.clave)) { console.log(`LIBERA ${enCurso.clave} (acta puesta)`); enCurso = null; }
      else if ((enCurso.clave.startsWith("wake:") || enCurso.clave.startsWith("watchdog:") || enCurso.tipo === "resultado" || enCurso.tipo === "acta" || enCurso.tipo === "recordatorio") && WAKE_LIBERA_MS > 0 && Date.now() - enCurso.desde >= WAKE_LIBERA_MS && slotLibre() && !paneOcupado(enCurso.pane)) {
        console.log(`${enCurso.clave.startsWith("wake:") || enCurso.clave.startsWith("watchdog:") ? "LIBERA-WAKE" : "LIBERA-TEMPRANO"} ${enCurso.clave} (pane ocioso + slot libre tras ${Math.round((Date.now() - enCurso.desde) / 1000)}s; sin acta esperada)`);
        enCurso = null;
      }
      else if (Date.now() - enCurso.desde > VUELO_MAX_MS) { console.log(`LIBERA ${enCurso.clave} (vencido sin acta; queda pendiente registrada)`); enCurso = null; }
      else return; // un solo vuelo a la vez
    }
    if (BATUTA) procesaActasNuevas();
    chequeaHuerfana();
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
      if (huerfana && f !== `${BATUTA}.jsonl` && sobre.id_tarea && sobre.tipo !== "acta" && sobre.tipo !== "recordatorio") {
        if (sobre.id_tarea === huerfana.beatId && sobre.payload) { console.log(`WATCHDOG-CANCELA deposito valido ${sobre.id_tarea} en ${f}`); huerfana = null; }
        else if (sobre.id_tarea !== huerfana.beatId) { console.log(`WATCHDOG-OMITE deposito beat_id distinto (${sobre.id_tarea} != ${huerfana.beatId}) en ${f}`); }
      }
      const id = sobre.id_tarea;
      let destino = sobre.destino;
      let clave = String(sobre.clave_idempotencia || `${sobre.id_tarea}:${sobre.id_mensaje}:${destino}`);
      // Auto-reparación SOLO de destino (msg32): mecánico, lo dice el propio buzón.
      // id_tarea/payload/regreso_a JAMÁS se adivinan: sin ellos es devolución.
      if (id && !destino && resolvePane(panes, f)) {
        destino = f;
        clave = String(sobre.clave_idempotencia || `${id}:${sobre.id_mensaje || "m1"}:${destino}`);
        console.log(`REPARA destino=${destino} (deducido del buzon) ${f}#${prev + 1} id=${id}`);
      }
      const faltantes = [];
      if (!id) faltantes.push("id_tarea");
      if (!destino) faltantes.push("destino");
      if (!sobre.payload) faltantes.push("payload");
      if (destino && !resolvePane(panes, destino)) faltantes.push(`pane-no-resuelto:${destino}`);
      if (faltantes.length) {
        vistos.set(p, prev + 1);
        console.log(`DEVUELVE ${f}#${prev + 1} faltantes=${faltantes.join(",")} (consumida sin empujar)`);
        emiteDevolucion({ archivo: f, numLinea: prev + 1, sobre, faltantes, lineaCruda: lineas[prev] });
        continue;
      }
      if (hayActa(clave)) { vistos.set(p, prev + 1); ultimoOmiteDuplicadoTs = Date.now(); console.log(`OMITE duplicado-con-acta ${clave}`); continue; }
      if (!slotLibre()) { console.log(`ESPERA slot ocupado para ${clave}`); return; }
      const pane = resolvePane(panes, destino);
      if (paneOcupado(pane)) { console.log(`ESPERA pane ocupado ${pane} para ${clave}`); return; }
      const avisoKey = claveAviso(id, sobre.id_mensaje, sobre.origen);
      if (!id.startsWith("watchdog-") && avisados.has(avisoKey)) { vistos.set(p, prev + 1); console.log(`OMITE aviso-duplicado ${avisoKey} (ya avisado por otra via)`); continue; }
      if (!id.startsWith("watchdog-")) avisados.add(avisoKey);
      empuja(pane, id);
      vistos.set(p, prev + 1);
      enCurso = { clave, pane, desde: Date.now(), tipo: sobre.tipo || "tarea" };
      if (!clave.startsWith("wake:")) empujadas.set(clave, { idTarea: id, idMensaje: sobre.id_mensaje });
      console.log(`VUELA ${clave} -> ${pane}`);
      return; // un solo empuje por vuelta
    }
  }
  function unaVuelta() { try { unaVueltaImpl(); } finally { persisteEstado(); } }
  return { unaVuelta, pushes, sembrarVistos, lockOk, liberaLockSingleton, get enCurso() { return enCurso; } };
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
  const { unaVuelta, sembrarVistos, lockOk, liberaLockSingleton } = crearEmpujon({ casa: CASA, seco: SECO, batuta: BATUTA_ARG || undefined, watchdogHuerfana: process.argv.includes("--watchdog-huerfana") });
  if (!lockOk) process.exit(0); // singleton msg32: el residente ya corre; este no arranca ni toca el cursor
  process.on("exit", liberaLockSingleton);
  sembrarVistos();
  console.log(`empujón v4 ordenado arrancado: casa=${CASA} seg=${SEG}${BATUTA_ARG ? ` batuta=${BATUTA_ARG}` : ""}${UNA_VEZ ? " una-vuelta" : ""}${SECO ? " SECO" : ""}${process.argv.includes("--watchdog-huerfana") ? " watchdog=ON" : ""}`);
  unaVuelta();
  if (UNA_VEZ) process.exit(0);
  setInterval(unaVuelta, SEG * 1000);
}
