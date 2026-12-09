# Playwright com perfil persistente em modo visível

---
status: accepted
---

O projeto usa **Playwright + TypeScript** com navegador Chromium em modo visível (`headed`) e `launchPersistentContext`, onde o usuário realiza o login manualmente uma única vez e os `Workflow`s reutilizam a sessão autenticada.

## Considered Options

- **Playwright com login automatizado por credenciais**: rejeitado para evitar armazenar segredos locais e quebrar diante de alterações de autenticação, 2FA ou verificações anti-bot.
- **Extensão de navegador / userscript**: rejeitado por acoplamento frágil ao ciclo de vida da aba e falta de estrutura nativa de testes E2E, gravação de evidências e CLI.
- **Macro de sistema operacional (PyAutoGUI / OpenCV puro)**: rejeitado por perder acesso direto ao DOM, eventos de rede e controle preciso do navegador.
