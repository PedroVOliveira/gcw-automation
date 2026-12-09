# Jogo embutido no Electron via WebContentsView e CDP local

---
status: accepted
---

No aplicativo desktop (Electron), o jogo passa a ser renderizado diretamente no palco central da janela principal usando uma `WebContentsView` nativa com sessão persistente (`persist:gcw-game`), enquanto o Playwright se conecta a ela via CDP local (`connectOverCDP`). A janela do Electron abre maximizada (`maximize()`), o jogo carrega automaticamente na abertura e permanece aberto após **Parar** ou concluir `maxRuns`, mantendo um viewport lógico de `1280x720` escalado proporcionalmente em 16:9 (`zoomFactor`) para caber em monitores grandes e notebooks de 14" sem perder a precisão dos cliques dos `Workflow`s. Os modos CLI (`pnpm run-workflow`) e web local (`pnpm ui`) continuam usando o navegador externo do sistema definido na ADR 0004 como fallback.

## Considered Options

- **Manter janela externa do Chrome/Edge (ADR 0004) e acoplar via OS**: rejeitado porque alternar entre painel e janela separada dificulta pausar, ajustar configurações e gerenciar o inventário, além de posicionamento de janelas externas ser frágil entre Windows, macOS e Linux.
- **Embutir o jogo em um `<iframe>` no HTML do painel**: rejeitado porque jogos web frequentemente bloqueiam carregamento em frame (CSP/`X-Frame-Options`), sofrem particionamento de cookies/sessão e trazem atrito com foco de teclado e automação via Playwright.
- **Carregar a `WebContentsView` sob demanda (abrir ao iniciar e fechar ao parar)**: rejeitado porque impede o usuário de fazer login antes da run ou continuar mexendo no inventário após parar o `Workflow`.
- **Redimensionamento livre do viewport do jogo sem escala `1280x720`**: rejeitado porque os `Workflow`s possuem coordenadas calibradas para `1280x720` (troca de `Character`, fechamento de slots e seleção de dificuldade).

## Consequences

- No modo desktop (Electron), não há mais dependência de Google Chrome ou Microsoft Edge instalados no sistema; o app usa o Chromium embutido do Electron e salva login na partition `persist:gcw-game` dentro de `app.getPath("userData")` (usuários existentes fazem login uma única vez na nova versão).
- O ciclo de vida da ADR 0005 passa a diferenciar modo embutido vs externo: no Electron, **Parar** (gracioso ou forçado) e fim de `maxRuns` encerram apenas o `Workflow`, mantendo a `WebContentsView` do jogo aberta e interativa; no modo externo (CLI/`pnpm ui`), o navegador continua fechando ao fim da sessão.
- Como `WebContentsView` nativa renderiza acima do DOM HTML do painel, modais do painel (como o tutorial **"Como usar"**) ocultam temporariamente a view enquanto estiverem abertos, e a gaveta inferior recolhível (Console ao Vivo / Diagnósticos em `devMode`) e o recolhimento do painel lateral redimensionam os bounds e o `zoomFactor` da view em tempo real.
- Em `devMode` no Electron, **Gravar RunRecording** passa a gravar diretamente sobre a `WebContentsView` embutida (continuando oculto para usuários finais empacotados).
