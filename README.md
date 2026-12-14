# Swarm Pi — Bloque 1 (pelotón Pi)

© 2026 Israel Vargas. Licencia: ver `LICENCIA-BSL.txt` (borrador BSL 1.1).

Un entorno mínimo para que varias sesiones de **Pi** trabajen en conjunto **sin pagar peaje entre rotaciones**: una extensión librera que guarda y restaura la foto KV de cada sesión, un buzón por sesión con actas durables, un mensajero (empujón) que despierta por tmux, un slot único por casa y un arranque determinista.

Nació en producción real (videos diarios, hardware limitado): entre rotaciones el motor tardaba 33–150 s releeando contextos enteros; con bins montados el primer prompt reusa ~99.9% en ~0.5 s.

## Requisitos (tú traes el motor)
- **Pi** instalado (`~/.pi/agent`).
- **Un motor local en `:8087`** con API de guardar/restaurar KV por slots:
  - **Strata** (probado en producción aquí; es el adaptador incluido en esta versión).
  - **llama.cpp**: adaptador **en spike** (S41) — todavía no incluido; no lo des por sentado hasta que el spike confirme el calce.
  - Sin API de snapshots (Ollama/LM Studio/vLLM): la extensión degrada a frío honesto asentado — funciona como buzón/portero, sin montaje de fotos.
- `node` en PATH, `tmux`, `systemd --user` (opcional, para arranque/empujón permanentes).

## Instalación
```bash
./instalar.sh --casa /ruta/a/tu-casa --nombre mi-casa --batuta <sesion-batuta.jsonl> --panel
```
Idempotente. Respalda tu `settings.json` antes de registrar la extensión. No toca sesiones vivas ni historiales existentes.

## Verificación rápida
1. Abre Pi en tu casa y escribe «hola»: la extensión debe montar/guardar sin errores rojos.
2. **Arranca el empujón ANTES de depositar la primera tarea** a un buzón recién creado (si no, la toma como base y no la empuja — comportamiento por diseño anti-backlog). Deposita la tarea en `.swarm/inbox/<sesion>.jsonl`: el agente la toma, trabaja y deja acta en `.swarm/entregados/`.
3. Segundo mensaje inmediato: el pie de la sesión muestra reuso ~99% (sin releída).

## Qué NO trae
- El motor (ni binarios de modelos): es tuyo, se declara como requisito.
- Soporte garantizado: esto se entrega tal cual; la instalación acompañada se contrata aparte.
- Otros arneses (OpenCode/Hermes): son bloques posteriores (S41), no parte de este paquete.

## Intento declarado
Que nadie con hardware limitado tenga que batallar el peaje entre rotaciones porque no tiene el entorno adecuado. Si las grandes plataformas lo vuelven común mañana, bueno: alguien empezó en 2026.
