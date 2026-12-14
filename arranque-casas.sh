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
  echo "DRY: fijar titulos contenido 0.1=relevo-guion-pi 0.2=auditor-imagen-pi 0.3=render-mux-pi 0.4=guionista-pi 0.5=revisor-guion-pi 0.6=auditor-ritmo-pi"
else
  for i in 1 2 3 4 5; do
    fija_titulos ia-swarm-pi 0.1:sombra-relevo-pi 0.2:jefe-tecnico-pi 0.3:orquestador-pi 0.4:coder-pi 0.5:tester-pi
    fija_titulos contenido 0.1:relevo-guion-pi 0.2:auditor-imagen-pi 0.3:render-mux-pi 0.4:guionista-pi 0.5:revisor-guion-pi 0.6:auditor-ritmo-pi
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
  local NEW="strata/qwen4-35b-a3b-swift-gsq-rco-iq2_s"
  local idx cmd cwd sess
  while IFS='|' read -r idx cmd cwd; do
    # Titulo por cwd (identidad segura, no por indice): corrige cruces render/ritmo del arranque.
    titulo=""
    case "$cwd" in
      "$CONTENIDO/roles/batuta")    titulo="relevo-guion-pi";;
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
      "$CONTENIDO/roles/batuta")    sess="$SD/2026-12-08T00-00-00-000Z_auditor-guion.jsonl";;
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
    [ "$DRY" = "1" ] || tmux respawn-pane -k -t "contenido:0.$idx" -c "$cwd" "pi --session \"$sess\" --model $NEW"
  done < <(tmux list-panes -t contenido:0 -F '#{pane_index}|#{pane_current_command}|#{pane_current_path}' 2>/dev/null)
}
if tmux has-session -t contenido 2>/dev/null; then
  if [ "$DRY" = "1" ]; then echo "DRY: verificar/reparar panes Pi de contenido por cwd";
  else repara_contenido; log "contenido verificado: panes Pi reparados si faltaban"; fi
fi

log "arranque terminado (DRY=$DRY)"
