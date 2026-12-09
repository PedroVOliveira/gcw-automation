# Controle de sessão na fronteira entre runs

---
status: accepted
---

Os comandos de controle durante uma execução ativa — **Pausar**, **Parar** (gracioso) e **Aplicar alterações** (troca de `Workflow`, `Character`, dificuldade ou `Keybindings` sem fechar o navegador) — atuam de acordo com o estado da partida:

- **Dentro de uma partida (`isInMatch`)**: atuam na **fronteira entre runs**, ou seja, após a conclusão da fase atual no retorno ao lobby/sala. Apenas o segundo clique em Parar (**Forçar parada agora**) interrompe o combate em andamento imediatamente.
- **Fora de uma partida (lobby, sala ou preparo `prepareRoom`)**: atuam **imediatamente**, interrompendo o preparo ou impedindo o início de uma nova partida sem obrigar o usuário a esperar uma run que ainda não começou.

## Considered Options

- **Pausa e troca imediatas no meio do combate**: rejeitado porque exigiria checagens de pausa/troca espalhadas por todo o `CombatEngine` e em cada `Workflow`, aumentando a complexidade e o risco de deixar o personagem em estado inconsistente no meio de uma fase.
- **Reiniciar o navegador a cada troca de configuração**: rejeitado porque fechar e reabrir o navegador a cada mudança de mapa ou `Character` adiciona atrito e tempo morto desnecessário.

## Consequences

- `CombatEngine` continua sem pausar no meio do combate (respondendo apenas a `isAborted()` para parada forçada), enquanto as etapas fora de partida (`prepareRoom`, configuração da sala e início da partida) verificam pedidos de pausa, parada graciosa ou reconfiguração antes de iniciar uma nova run.
- O navegador permanece aberto enquanto a sessão estiver ativa (`Executando`, `Pausando`, `Pausado` ou `Parando`), e só é encerrado quando `maxRuns` termina, quando a parada graciosa conclui a run atual ou quando o usuário aciona **Forçar parada agora**.
- Ao trocar `Workflow` ou `Character` via **Aplicar alterações**, o runner retorna ao lobby, prepara a nova sala (`prepareRoom`) e reinicia o contador de `maxRuns` para o novo alvo.
