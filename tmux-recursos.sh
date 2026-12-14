#!/usr/bin/env bash
# Panel mini de recursos para la barra de tmux (v2, 2026-12-13).
# Bloques con fondo de color por nivel (ok=verde, aviso=amarillo, peligro=rojo);
# texto oscuro siempre legible sobre la barra verde de tmux.
# Mismos umbrales que tools/monitor-recursos.sh. Solo lectura, cada 5s.
RAMG=$(awk '/MemAvailable/{printf "%.1f",$2/1048576}' /proc/meminfo)
RAMF=$(awk '/MemAvailable/{print int($2/1048576)}' /proc/meminfo)
read -r VRAMMB TEMP <<<"$(nvidia-smi --query-gpu=memory.used,temperature.gpu --format=csv,noheader,nounits 2>/dev/null | tr -d ' ' | cut -d, -f1,2 | tr ',' ' ')"
VRAMG=$(awk -v v="${VRAMMB:-0}" 'BEGIN{printf "%.1f", v/1024}')
DERR=$(( $(du -sb "$HOME/.local/state/strata/spill" 2>/dev/null | cut -f1) / 1073741824 ))
DISC=$(df --output=avail -BG / 2>/dev/null | tail -1 | tr -d ' G')

seg(){ # nivel(0 ok,1 aviso,2 peligro) texto
  case "$1" in
    2) printf '#[bg=red,fg=white,bold] %s #[default]' "$2";;
    1) printf '#[bg=yellow,fg=black,bold] %s #[default]' "$2";;
    *) printf '#[bg=green,fg=black,bold] %s #[default]' "$2";;
  esac
}
n_ram=0; [ "$RAMF" -lt 4 ] && n_ram=1; [ "$RAMF" -lt 2 ] && n_ram=2
n_vram=0; [ "${VRAMMB:-0}" -gt 11500 ] 2>/dev/null && n_vram=2
n_tmp=0; [ "${TEMP:-0}" -gt 83 ] 2>/dev/null && n_tmp=2
n_der=0; [ "${DERR:-0}" -gt 20 ] && n_der=1; [ "${DERR:-0}" -gt 28 ] && n_der=2
n_dis=0; [ "$DISC" -lt 15 ] 2>/dev/null && n_dis=1; [ "$DISC" -lt 8 ] 2>/dev/null && n_dis=2
seg $n_ram "RAM ${RAMG}G"
seg $n_vram "VRAM ${VRAMG}G"
seg $n_tmp "${TEMP:-?}C"
seg $n_der "DER ${DERR}/32G"
seg $n_dis "DIS ${DISC}G"
