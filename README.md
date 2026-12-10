# GCW Automation

Automação E2E extensível para o Grand Chase Web (`https://game.grandchaseweb.com.br/lobby.html`).

Veja o vocabulário do domínio em [GLOSSARY.md](./GLOSSARY.md) e as decisões arquiteturais em [docs/adr/](./docs/adr/).

## Setup

```bash
pnpm install
pnpm exec playwright install chromium
```

## 0. App Desktop Portátil (Windows / macOS / Linux)

Para rodar a janela desktop nativa localmente:

```bash
pnpm desktop
```

Para gerar o pacote portátil localmente (ou publicar automaticamente nas **GitHub Releases** dando push em uma tag `v*`, ex.: `git tag v0.1.0 && git push origin v0.1.0`):

```bash
pnpm dist:mac    # gera .dmg em release/
pnpm dist:win    # gera .exe portátil em release/
pnpm dist:linux  # gera .AppImage em release/
```

O app usa automaticamente **Google Chrome ou Microsoft Edge já instalados na máquina** em perfil isolado (sem tocar no perfil pessoal e sem precisar rodar `playwright install`).

### Primeira abertura no macOS

O `.dmg` publicado nas Releases é **somente para Apple Silicon** (arm64); não há build para Mac com Intel.

O app tem assinatura ad-hoc e não é notarizado pela Apple, então o macOS bloqueia a primeira abertura. Para liberar:

1. Abra o `.dmg` e arraste o **GCW Automation** para a pasta Aplicativos.
2. Abra o app. No aviso de que a Apple não pôde verificá-lo, feche sem mover para o Lixo.
3. Vá em **Ajustes do Sistema → Privacidade e Segurança**, role até **Segurança** e clique em **"Abrir Mesmo Assim"**. O botão fica disponível por cerca de uma hora após a tentativa de abrir.
4. Confirme no aviso que reaparece e autentique com a senha do Mac.

Depois disso, o app abre normalmente com duplo clique.

## 1. Painel Visual no Navegador (`pnpm ui`)

Abre a tela pré-início com seleção de mapa, personagens, dificuldade, console ao vivo e galeria de diagnósticos (`artifacts/`):

```bash
pnpm ui
```

Acesse **`http://127.0.0.1:4173`** no navegador.

## 1. Gravar uma `RunRecording` (`pnpm record`)

Abre o Chromium gerenciado pelo Playwright (`1280x720`) com perfil persistente em `user-data-dir/`:

```bash
pnpm record --workflow berkas --character lass
```

Jogue o ciclo completo (**lobby → partida → retorno ao lobby → reinício**) e pressione `Enter` ou `Ctrl+C` para salvar em `recordings/<workflow>-<character>-<timestamp>/`.

## 2. Executar um `Workflow` (`pnpm run-workflow`)

Rodar o Covil de Berkas com 1 personagem específico (`elesis`, `lire`, `arme`, `lass`, `ryan`, `ronan`):

```bash
pnpm run-workflow --workflow berkas --character lass --max-runs 2 --retries 2 --difficulty heroic
```

Rodar todos os personagens iniciais liberados em sequência (`ExecutionPlan`):

```bash
pnpm run-workflow --plan plans/berkas-starters.json
```

### Opções da CLI

- `--workflow, -w`: nome do workflow (`berkas`, `altar`, `furnace`, `extinction`)
- `--character, -c`: personagem cadastrado (`elesis`, `lire`, `arme`, `lass`, `ryan`, `ronan`)
- `--max-runs`: número de vitórias desejadas na execução (padrão: `1`)
- `--until-depleted`: roda continuamente até interrupção ou limite de falhas
- `--retries`: tentativas consecutivas de recuperação em caso de derrota/erro (padrão: `2`)
- `--difficulty`: dificuldade na sala (`heroic` = Heroico/Champion, padrão; ou `master`)
- `--keymap`: preset de teclas de movimento (`custom-pl` = `L/'/P/;`, padrão; ou `arrows` = setas do teclado)
- `--plan`: caminho para um arquivo JSON de `ExecutionPlan` com múltiplos personagens/workflows em fila

Em caso de falha ou derrota, um screenshot (`failure.png`) e o Playwright Trace (`trace.zip`) são salvos automaticamente em `artifacts/`. Pressione `Ctrl+C` a qualquer momento para encerrar soltando todas as teclas com segurança.
