#!/usr/bin/env bash
# instalar.sh — Bloque 1 (peloton Pi): extension KV + empujon + arranque + panel.
# Swarm Pi — © 2026 Israel Vargas. Licencia: ver LICENCIA-BSL.txt (borrador).
# Uso: ./instalar.sh --casa /ruta/a/tu-casa --nombre mi-casa [--batuta sesion.jsonl]
#                    [--panel] [--sin-servicios] [--dry]
# Idempotente: no pisa archivos existentes de la casa; settings.json se respalda.
set -uo pipefail
DIR="$(cd "$(dirname "$0")" && pwd)"
CASA=""; NOMBRE=""; BATUTA=""; PANEL=0; SERVICIOS=1; DRY=0
while [ $# -gt 0 ]; do
  case "$1" in
    --casa) CASA="$2"; shift 2;;
    --nombre) NOMBRE="$2"; shift 2;;
    --batuta) BATUTA="$2"; shift 2;;
    --panel) PANEL=1; shift;;
    --sin-servicios) SERVICIOS=0; shift;;
    --dry) DRY=1; shift;;
    *) echo "arg desconocido: $1" >&2; exit 2;;
  esac
done
[ -n "$CASA" ] && [ -n "$NOMBRE" ] || { echo "uso: instalar.sh --casa RUTA --nombre NOMBRE [--batuta SES] [--panel] [--sin-servicios] [--dry]" >&2; exit 2; }
RUNTIME="$HOME/.local/share/swarm-pi"
d(){ if [ "$DRY" = "1" ]; then echo "DRY: $*"; else echo "RUN: $*"; "$@"; fi; }

echo "[bloque1] runtime: $RUNTIME"
d mkdir -p "$RUNTIME/extension" "$RUNTIME/logs"
d cp "$DIR/extension/index.ts" "$RUNTIME/extension/index.ts"
d cp "$DIR/empujon.mjs" "$RUNTIME/empujon.mjs"
d cp "$DIR/monitor-recursos.sh" "$RUNTIME/monitor-recursos.sh"
d cp "$DIR/tmux-recursos.sh" "$RUNTIME/tmux-recursos.sh"
d cp "$DIR/arranque-casas.sh" "$RUNTIME/arranque-casas.sh"

echo "[bloque1] registrando extension en Pi (settings.json, con respaldo)..."
d python3 - "$RUNTIME/extension" <<'PY'
import json, os, shutil, sys, time
ext = sys.argv[1]
path = os.path.expanduser("~/.pi/agent/settings.json")
os.makedirs(os.path.dirname(path), exist_ok=True)
d = {}
if os.path.exists(path):
    shutil.copyfile(path, path + ".bak-bloque1-" + time.strftime("%Y%m%d%H%M%S"))
    try: d = json.load(open(path))
    except Exception: d = {}
pkgs = d.get("packages", [])
if ext not in pkgs: pkgs.append(ext)
d["packages"] = pkgs
tmp = path + ".tmp"
json.dump(d, open(tmp, "w"), indent=2)
os.replace(tmp, path)
print("packages:", pkgs)
PY

echo "[bloque1] estructura de la casa: $CASA/.swarm"
d mkdir -p "$CASA/.swarm/inbox" "$CASA/.swarm/entregados" "$CASA/.swarm/logs"
if [ "$DRY" = "1" ]; then
  echo "DRY: slot-dueno.json sesiones.json panes.json kv-flag.json (solo si faltan)"
else
  [ -f "$CASA/.swarm/slot-dueno.json" ] || printf '{"dueno":"","epoch":0,"lease_until":0,"heartbeat_ts":0,"pid":0,"bin_id":"","estado":"libre"}\n' > "$CASA/.swarm/slot-dueno.json"
  [ -f "$CASA/.swarm/sesiones.json" ] || printf '{}\n' > "$CASA/.swarm/sesiones.json"
  [ -f "$CASA/.swarm/panes.json" ] || printf '{}\n' > "$CASA/.swarm/panes.json"
  [ -f "$CASA/.swarm/kv-flag.json" ] || printf '{"kv":"on"}\n' > "$CASA/.swarm/kv-flag.json"
fi

if [ "$SERVICIOS" = "1" ]; then
  NODE="$(command -v node)"
  echo "[bloque1] unidades systemd de usuario (arranque + empujon@$NOMBRE)..."
  d mkdir -p "$HOME/.config/systemd/user" "$HOME/.config/swarm" "$HOME/.local/lib/swarm"
  d cp "$DIR/arranque-casas.sh" "$HOME/.local/lib/swarm/arranque-casas.sh"
  if [ "$DRY" = "0" ]; then
    cat > "$HOME/.config/systemd/user/swarm-arranque.service" <<EOF
[Unit]
Description=Arranque determinista de la casa swarm
After=default.target

[Service]
Type=oneshot
RemainAfterExit=yes
TimeoutStartSec=600
ExecStart=/bin/bash $HOME/.local/lib/swarm/arranque-casas.sh

[Install]
WantedBy=default.target
EOF
    cat > "$HOME/.config/systemd/user/empujon@.service" <<EOF
[Unit]
Description=Empujon de la casa %i (mensajero buzon)
After=swarm-arranque.service
Wants=swarm-arranque.service

[Service]
Type=simple
EnvironmentFile=-%h/.config/swarm/empujon-%i.env
ExecStart=$NODE $RUNTIME/empujon.mjs --casa \${CASA} --segundos 3 --batuta \${BATUTA}
Restart=on-failure
RestartSec=5

[Install]
WantedBy=default.target
EOF
    printf 'CASA=%s\nBATUTA=%s\n' "$CASA" "$BATUTA" > "$HOME/.config/swarm/empujon-$NOMBRE.env"
    systemctl --user daemon-reload
    systemctl --user enable swarm-arranque.service "empujon@$NOMBRE.service"
  else
    echo "DRY: unidades swarm-arranque + empujon@$NOMBRE (escribir y habilitar)"
  fi
else
  echo "[bloque1] sin servicios (--sin-servicios): arranque/empujon manuales"
fi

if [ "$PANEL" = "1" ]; then
  echo "[bloque1] panel de recursos en tmux (status-right)..."
  if [ "$DRY" = "0" ] && ! grep -q "tmux-recursos" "$HOME/.tmux.conf" 2>/dev/null; then
    cp "$HOME/.tmux.conf" "$HOME/.tmux.conf.bak-bloque1" 2>/dev/null || true
    cat >> "$HOME/.tmux.conf" <<EOF

# Panel de recursos (Bloque 1): mismos umbrales del monitor.
set -g status-interval 5
set -g status-right-length 64
set -g status-right "#($RUNTIME/tmux-recursos.sh)"
EOF
    tmux source-file "$HOME/.tmux.conf" 2>/dev/null || true
    echo "[bloque1] panel agregado (respaldo ~/.tmux.conf.bak-bloque1)"
  else
    echo "[bloque1] panel ya presente o DRY"
  fi
fi

cat <<EOF
[bloque1] listo. Verificacion rapida:
  1) Motor local arriba en :8087 (Strata o llama.cpp con slots) — es TU motor, el paquete no lo incluye.
  2) Abre Pi en $CASA y teclea: hola   (la extension debe montar/guardar sin errores rojos)
  3) Deposita una tarea en $CASA/.swarm/inbox/<sesion>.jsonl y empuja con:
     node $RUNTIME/empujon.mjs --casa $CASA --segundos 3 --batuta $BATUTA
EOF
