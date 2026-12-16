#!/usr/bin/env bash
# arranque-casas.sh — Arranque determinista de las casas swarm (temporal, sin habilitar).
# Orden: esperar Strata :8087 -> servidor tmux -> sesiones que falten vía sus
# propios lanzadores (comandos completos con sesión, no resurrect pelón).
# Uso: bash arranque-casas.sh | SWARM_ARRANQUE_DRY=1 bash arranque-casas.sh
set -uo pipefail
# DISPLAY heredado: sin esto, los panes creados por el arranque (systemd, sin pantalla) (2026-12-14).
export DISPLAY="${DISPLAY:-:1}"
export XAUTHORITY="${XAUTHORITY:-/run/user/1000/gdm/Xauthority}"
DRY="${SWARM_ARRANQUE_DRY:-0}"
BOARD=/home/israel/Documentos/swarm-packs/pack-pi-local/proyecto-experimental-swarm-board-pi
CONTENIDO="/home/israel/Documentos/creacion de contenido"
log(){ echo "[arranque] $*"; }
run(){ if [ "$DRY" = "1" ]; then echo "DRY: $*"; else echo "RUN: $*"; "$@"; fi; }

if [ "$DRY" != "1" ]; then
  for i in $(seq 1 36); do
    curl -fsS -m 3 http://127.0.0.1:8087/slots >/dev/null 2>&1 && break
    sleep 5
  done
  curl -fsS -m 3 http://127.0.0.1:8087/slots >/dev/null 2>&1 || { log "ERROR: Strata :8087 no listo en 180s; abortar arranque de casas"; exit 1; }
  log "Strata listo"
else
  log "DRY: se esperaría Strata :8087 listo antes de lanzar casas"
fi

if [ "$DRY" = "1" ]; then
  echo "DRY: tmux start-server"
else
  tmux start-server >/dev/null 2>&1 || true
fi

if tmux has-session -t ia-swarm-pi 2>/dev/null; then
  log "board ya existe (ia-swarm-pi); no se toca"
else
  run bash "$BOARD/tools/levantar-swarm.sh"
fi

if tmux has-session -t contenido 2>/dev/null; then
  log "contenido ya existe; no se toca"
else
  # Crear la sesión vacía dispara el gancho after-new-session -> jornada.sh -> swarm.sh
  # (ruta probada en la reconstrucción del 2026-12-11: comandos completos con sesión).
  run tmux new-session -d -s contenido -c "$CONTENIDO"
fi

# Nombres de pane (firma del Capitan 2026-12-12): Pi nace con titulo generico
# "π - <dir>" (contenido amanecio asi el 12-dic; board trae los suyos de su
# lanzador). Se fijan DESPUES de lanzar, con reintentos, para que el titulo
# que Pi pone al arrancar no los pise. Pane 0.0 (OpenCode) no se toca.
fija_titulos(){
  local ses=$1; shift
  local par
  for par in "$@"; do
    tmux select-pane -t "${ses}:${par%%:*}" -T "${par##*:}" 2>/dev/null || true
  done
}
if [ "$DRY" = "1" ]; then
  echo "DRY: fijar titulos board 0.1=sombra-relevo-pi 0.2=jefe-tecnico-pi 0.3=orquestador-pi 0.4=coder-pi 0.5=tester-pi"
  echo "DRY: fijar titulos contenido 0.1=batuta-pi 0.2=auditor-imagen-pi 0.3=render-mux-pi 0.4=guionista-pi 0.5=revisor-guion-pi 0.6=auditor-ritmo-pi"
else
  for i in 1 2 3 4 5; do
    fija_titulos ia-swarm-pi 0.1:sombra-relevo-pi 0.2:jefe-tecnico-pi 0.3:orquestador-pi 0.4:coder-pi 0.5:tester-pi
    fija_titulos contenido 0.1:batuta-pi 0.2:auditor-imagen-pi 0.3:render-mux-pi 0.4:guionista-pi 0.5:revisor-guion-pi 0.6:auditor-ritmo-pi
    sleep 3
  done
  log "titulos de pane fijados (board + contenido)"
fi
# Reparacion contenido (2026-12-13): tras el reinicio de las 12:44 los panes de
# contenido amanecieron en bash pelona (el hook/jornada no deja los Pi vivos y
# Pi no recrea solo un .jsonl borrado por depuracion). Verificacion por cwd de
# cada pane (identidad segura, no por indice): si no corre Pi, se siembra el
# header si falta el archivo y se relanza con --session exacta + modelo Swift.
repara_contenido(){
  local SD="$HOME/.pi/agent/sessions/--home-israel-Documentos-creacion-de-contenido--"
  local RD="$HOME/.pi/agent/sessions/--home-israel-Documentos-creacion de contenido-roles"
  local NEW="strata/qwen4-35b-a3b-swift-gsq-rco-iq3_s"
  local idx cmd cwd sess
  while IFS='|' read -r idx cmd cwd; do
    # Titulo por cwd (identidad segura, no por indice): corrige cruces render/ritmo del arranque.
    titulo=""
    case "$cwd" in
      "$CONTENIDO/roles/batuta")    titulo="batuta-pi";;
      "$CONTENIDO/roles/guionista") titulo="guionista-pi";;
      "$CONTENIDO/roles/revisor")   titulo="revisor-guion-pi";;
      "$CONTENIDO/roles/render")    titulo="render-mux-pi";;
      "$CONTENIDO/roles/ritmo")     titulo="auditor-ritmo-pi";;
      "$CONTENIDO") [ "$idx" != "0" ] && titulo="auditor-imagen-pi";;
    esac
    if [ -n "$titulo" ] && [ "$DRY" != "1" ]; then tmux select-pane -t "contenido:0.$idx" -T "$titulo" 2>/dev/null || true; fi
    [ "$cmd" = "pi" ] && continue
    [ "$cmd" = "opencode" ] && continue
    sess=""
    case "$cwd" in
      "$CONTENIDO/roles/batuta")    sess="$SD/sesion-batuta.jsonl";;
      "$CONTENIDO/roles/guionista") sess="$RD-guionista--/sesion-guionista.jsonl";;
      "$CONTENIDO/roles/revisor")   sess="$RD-revisor--/sesion-revisor.jsonl";;
      "$CONTENIDO/roles/render")    sess="$RD-render--/sesion-render.jsonl";;
      "$CONTENIDO/roles/ritmo")     sess="$SD/2026-12-08T00-00-00-000Z_auditor-ritmo-cierre.jsonl";;
      "$CONTENIDO") [ "$idx" = "0" ] && sess="JEFE" || sess="$SD/2026-12-08T00-00-00-000Z_auditor-imagen-audio.jsonl";;
    esac
    [ -n "$sess" ] || { log "contenido pane $idx en bash sin identidad por cwd ($cwd): se deja"; continue; }
    if [ "$sess" = "JEFE" ]; then
      log "contenido pane $idx (jefe cloud) en bash: relanzando cliente OpenCode"
      [ "$DRY" = "1" ] || tmux respawn-pane -k -t "contenido:0.$idx" -c "$CONTENIDO" "/home/israel/.opencode/bin/opencode --session ses_f0c7a79dcffeqsVHcNyFJp4cYu"
      continue
    fi
    if [ ! -f "$sess" ]; then
      log "contenido pane $idx: falta sesion, sembrando header en $sess"
      [ "$DRY" = "1" ] || { mkdir -p "$(dirname "$sess")"; python3 -c 'import json,sys,uuid,datetime; print(json.dumps({"type":"session","version":3,"id":str(uuid.uuid4()),"timestamp":datetime.datetime.now(datetime.timezone.utc).isoformat().replace("+00:00","Z"),"cwd":sys.argv[1]}))' "$cwd" > "$sess"; }
    fi
    log "contenido pane $idx ($cwd) sin Pi: relanzando con sesion exacta"
    [ "$DRY" = "1" ] || tmux respawn-pane -k -t "contenido:0.$idx" -c "$cwd" "/home/israel/.local/bin/pi --session \"$sess\" --model $NEW"
  done < <(tmux list-panes -t contenido:0 -F '#{pane_index}|#{pane_current_command}|#{pane_current_path}' 2>/dev/null)
}
# Reparacion board (2026-12-15): resurrect deja los panes Pi en bash pelona
# (el comando guardado es solo "pi" sin sesion) y la seccion board solo fijaba
# titulos. Si un pane 0.1-0.5 no corre Pi, se relanza con su sesion exacta.
repara_board(){
  local SD="$HOME/.pi/agent/sessions/--home-israel-Documentos-swarm-packs-pack-pi-local-proyecto-experimental-swarm-board-pi--"
  local NEW="strata/qwen4-35b-a3b-swift-gsq-rco-iq3_s"
  local idx cmd sess
  while IFS='|' read -r idx cmd; do
    [ "$cmd" = "pi" ] && continue
    case "$idx" in
      1) sess="$SD/2026-12-03T06-40-51-149Z_01a23aa2-65cd-7187-bc89-e840016ab5f2.jsonl";;
      2) sess="$SD/2026-12-01T17-56-05-639Z_01a232bf-e186-7687-aa72-8c391204255a.jsonl";;
      3) sess="$SD/2026-12-01T14-22-11-386Z_01a231fc-0bba-7744-93bb-49973d0d2f13.jsonl";;
      4) sess="$SD/2026-12-01T18-00-23-267Z_01a232c3-cfe3-76d8-b5aa-87ed65ebffdd.jsonl";;
      5) sess="$SD/2026-11-26T00-30-06-051Z_01a21542-72e3-7095-8a92-5c59ceb07e90.jsonl";;
      *) sess="";;
    esac
    [ -n "$sess" ] || continue
    if [ ! -f "$sess" ]; then
      log "board pane $idx: falta sesion, sembrando header en $sess"
      [ "$DRY" = "1" ] || { mkdir -p "$(dirname "$sess")"; python3 -c 'import json,sys,uuid,datetime; print(json.dumps({"type":"session","version":3,"id":str(uuid.uuid4()),"timestamp":datetime.datetime.now(datetime.timezone.utc).isoformat().replace("+00:00","Z"),"cwd":sys.argv[1]}))' "$BOARD" > "$sess"; }
    fi
    log "board pane $idx sin Pi: relanzando con sesion exacta"
    [ "$DRY" = "1" ] || tmux respawn-pane -k -t "ia-swarm-pi:0.$idx" -c "$BOARD" "/home/israel/.local/bin/pi --session \"$sess\" --model $NEW"
  done < <(tmux list-panes -t ia-swarm-pi:0 -F '#{pane_index}|#{pane_current_command}' 2>/dev/null)
}
# Reparacion OpenCode en montar/agensi (2026-12-15): resurrect deja shells;
# si el pane no corre opencode, se relanza con su sesion exacta por id.
repara_opencode_casas(){
  local pares=(
    "ia-swarm-pi:0:/home/israel/Documentos/swarm-packs/pack-pi-local/proyecto-experimental-swarm-board-pi:ses_deef2bc63ffeRBCrA6mUir2DoV"
    "montar-modelos:0:/home/israel/Documentos/montar-modelos:ses_e511b34efffenCeYGBcG73PPOF"
    "agensi:0:/home/israel/Documentos/agensi:ses_e3e47e69affeLgwI6FmKCKuoGN"
    "agensi:1:/home/israel/Documentos/agensi:ses_de6ad2eebffekLnVAPlZUNa0ab"
    "agensi:2:/home/israel/Documentos/agensi:ses_de6acd9edffecccPXmXsAtY5L3"
    "agensi:3:/home/israel/Documentos/agensi:ses_de6ac380fffexKMNL8SoNTk3iD"
  )
  local par ses idx cwd sid cmd
  for par in "${pares[@]}"; do
    IFS=: read -r ses idx cwd sid <<< "$par"
    cmd=$(tmux display-message -t "$ses:0.$idx" -p '#{pane_current_command}' 2>/dev/null)
    [ "$cmd" = "opencode" ] && continue
    log "$ses pane $idx sin OpenCode ($cmd): relanzando sesion exacta $sid"
    [ "$DRY" = "1" ] || tmux respawn-pane -k -t "$ses:0.$idx" -c "$cwd" "/home/israel/.opencode/bin/opencode --session $sid"
  done
}
if tmux has-session -t contenido 2>/dev/null; then
  if [ "$DRY" = "1" ]; then echo "DRY: verificar/reparar panes Pi de contenido por cwd";
  else repara_contenido; log "contenido verificado: panes Pi reparados si faltaban"; fi
fi
if tmux has-session -t ia-swarm-pi 2>/dev/null; then
  if [ "$DRY" = "1" ]; then echo "DRY: verificar/reparar panes Pi de board por indice";
  else repara_board; log "board verificado: panes Pi reparados si faltaban"; fi
fi
if [ "$DRY" = "1" ]; then echo "DRY: verificar/reparar panes OpenCode de board/montar/agensi por sesion exacta";
else repara_opencode_casas; log "board/montar/agensi verificados: panes OpenCode reparados si faltaban"; fi

log "arranque terminado (DRY=$DRY)"
