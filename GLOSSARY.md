# GCW Automation

Automação E2E extensível para o Grand Chase Web (`game.grandchaseweb.com.br`), organizada em núcleo reutilizável e fluxos plugáveis de missões e farm.

## Language

**Character**:
Um personagem jogável da conta, com identidade, classe e `CombatProfile` próprio.
_Avoid_: Boneco, herói, char, avatar

**CombatProfile**:
A configuração declarativa de combate de um `Character` (teclas de movimento, combo, prioridades de skills, cooldowns e poções), com gancho opcional para mecânicas específicas.
_Avoid_: Script de boneco, macro de skill, preset

**CombatEngine**:
O motor compartilhado que traduz um `CombatProfile` e o estado lido pelo `StateSensor` em inputs reais de teclado e mouse durante uma luta.
_Avoid_: Bot de luta, loop de ataque

**StateSensor**:
A camada de observação do jogo que identifica a tela atual, HUD, fase e resultado de partida usando DOM como fonte primária e amostragem visual de `<canvas>` como fallback.
_Avoid_: Scraper, OCR, detector avulso

**Workflow**:
Um fluxo automatizado de objetivo único no jogo (ex.: Covil de Berkas, Missão do Despertar, Missão de Classe), composto por estados observáveis e ações determinísticas.
_Avoid_: Script, bot, macro, fluxo

**ExecutionPlan**:
A fila sequencial de execuções na mesma conta, definindo quais pares de `Character` e `Workflow` rodar e sob qual condição de parada.
_Avoid_: Job, playlist, rotina, batch

**RunRecording**:
Uma captura estruturada do ciclo completo jogado manualmente (início no lobby, partida, retorno ao lobby e reinício) usada para descobrir o comportamento real do jogo antes de codificar um `Workflow`.
_Avoid_: Log, gravação, dump, trace avulso

**Keybindings**:
O mapeamento de teclas de movimento e de poções (HP e MP, incluindo ativação/desativação) definido pelo usuário para sobrescrever o padrão do `CombatProfile`.
_Avoid_: Atalhos, hotkeys, preset de teclas

**UserSettings**:
As preferências persistidas do usuário no aplicativo, reunindo `Keybindings`, preferências de áudio do jogo (volume e mudo), última configuração do painel e estado de exibição do tutorial.
_Avoid_: Config avulsa, cache, state do painel

**Modo Segundo Plano**:
Estado em que a automação segue rodando enquanto o usuário faz outras tarefas, acompanhada por uma **Mini Janela** flutuante com o status e os controles essenciais no lugar do painel completo.
_Avoid_: Modo minimizado, background, modo oculto
