# Aluguel de Console (fila + Pix + MoonlightWeb)

## Estrutura

```
aluguel-console/
├── package.json
├── iniciar-agente.bat        # Windows: roda o agente e reinicia se cair
├── server/                   # SITE (pode ser hospedado na nuvem)
│   ├── .env.example
│   ├── packages.json         # preços e tempos
│   ├── src/
│   │   ├── index.js          # Express + Socket.io + rotas
│   │   ├── queue.js          # fila, prazo de 2 min, cronômetro
│   │   ├── mercadopago.js    # Pix e webhook
│   │   └── config.js
│   └── public/               # index.html, app.js, styles.css
├── agent/                    # AGENTE (roda no PC do jogo)
│   ├── .env.example
│   ├── agent.js              # consulta o site a cada 2 s
│   └── moonlightweb.js       # cria/revoga o convite (link + PIN)
└── test/fluxo.test.js        # teste automático do fluxo completo
```

## Parte 1: ver funcionando hoje (sem MoonlightWeb, sem Mercado Pago)

1. Instale o **Node.js LTS** (versão 22 ou mais nova): https://nodejs.org
2. Extraia o zip, abra a pasta `aluguel-console`, clique na barra de endereço, digite `cmd` e aperte Enter.
   (Use o Prompt de Comando; o PowerShell às vezes bloqueia o `npm`.)
3. Digite:

```bat
npm install
copy server\.env.example server\.env
copy agent\.env.example agent\.env
npm run site
```

4. Abra um **segundo** `cmd` na mesma pasta:

```bat
npm run agente:simulado
```

5. No navegador: **http://localhost:3000**
6. Escolha "Teste rápido" (1 min) → **Entrar na Fila** → **Gerar Pix** → **Simular Pagamento Aprovado**.
   Aparecem o cronômetro e um PIN falso. Para ver a fila andando, abra uma janela anônima e entre como outra pessoa.

Teste automático (opcional): `npm test`

## Parte 2: ligar no MoonlightWeb de verdade

Feito para o **MoonlightWeb** de `github.com/linckosz/moonlight-web`.

1. Abra `https://localhost` no PC e confirme que você consegue jogar normalmente.
2. No admin do MoonlightWeb, ative **Internet Access** (sem isso o link só abre na sua rede).
3. Deixe o **PIN de stream** (multi-session PIN) desligado.
4. Liste os jogos/telas: `npm run agente:listar`
5. Edite `agent\.env` e preencha `MW_APP=` com um nome da lista (ex.: `MW_APP=Steam Big Picture`).
   Se o seu navegador usa outra porta, ajuste `MW_URL` (ex.: `https://127.0.0.1:8443`).
6. Feche o agente simulado (Ctrl+C) e rode `npm run agente` (ou dê dois cliques em `iniciar-agente.bat`).
7. Faça uma compra de teste e abra o link em outro aparelho (celular no 4G), com um controle.

O agente usa o **Share** do MoonlightWeb: cria um convite com link + PIN, libera o controle e,
no fim do tempo, revoga o convite, o que derruba o stream. O jogo continua aberto no PC.

## Parte 3: cobrar de verdade

1. Crie uma aplicação em https://www.mercadopago.com.br/developers e copie o **Access Token de produção**.
   Sua conta precisa ter uma chave Pix cadastrada.
2. Publique o site com HTTPS (Render, Railway, um VPS ou Cloudflare Tunnel).
   Use **uma única instância** e disco persistente (a fila fica em `server/data/state.json`).
3. Em `server/.env`:

```
PAYMENT_MODE=production
MP_ACCESS_TOKEN=seu_token
AGENT_SECRET=uma_senha_longa_e_aleatoria_com_24_ou_mais
PUBLIC_URL=https://seu-site.com.br
TRUST_PROXY=1
```

4. Em `agent\.env`: `SERVER_URL=https://seu-site.com.br` e o **mesmo** `AGENT_SECRET`.
5. No painel do Mercado Pago, cadastre o webhook `https://seu-site.com.br/api/webhooks/mercadopago`
   (evento "Pagamentos") e copie a assinatura secreta para `MP_WEBHOOK_SECRET`.
6. Faça uma compra real barata e confira também o estorno: feche o MoonlightWeb logo depois de gerar o Pix e pague.

## Como o sistema se comporta

| Situação | O que acontece |
|---|---|
| Não pagou em 2 min | Perde a vez; o Pix é cancelado (se já foi pago, estornado) |
| Agente ou MoonlightWeb fora do ar | Site mostra "Console offline" e não gera Pix |
| Pagou e o convite não saiu em 90 s | Sessão cancelada e pagamento estornado |
| Internet do PC caiu durante a sessão | O agente derruba no fim do tempo pelo próprio relógio |
| Estorno falhou (ex.: sem saldo) | Nova tentativa a cada 10 s; aparece "ATENÇÃO" na janela do site |

O cronômetro começa quando o PIN é entregue, poucos segundos depois do pagamento.

## Cuidados antes de abrir ao público

- **Modo teste nunca vai para a internet:** qualquer um joga de graça pelo botão de simular.
- O cliente vê o que está na tela do seu PC. Use um usuário do Windows só para isso, sem e-mail, banco ou senhas salvas.
- Deixe `MW_CONTROLE=gamepad`. Com `full`, o cliente controla teclado e mouse.
- Se o agente for fechado no meio de uma sessão, ninguém derruba o cliente até ele voltar (o convite expira em 1 h).
- Confira os termos dos jogos e lojas: a Steam e muitos jogos proíbem uso comercial sem licença própria.
- Mantenha o PC sem suspender e use `iniciar-agente.bat`.
