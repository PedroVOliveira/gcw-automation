# StateSensor em camadas (DOM-first + Canvas) com inputs reais

---
status: accepted
---

Os `Workflow`s observam o jogo através de um `StateSensor` em camadas — priorizando elementos DOM/HUD para lobby, menus, modais e barras, e recorrendo à amostragem visual de regiões do `<canvas>` apenas onde a gameplay não expõe DOM — e interagem estritamente via eventos reais de teclado e mouse do Playwright.

## Considered Options

- **Visão computacional pura (screenshots/OpenCV para tudo)**: rejeitado por ser mais lento, mais sensível a escala/resolução e desnecessário para telas de lobby e menus baseados em DOM.
- **Injeção direta de estado ou pacotes de rede**: rejeitado por violar a fronteira de automação E2E de interface e acoplar o projeto a detalhes internos instáveis do cliente/servidor.
