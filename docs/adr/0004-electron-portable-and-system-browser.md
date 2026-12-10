# App Desktop portátil (Electron) usando navegador do sistema

---
status: accepted
---

Para distribuir o projeto a usuários finais sem expor código-fonte, terminal ou `ip:porta`, empacotamos o Painel Visual em um app desktop portátil com **Electron** (`Windows portable .exe`, `macOS .dmg`, `Linux .AppImage`) gerado automaticamente pelo GitHub Actions, enquanto o Playwright reutiliza **Google Chrome ou Microsoft Edge já instalados na máquina** em um perfil isolado (`userData`) com fallback para o Chromium do Playwright.

## Considered Options

- **Binário portátil único abrindo aba no navegador (`127.0.0.1:4173`)**: rejeitado porque expor URL local (`ip:porta`) em aba do navegador gera atrito e confusão para usuários não técnicos.
- **Embutir binário do Chromium do Playwright dentro do pacote**: rejeitado por adicionar ~250MB por plataforma ao download sem necessidade, já que Chrome ou Edge estão presentes na maioria dos computadores.

## Consequences

- Os três modos coexistem no mesmo repositório: CLI (`pnpm run-workflow`), web local (`pnpm ui`) e app desktop (`pnpm desktop` / releases portáteis).
- `playwright` e `playwright-core` ficam em `asarUnpack` no `electron-builder.yml` para que o driver do Playwright execute fora do arquivo `.asar`.
- Quando rodado pelo Electron, `GCW_DATA_DIR` redireciona `user-data-dir/`, `recordings/` e `artifacts/` para o diretório gravável `app.getPath("userData")`.
- O app de macOS é assinado de forma ad-hoc, sem notarização (sem Apple Developer Program) e com hardened runtime desativado: o Gatekeeper bloqueia a primeira abertura até o usuário liberar o app. O `.dmg` é somente para Apple Silicon (arm64), sem build para Intel.
