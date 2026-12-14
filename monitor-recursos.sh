#!/usr/bin/env bash
# monitor-recursos.sh - solo lee, no toca motor ni bins
# Uso: ./monitor-recursos.sh [board|contenido]
# Uso prueba: MODO_PRUEBA=1 ./monitor-recursos.sh board
# Diseño: Meta (charla 2026-12-11). Aterrizaje: sombra mayor (rutas reales de cada casa).
set -u
# --- Modo panel (visual, como el dashboard del Capitan): barras en vivo, q para salir ---
if [ "${1:-}" = "--panel" ]; then
  CASA_P="${2:-board}"
  if [ "$CASA_P" = "contenido" ]; then
    BASE_P="$HOME/Documentos/creacion de contenido"
  else
    BASE_P="$HOME/Documentos/swarm-packs/pack-pi-local/proyecto-experimental-swarm-board-pi"
  fi
  DERRAME_P="$HOME/.local/state/strata/spill"
  barra() { # barra etiqueta valor max unidad
    local ancho=28
    local lleno=$(( $3 * ancho / $4 )) color="$5" i
    [ "$lleno" -gt "$ancho" ] && lleno="$ancho"; [ "$lleno" -lt 0 ] && lleno=0
    local s="" e=""
    for ((i=0;i<ancho;i++)); do if [ "$i" -lt "$lleno" ]; then s="$s█"; else e="$e░"; fi; done
    printf '  %-8s %s%s %s\n' "$1" "$color" "$s$e" "$2$6"
  }
  while true; do
    RAM_MB=$(free -m | awk '/^Mem:/ {print $7}')
    RAM_TOT_MB=$(free -m | awk '/^Mem:/ {print $2}')
    DISCO_LIBRE_GB=$(df -BG "$BASE_P" | awk 'NR==2 {gsub("G","",$4); print $4}')
    DISCO_TOT_GB=$(df -BG "$BASE_P" | awk 'NR==2 {gsub("G","",$2); print $2}')
    DERRAME_GB="0"; [ -d "$DERRAME_P" ] && DERRAME_GB=$(du -sBG "$DERRAME_P" 2>/dev/null | cut -dG -f1)
    GPU2=$(nvidia-smi --query-gpu=memory.used,temperature.gpu,power.draw --format=csv,noheader,nounits 2>/dev/null || echo "-1,-1,-1")
    VRAM_MB2=$(echo "$GPU2" | cut -d, -f1 | tr -d ' '); TEMP2=$(echo "$GPU2" | cut -d, -f2 | tr -d ' '); POW2=$(echo "$GPU2" | cut -d, -f3 | tr -d ' ')
    RAM_GB=$(awk "BEGIN {printf \"%.1f\", $RAM_MB/1024}"); USADA_MB=$(( RAM_TOT_MB - RAM_MB ))
    clear
    printf '\033[1;36m=== MONITOR DE RECURSOS [%s] ===\033[0m   (lectura %s · q salir)\n\n' "$CASA_P" "$(date '+%H:%M:%S')"
    C_R=$'\033[32m'; [ "$RAM_MB" -lt 3500 ] && C_R=$'\033[33m'; [ "$RAM_MB" -lt 2000 ] && C_R=$'\033[31m'
    barra "RAM libre" "${RAM_GB}GB" "$RAM_MB" "$RAM_TOT_MB" "$C_R" "GB"
    [ "$VRAM_MB2" != "-1" ] && barra "VRAM" "${VRAM_MB2}MB" "$VRAM_MB2" 12288 "$( [ "$VRAM_MB2" -gt 11500 ] && echo $'\033[31m' || echo $'\033[32m')" "MB"
    barra "Derrame" "${DERRAME_GB}GB/32" "$DERRAME_GB" 32 "$( [ "$DERRAME_GB" -gt 28 ] && echo $'\033[31m' || echo $'\033[32m')" "GB"
    barra "Disco libre" "${DISCO_LIBRE_GB}GB" "$DISCO_LIBRE_GB" "$DISCO_TOT_GB" "$( [ "$DISCO_LIBRE_GB" -lt 8 ] && echo $'\033[31m' || echo $'\033[32m')" "GB"
    printf '\n  GPU temp %sC · power %sW\n' "$TEMP2" "$POW2"
    printf '\033[2m  (las alertas por umbral se asientan en .swarm/logs/monitor-recursos.log — mismo script, modo normal)\033[0m\n'
    read -t 5 -n 1 -s -r TECLA || true
    [ "${TECLA:-}" = "q" ] && break
  done
  exit 0
fi
# --- Modo cuenta (Meta): cuánto falta para la siguiente vuelta del cron de 5 min ---
if [ "${1:-}" = "--cuenta" ]; then
  AHORA=$(date +%s)
  PASADOS=$(( AHORA % 300 ))
  RESTO=$(( 300 - PASADOS ))
  printf 'faltan %d:%02d para la siguiente vuelta del cron (*/5)\n' $((RESTO/60)) $((RESTO%60))
  exit 0
fi
CASA="${1:-board}"

# --- Rutas reales de cada casa (ajuste de aterrizaje) ---
if [ "$CASA" = "contenido" ]; then
  BASE="$HOME/Documentos/creacion de contenido"
else
  BASE="$HOME/Documentos/swarm-packs/pack-pi-local/proyecto-experimental-swarm-board-pi"
fi
DERRAME="$HOME/.local/state/strata/spill"

LOGDIR="$BASE/.swarm/logs"
LOG="$LOGDIR/monitor-recursos.log"
ESTADO="$LOGDIR/.monitor-estado"
mkdir -p "$LOGDIR"
touch "$ESTADO"

# --- Lecturas ---
RAM_DISP_MB=$(free -m | awk '/^Mem:/ {print $7}')
DISCO_LIBRE_GB=$(df -BG "$BASE" | awk 'NR==2 {gsub("G","",$4); print $4}')
DERRAME_GB="0"
[ -d "$DERRAME" ] && DERRAME_GB=$(du -sBG "$DERRAME" 2>/dev/null | cut -dG -f1)

# GPU (si nvidia-smi falla, queda en -1, no rompe)
GPU=$(nvidia-smi --query-gpu=memory.used,temperature.gpu,power.draw --format=csv,noheader,nounits 2>/dev/null || echo "-1,-1,-1")
VRAM_MB=$(echo "$GPU" | cut -d, -f1 | tr -d ' ')
TEMP_C=$(echo "$GPU" | cut -d, -f2 | tr -d ' ')
POWER_W=$(echo "$GPU" | cut -d, -f3 | tr -d ' ')

# En modo prueba, fuerza valores rojos sin tocar nada real
if [ "${MODO_PRUEBA:-0}" = "1" ]; then
  RAM_DISP_MB=1500; DERRAME_GB=29; DISCO_LIBRE_GB=5
fi

RAM_DISP_GB=$(awk "BEGIN {printf \"%.1f\", $RAM_DISP_MB/1024}")
VRAM_GB=$(awk "BEGIN {printf \"%.1f\", $VRAM_MB/1024}")

FECHA=$(date '+%Y-%m-%d %H:%M:%S')
avisar() { # avisar CLAVE MENSAJE
  local clave="$1"; shift
  if ! grep -qx "$clave" "$ESTADO"; then
    echo "$clave" >> "$ESTADO"
    echo "[$FECHA] ALERTA [$CASA] $*" >> "$LOG"
    echo "ALERTA [$CASA] $*"
  fi
}
limpiar() { # limpiar CLAVE
  sed -i "/^$1\$/d" "$ESTADO" 2>/dev/null || true
}

# --- Reglas: solo al cruzar ---
if [ "$RAM_DISP_MB" -lt 2000 ]; then
  avisar RAM_ROJO "RAM disponible ${RAM_DISP_GB}GB < 2.0GB - riesgo de choque al montar bin grande (relevo 2.66GB)"
else
  limpiar RAM_ROJO
  if [ "$RAM_DISP_MB" -lt 3500 ]; then
    avisar RAM_AMARILLO "RAM disponible ${RAM_DISP_GB}GB < 3.5GB"
  else limpiar RAM_AMARILLO; fi
fi

if [ "$TEMP_C" != "-1" ] && [ "$TEMP_C" -gt 83 ]; then avisar TEMP_ROJO "GPU ${TEMP_C}C > 83C"; else limpiar TEMP_ROJO; fi
if [ "$POWER_W" != "-1" ] && [ "${POWER_W%.*}" -gt 175 ]; then avisar POWER_ROJO "Power ${POWER_W}W > 175W"; else limpiar POWER_ROJO; fi
# Ajuste sombra: regla VRAM (Meta midio pero no puso umbral; la casa la vigila por ComfyUI concurrente)
if [ "$VRAM_MB" != "-1" ] && [ "$VRAM_MB" -gt 11500 ]; then avisar VRAM_ROJO "VRAM ${VRAM_MB}MB > 11500MB (~94% de 12288)"; else limpiar VRAM_ROJO; fi

# Derrame y disco (comparación entera)
DERRAME_INT=${DERRAME_GB%.*}; [ -z "$DERRAME_INT" ] && DERRAME_INT=0
if [ "$DERRAME_INT" -gt 28 ]; then avisar DERRAME_ROJO "Derrame SSD ${DERRAME_GB}GB > 28GB de 32GB"
elif [ "$DERRAME_INT" -gt 20 ]; then avisar DERRAME_AMARILLO "Derrame SSD ${DERRAME_GB}GB > 20GB de 32GB"; else limpiar DERRAME_ROJO; limpiar DERRAME_AMARILLO; fi

if [ "$DISCO_LIBRE_GB" -lt 8 ]; then avisar DISCO_ROJO "Disco libre ${DISCO_LIBRE_GB}GB < 8GB en $BASE"
elif [ "$DISCO_LIBRE_GB" -lt 15 ]; then avisar DISCO_AMARILLO "Disco libre ${DISCO_LIBRE_GB}GB < 15GB"; else limpiar DISCO_ROJO; limpiar DISCO_AMARILLO; fi

# Línea de estado, siempre (una por corrida, sin spam)
echo "[$FECHA] OK [$CASA] RAM_disp=${RAM_DISP_GB}GB VRAM=${VRAM_GB}GB Temp=${TEMP_C}C Power=${POWER_W}W Derrame=${DERRAME_GB}GB Libre=${DISCO_LIBRE_GB}GB" >> "$LOG"
echo "OK [$CASA] RAM=${RAM_DISP_GB}GB VRAM=${VRAM_GB}GB Temp=${TEMP_C}C Power=${POWER_W}W Derrame=${DERRAME_GB}GB Libre=${DISCO_LIBRE_GB}GB"
