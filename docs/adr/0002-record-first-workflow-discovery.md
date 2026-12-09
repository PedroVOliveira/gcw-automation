# Descoberta de workflows baseada em gravação (`RunRecording`)

---
status: accepted
---

Antes de codificar qualquer `Workflow`, o fluxo é descoberto gravando uma ou mais execuções manuais completas — do lobby ao início da partida, combate, retorno ao lobby e reinício — via comando `record`, gerando uma `RunRecording` local (gitignored e com credenciais/tokens mascarados).

## Considered Options

- **Deduzir seletores e fases manualmente antes de rodar**: rejeitado porque o GC Web tem mecânicas parcialmente implementadas e diferentes do Grand Chase clássico, o que geraria suposições frágeis e retrabalho.
- **Usar apenas `playwright codegen`**: rejeitado porque não captura o ciclo completo de telemetria de jogo (amostras de `<canvas>`, timeline contínua de teclas mantidas pressionadas e eventos passivos de rede/WebSocket).
