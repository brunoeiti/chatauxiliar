# ChatAuxiliar

Aplicação Node.js para cadastro e gerenciamento de usuários. Cada cadastro cria uma agenda dedicada no Google Calendar, compartilha essa agenda com o e-mail do usuário com permissão de **editor** e guarda os identificadores no perfil.

## Funcionalidades

- Cadastro com nome, e-mail, telefone e senha.
- Criação e compartilhamento automático da agenda durante o cadastro.
- Login e logout com sessão em cookie assinado e `HttpOnly`.
- Visualização e edição de nome, e-mail e telefone.
- Alteração de senha mediante confirmação da senha atual.
- Transferência da permissão da agenda quando o e-mail é alterado.
- Persistência local em SQLite, incluindo ID da agenda, regra de acesso e histórico do chat.
- Chat autenticado com OpenAI Agents SDK, OpenRouter e tools da agenda.
- Consulta de eventos por dia ou semana e criação, edição e remoção de horários pelo chat.
- Senhas protegidas com bcrypt, proteção CSRF e cabeçalhos de segurança.

## Requisitos

- Node.js **22.13 ou superior** (o banco usa o módulo nativo `node:sqlite`).
- Uma conta no Google Cloud com a **Google Calendar API** habilitada.
- Uma conta de serviço e sua chave JSON.
- Uma chave do [OpenRouter](https://openrouter.ai/) para usar o chat.

## Instalação

```bash
npm install
cp .env.example .env
```

Edite o `.env`:

```dotenv
PORT=3000
NODE_ENV=development
SESSION_SECRET=uma-chave-aleatoria-longa-e-privada
DATABASE_PATH=./data/chatauxiliar.sqlite
GOOGLE_SERVICE_ACCOUNT_FILE=./credentials/google-service-account.json
GOOGLE_CALENDAR_TIME_ZONE=America/Sao_Paulo
OPENROUTER_API_KEY=sua-chave-do-openrouter
OPENROUTER_MODEL=nvidia/nemotron-3.5-super-vl:free
OPENROUTER_SITE_URL=http://localhost:3000
```

Coloque a chave da conta de serviço no caminho indicado por `GOOGLE_SERVICE_ACCOUNT_FILE`. O diretório `credentials/`, o `.env` e os bancos SQLite estão excluídos do Git.

Como alternativa, use `GOOGLE_SERVICE_ACCOUNT_JSON` com o conteúdo JSON em uma única linha e entre aspas simples. Não compartilhe nem versione essa chave.

## Configuração do Google Calendar

1. No [Google Cloud Console](https://console.cloud.google.com/), selecione ou crie um projeto.
2. Ative a **Google Calendar API**.
3. Em **IAM e administrador > Contas de serviço**, crie uma conta de serviço.
4. Crie uma chave JSON para essa conta e salve-a no caminho configurado.
5. Execute o cadastro normalmente. Não é necessário configurar OAuth nem delegação em todo o domínio: a agenda pertence à conta de serviço e recebe uma regra ACL do tipo `user`, função `writer`, para o e-mail cadastrado.

> Se houver restrições de compartilhamento externo no Google Workspace, um administrador deverá permitir o compartilhamento da conta de serviço com os domínios dos usuários.

A aplicação cria uma **agenda secundária dedicada**, não a agenda principal do usuário. O Google envia a notificação de compartilhamento e o usuário também encontra o link no perfil.

## Chat com agente

Depois do login, clique em **Conversar com o assistente** no perfil ou acesse `/chat`. O agente é executado pelo **OpenAI Agents SDK**, usando a API Chat Completions do OpenRouter e o modelo `nvidia/nemotron-3.5-super-vl:free`.

Cinco tools ficam disponíveis:

- `consultar_agenda_dia`: lista os eventos de uma data.
- `consultar_agenda_semana`: lista a semana de segunda a domingo.
- `criar_bloco_horario`: cria uma faixa livre (`transparent`) ou bloqueada (`opaque`). Todo bloco livre exige atendimento `online`, `presencial` ou `ambas`.
- `editar_bloco_horario`: altera horário, título, descrição, disponibilidade ou modalidade.
- `remover_bloco_horario`: remove um evento após confirmação explícita na conversa.

Exemplos de comandos:

```text
O que tenho na agenda hoje?
Mostre minha agenda desta semana.
Bloqueie amanhã das 14h às 15h para concentração.
Marque sexta-feira das 10h às 11h como livre para atendimento online.
Altere o bloco das 14h para as 16h e disponibilize atendimento presencial e online.
Remova o horário bloqueado de amanhã à tarde.
```

A modalidade dos blocos livres aparece na descrição do evento e fica em `extendedProperties.private.modalidade`, permitindo sua leitura estruturada nas próximas consultas. Ao bloquear um horário anteriormente livre, essa informação é removida.

As tools não aceitam `calendarId` como entrada: o servidor fixa a agenda do usuário autenticado, impedindo que uma conversa selecione a agenda de outro usuário. O histórico e as mensagens ficam no SQLite e **Nova conversa** apaga ambos. O modelo gratuito pode ter limites temporários de uso; nesse caso, o chat informa quando for necessário aguardar.

> As mensagens e os dados necessários das tools são enviados ao OpenRouter e ao provedor do modelo para gerar as respostas. A chave `OPENROUTER_API_KEY` permanece somente no servidor. O tracing do OpenAI Agents SDK está desativado, pois a inferência é feita pelo OpenRouter.

## Execução

```bash
npm run dev
```

Abra [http://localhost:3000](http://localhost:3000). Em execução normal, sem recarregamento automático:

```bash
npm start
```

O banco é criado automaticamente em `data/chatauxiliar.sqlite`.

## Testes

```bash
npm test
```

Os testes usam SQLite em memória, um agente e um serviço Google simulados; nenhuma agenda real é criada e nenhuma chamada ao OpenRouter é necessária.

## Comportamento em falhas

- Se a criação ou o compartilhamento da agenda falhar, o usuário não é cadastrado.
- Se o compartilhamento falhar depois da criação, a aplicação tenta excluir a agenda recém-criada.
- Se a gravação no banco falhar depois da criação, a aplicação também tenta remover a agenda.
- Ao alterar o e-mail, o novo acesso é criado antes da atualização local. Em seguida, a permissão do e-mail anterior é removida. Se essa remoção falhar, a interface avisa para revisar as permissões no Google Agenda.

## Estrutura

```text
src/
  app.js               Rotas, autenticação, CSRF, chat e controladores
  calendar-tools.js    Tools de consulta e alteração da agenda
  chat-agent.js        Agents SDK e adaptador Chat Completions do OpenRouter
  config.js            Configuração do ambiente
  database.js          SQLite e repositórios de usuários e conversas
  google-calendar.js   Autenticação e operações do Google Calendar
  server.js            Inicialização do servidor
  validation.js        Validação e normalização dos dados
views/                  Páginas EJS
public/                 Estilos da interface
test/                   Testes de integração
```

Para produção, defina um `SESSION_SECRET` forte, use `NODE_ENV=production` e HTTPS. Com `NODE_ENV=production`, o cookie de sessão só é enviado em conexões seguras.
