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
│   │   ├── queue.js          # fila, cronômetro, pausa e saldo
│   │   ├── store.js          # banco (Turso na nuvem ou arquivo local): saldos, travas
│   │   ├── mercadopago.js    # Pix e webhook
│   │   └── config.js
│   └── public/               # index.html, app.js, styles.css
├── agent/                    # AGENTE (roda no PC do jogo)
│   ├── .env.example
│   ├── agent.js              # consulta o site a cada 2 s
│   └── moonlightweb.js       # cria/revoga o convite (link + PIN)
└── test/                     # testes automáticos (fluxo e promoções)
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
   Aparecem o cronômetro, um PIN falso e o código de saldo. Para ver a fila andando, abra uma janela anônima e entre como outra pessoa.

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
2. Publique o site com HTTPS e **uma única instância**. No Render, configure o Turso (abaixo).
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

## Versão 1.2: teste grátis e Indique e Ganhe

### Como atualizar (com o console vazio)

1. Copie o conteúdo do zip sobre o seu repositório (os `.env` não vêm no zip).
2. ```bat
   npm install
   npm test
   git add .
   git commit -m "Versao 1.2: teste gratis e indicacao"
   git push
   ```
3. No Render não há variável nova obrigatória. O Turso é atualizado sozinho na primeira partida
   (colunas `ref_code` e `referrals`, tabela `claims`); os saldos são mantidos.
4. O agente não mudou desde a 1.1.
5. **Confira o IP:** entre na fila pelo celular no 4G e procure `Entrada na fila, IP ...` nos logs do Render.
   O começo do número deve bater com o que um site de "meu IP" mostra no mesmo celular.

### Variáveis opcionais

| Variável | Padrão | Para quê |
|---|---|---|
| `TRIAL_ENABLED` | 1 | 0 desliga o teste grátis |
| `TRIAL_LIMIT_BY_IP` | 1 | um teste por IP (use 0 só para testar no seu PC) |
| `TRIAL_CONNECT_SECONDS` | 90 | prazo para conectar antes de o teste se perder |
| `REFERRAL_BONUS_MINUTES` | 10 | bônus de quem indicou |

### Regras do teste grátis

- Exige e-mail. Vale uma vez por e-mail, navegador e IP. Só é gasto quando o cliente clica em "Começar agora".
- O minuto começa quando o cliente conecta no console. Não pode ser pausado nem vira saldo.
- Se o console falhar (não abrir ou o PC cair), o cliente pode tentar de novo.

### Regras da indicação

- O link é `https://seu-site/?ref=CODIGO`. Aparece para quem já usou o site naquele navegador, ou depois de consultar o saldo.
  O código do link é diferente do código secreto do saldo.
- O bônus sai quando o primeiro Pix do indicado é aprovado (webhook ou consulta automática) e o acesso é entregue.
  Se o acesso falhar e o Pix for estornado, não há bônus.
- Não vale para o mesmo e-mail, IP ou navegador de quem indicou, nem de alguém que já pagou.

### Limites das travas

- O e-mail não é verificado. Quem trocar de e-mail, navegador **e** rede consegue outro teste.
- Redes móveis e Wi-Fi compartilhado dividem IP: às vezes um cliente legítimo será barrado.
- Um bônus de 10 min pode sair de uma compra de R$ 4,99 feita por uma segunda pessoa (ou segunda conta).
  Se houver abuso, reduza `REFERRAL_BONUS_MINUTES`.

## Configurar o Turso no Render (desde a versão 1.1)

Faça quando não houver ninguém jogando nem na fila.

### 1. Criar o banco no Turso (guarda os saldos)

1. Crie uma conta em https://turso.tech e um banco de dados (ex.: `aluguel-console`), na região mais próxima do seu serviço no Render.
2. Copie a **URL** (começa com `libsql://`) e gere um **token** com permissão de leitura e escrita.
3. Não precisa criar tabelas: o site cria sozinho na primeira vez.

### 2. Variáveis no Render (aba Environment), antes de enviar o código

```
TURSO_DATABASE_URL=libsql://seu-banco.turso.io
TURSO_AUTH_TOKEN=seu_token
CUSTOM_PRICE_PER_MIN=0.70
```

Mantenha as que você já tinha. **Nunca** coloque o token no GitHub.

### 3. Enviar os arquivos ao GitHub

Extraia o zip novo por cima de uma cópia do seu repositório (os arquivos `.env` não vêm no zip).
Se você alterou algum arquivo por conta própria, compare antes, pois ele será substituído.

```bat
git clone https://github.com/SEU_USUARIO/SEU_REPOSITORIO.git
cd SEU_REPOSITORIO
rem copie aqui o CONTEÚDO da pasta aluguel-console do zip, substituindo os arquivos
npm install
npm test
git status
git add .
git commit -m "Versao 1.1: tempo personalizado, pausa e saldo"
git push
```

Sem Git: no GitHub, **Add file > Upload files** e arraste `server`, `agent`, `test`, `package.json`,
`package-lock.json` e `README.md` (não envie `node_modules` nem `.env`).

### 4. Conferir o Render

- Build Command: `npm install` | Start Command: `npm run site`
- Se o deploy não começar sozinho: **Manual Deploy > Deploy latest commit**.
- Nos logs deve aparecer **`Banco: Turso (nuvem)`**. Se aparecer `arquivo local`, os saldos serão apagados.

### 5. Atualizar o PC

Feche o agente, substitua a pasta `agent` pela nova (mantendo o seu `agent\.env`) e abra o `iniciar-agente.bat`.
**Este passo é obrigatório:** o agente antigo não informa se o cliente está conectado.

### 6. Testar

Compre, pause, anote o código, faça **Manual Deploy** de novo e consulte o saldo: ele deve continuar lá.

## Saldo guardado

- Cada compra gera um código `XXXX-XXXX-XXXX`, mostrado na tela do cronômetro. Quem tem o código usa o saldo.
- Sobras menores que 10 segundos são descartadas.
- Cliente perdeu o código? No console SQL do Turso:
  `SELECT code, seconds, updated_at FROM vouchers WHERE email = 'cliente@email.com' AND mode = 'production';`
  Confirme que é a mesma pessoa (por exemplo, pelo comprovante Pix) antes de enviar.
- Se editar um saldo direto no banco, reinicie o serviço no Render (sem ninguém jogando).
- Saldos de teste e de produção são separados.

## Preços

Pacotes em `server/packages.json`. Tempo personalizado: `CUSTOM_PRICE_PER_MIN`, `CUSTOM_MIN_MINUTES`, `CUSTOM_MAX_MINUTES`.
A R$ 0,60/min, 30 min sairiam por R$ 18,00, menos que o pacote de R$ 19,90; por isso o padrão é R$ 0,70.

## Como o sistema se comporta

| Situação | O que acontece |
|---|---|
| Não pagou em 2 min | Perde a vez; o Pix é cancelado (se já foi pago, estornado) |
| Agente ou MoonlightWeb fora do ar | Site mostra "Console offline" e não gera Pix |
| Pagou e o convite não saiu em 90 s | Pix estornado e saldo usado devolvido |
| Cliente clicou em Pausar | Derruba o stream, guarda o saldo e chama o próximo |
| Stream caiu por 60 s | Encerra e guarda o saldo contado até a queda |
| Pagou e nunca entrou no stream, com o site fechado | Após 120 s, guarda o saldo |
| Internet do PC caiu durante a sessão | Agente encerra em 45 s; o site guarda o saldo em 60 s |
| Estorno falhou (ex.: sem saldo) | Nova tentativa a cada 10 s; aparece "ATENÇÃO" na janela do site |

O cronômetro começa quando o PIN é entregue, poucos segundos depois do pagamento.

## Cuidados antes de abrir ao público

- **Modo teste nunca vai para a internet:** qualquer um joga de graça pelo botão de simular.
- O cliente vê o que está na tela do seu PC. Use um usuário do Windows só para isso, sem e-mail, banco ou senhas salvas.
- Deixe `MW_CONTROLE=gamepad`. Com `full`, o cliente controla teclado e mouse.
- Se o agente for fechado à força no meio de uma sessão, ninguém derruba o cliente até ele voltar.
- Confira os termos dos jogos e lojas: a Steam e muitos jogos proíbem uso comercial sem licença própria.
- Mantenha o PC sem suspender e use `iniciar-agente.bat`.
