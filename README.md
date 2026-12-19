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

## Huequitos ya pisados (detalles que cuestan horas si no los sabes)

- **El slot se libera cuando el turno se asienta, no a mano.** Si una sesión Pi espera *en primer plano* el resultado de otra sesión Pi hija, se empata consigo misma: ella retiene el slot (late cada 30 s) y la hija queda en fila hasta 10 minutos. Regla: quien delega deposita en el buzón y asienta su turno; el mensajero —un proceso externo, no un Pi— despierta al siguiente. Para lanzar Pi hijos (pruebas, scripts), usa un proceso desprendido (`setsid`/`nohup`) o un supervisor que no sea un turno Pi.
- **El modelo no aprende entre sesiones.** Que delegue bien no es conciencia permanente: es la instrucción escrita en la tarea de *ese* turno. Repite las reglas de operación en cada sobre; la extensión impone la fila y avisa en pantalla, pero no puede impedir que un agente improvise un hijo en primer plano fuera del buzón.
- **Un pane es solo una terminal; la identidad es el archivo de sesión + el cwd.** Recrear un trabajador = respawn con ruta absoluta de `pi`, su sesión exacta y su carpeta de rol. Los títulos y el índice del pane son cosmética.
- **El servidor tmux nacido de systemd no hereda tu PATH ni tu DISPLAY.** Panes nuevos sin `pi` en PATH (error 127) o sin poder leer el portapapeles. Fíjalo en tu `tmux.conf` con `set-environment -g PATH ...` y `set-environment -g DISPLAY ...`, y usa rutas absolutas en los scripts de arranque.
- **El mensajero no se traga errores en silencio.** Si un sobre llega malformado, el empujón repara solo lo mecánico (el destino, deducido del buzón), jamás adivina el payload, y devuelve el sobre al emisor **una sola vez** con la plantilla correcta. Un candado singleton impide que dos mensajeros compartan el mismo cursor. Y append-only: las correcciones se apendizan como líneas nuevas, nunca editando en sitio (el mensajero lleva índice por conteo de líneas y no relee lo reemplazado).

## Disco y desgaste (léelo antes de instalar)
- Cada turno guardado reescribe el bin KV de la sesión completo en disco: cientos de MB a varios GB según el largo del contexto. En una casa ocupada eso es carga de escritura continua sobre tu SSD — es el precio del peaje ahorrado. Vigila el espacio libre para bins (uno por sesión, crecen con el contexto; poda los de sesiones muertas) y el desgaste con SMART (`Percentage Used`).
- Si la luz se corta a mitad de un guardado, ese bin puede quedar incompleto: el siguiente turno relee frío (asentado, sin romperse) y el historial (`.jsonl`) queda intacto.
- Bins, buzón y estado viven como archivos planos en tu disco; la extensión no sube nada a ningún servidor.

## Qué NO trae
- El motor (ni binarios de modelos): es tuyo, se declara como requisito.
- Soporte garantizado: esto se entrega tal cual; la instalación acompañada se contrata aparte.
- Otros arneses (OpenCode/Hermes): son bloques posteriores (S41), no parte de este paquete.

## Intento declarado
Que nadie con hardware limitado tenga que batallar el peaje entre rotaciones porque no tiene el entorno adecuado. Si las grandes plataformas lo vuelven común mañana, bueno: alguien empezó en 2026.

## Want it ready-made?

The code in this repo is free (BSL) — take it and run it yourself.

If you would rather have the whole system already assembled (batuta + panes + prompts), with installation guidance and support from the author, the curated skill is on Agensi: https://agensi.io/skills/local-pi-agent-team-without-re-read-tolls-v1-solo-pi ($14.99, v1 = Pi only; the OpenCode adapter, when validated, comes as a free update for v1 buyers).

## What's free / what's paid

- **Free here:** Block 1 code — Pi extension (hard porter), mailbox, pusher, monitor, panel.
- **Paid (Agensi skill):** the curated ready-to-run system, installation guidance, support, and updates.
- **Roadmap (no date promised):** OpenCode adapter — included free for v1 buyers when validated; new buyers will see the updated price then.

¿Quieres ya armado + soporte? Está en Agensi: https://agensi.io/skills/local-pi-agent-team-without-re-read-tolls-v1-solo-pi
