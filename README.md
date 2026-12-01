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
- Integração com WhatsApp Web via Baileys, QR Code no perfil e reconexão automática.
- Respostas pelo WhatsApp com memória isolada por contato e as mesmas tools da agenda para o profissional.
- Agente separado para clientes, com acesso somente a horários livres e modalidades, sem dados privados do calendário.
- Caixa de entrada no portal com lista de clientes, histórico e resposta manual pelo profissional.
- Pausa de 10 minutos da IA por contato após mensagem manual, preservando o contexto durante a pausa.
- Desvinculação do WhatsApp com remoção das credenciais e preservação do histórico unificado no portal.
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
WHATSAPP_AUTH_PATH=./data/whatsapp-auth
BAILEYS_LOG_LEVEL=warn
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

## WhatsApp com Baileys

O perfil inicia automaticamente a conexão e apresenta o QR Code quando ainda não existe uma conta vinculada:

1. Confirme que o telefone do perfil é o mesmo da conta WhatsApp que será conectada.
2. No celular, abra **WhatsApp > Aparelhos conectados > Conectar aparelho**.
3. Escaneie o QR exibido no perfil. O código é atualizado pelo Baileys enquanto necessário.
4. Após o vínculo, o perfil mostra o número conectado e o botão **Desvincular WhatsApp**.

As credenciais são salvas por usuário em `data/whatsapp-auth/` e restauradas quando o servidor reinicia. Esse diretório está fora do Git e deve ser tratado como sensível. Se a conexão cair, uma nova tentativa é feita automaticamente. Alterar o telefone do perfil desvincula o WhatsApp. Uma divergência de números só é recusada quando o Baileys fornece um telefone verificável; identidades exclusivamente LID ou temporariamente indisponíveis não causam logout.

O assistente processa mensagens de texto de conversas privadas recebidas pelo número conectado. A conversa enviada para o **próprio número** usa o agente completo, compartilha a memória com o chat do portal e aparece na página web com o marcador **WhatsApp**, atualizado automaticamente. As respostas do bot são identificadas para não serem processadas novamente como entrada.

Mensagens de **clientes** iniciam um chat separado com o assistente virtual do profissional, identificado pelo nome cadastrado. Esse agente usa memória própria por contato, consulta disponibilidade por dia ou semana, ordena horários próximos do solicitado e oferece alternativas quando necessário. Ele não cria, edita ou remove eventos. Identidades LID, telefone e sufixos de dispositivo são mapeadas para o número canônico, mantendo uma única conversa, memória e pausa por celular.

A tool pública retorna exclusivamente início, fim e modalidade dos horários livres. Títulos, descrições, IDs, participantes, bloqueios e demais dados do calendário são descartados no servidor e não chegam ao modelo de IA. Intervalos ocupados são usados apenas internamente para evitar oferta de conflitos.

### Central de atendimentos

A página `/atendimentos` lista os clientes, o histórico e a última mensagem de cada conversa. O profissional pode abrir um atendimento e responder manualmente pelo portal; a mensagem é enviada pela conexão Baileys vinculada.

Quando o profissional envia uma mensagem diretamente ao cliente, pelo WhatsApp ou pelo painel:

1. A IA é pausada por **10 minutos** somente naquele contato.
2. Uma resposta automática que ainda estiver sendo gerada é cancelada.
3. A mensagem profissional entra no histórico como uma resposta anterior do assistente.
4. Mensagens do cliente recebidas durante a pausa são armazenadas e adicionadas ao contexto, mas não recebem resposta automática.
5. Na próxima mensagem após o término da pausa, o agente usa todo esse contexto para responder.

Respostas enviadas pelo próprio bot são identificadas por ID e assinatura para não serem confundidas com uma mensagem manual. O painel é atualizado automaticamente e mostra o tempo de pausa restante. Esses atendimentos não aparecem no histórico unificado do chat pessoal `/chat`.

O console registra o texto recebido e o respectivo remetente, mensagens próprias para outros contatos ignoradas e cada resposta efetivamente enviada. Os textos dessas conversas são dados sensíveis; ajuste ou desative os logs antes de usar em um ambiente compartilhado.

São ignorados:

- Grupos, status, canais e transmissões.
- Mensagens enviadas pelo próprio dispositivo para outros contatos e respostas do próprio bot, evitando loops.
- Eventos de histórico e mensagens com mais de cinco minutos.
- Mensagens duplicadas, por meio de identificadores persistidos.

**Importante:** somente a conversa do próprio profissional pode alterar a agenda. Clientes recebem exclusivamente horários livres e modalidades, sem acesso de escrita nem a outros dados do calendário. Ao desvincular, as credenciais e as memórias separadas dos clientes são apagadas; o histórico unificado do próprio número permanece no portal.

O Baileys é uma biblioteca não oficial, sem afiliação ou endosso do WhatsApp. Revise os termos da plataforma, use por sua conta e risco e não envie spam nem mensagens automatizadas em massa.

### Reconexão após o QR

O código `515` logo após a leitura do QR faz parte do pareamento: o WhatsApp exige um novo socket para concluir a autenticação. A aplicação aguarda a gravação das credenciais e reconecta automaticamente. Um `401` temporário nos 30 segundos seguintes também é tratado como parte dessa sincronização, sem apagar a sessão. Não remova os arquivos de autenticação nem gere outro QR enquanto essa reconexão estiver em andamento.

As consultas iniciais opcionais do Baileys (`fireInitQueries: false`) ficam desativadas para evitar falhas de `fetchPrivacySettings()` durante reconexões. Isso não impede autenticação, recebimento ou envio de mensagens, e não exige um novo pareamento. A conexão usa a linha estável `6.7.x` e a identidade de navegador `Chrome`, compatível com o WhatsApp Web. A revisão do protocolo é resolvida dinamicamente com `fetchLatestWaWebVersion`, usando a versão do repositório como fallback para evitar rejeições `405/client_too_old`.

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

Os testes usam SQLite em memória, agente, sockets e serviço Google simulados; nenhuma agenda real é criada, nenhuma chamada ao OpenRouter é necessária e nenhuma conta WhatsApp é vinculada.

## Comportamento em falhas

- Se a criação ou o compartilhamento da agenda falhar, o usuário não é cadastrado.
- Se o compartilhamento falhar depois da criação, a aplicação tenta excluir a agenda recém-criada.
- Se a gravação no banco falhar depois da criação, a aplicação também tenta remover a agenda.
- Ao alterar o e-mail, o novo acesso é criado antes da atualização local. Em seguida, a permissão do e-mail anterior é removida. Se essa remoção falhar, a interface avisa para revisar as permissões no Google Agenda.

## Estrutura

```text
src/
  app.js               Rotas, autenticação, CSRF, chat e controladores
  availability-tools.js Tool pública restrita a horários livres e modalidades
  calendar-tools.js    Tools de consulta e alteração da agenda
  chat-agent.js        Agent completo do profissional via OpenRouter
  client-chat-agent.js Agent público de disponibilidade para clientes
  config.js            Configuração do ambiente
  database.js          SQLite e repositórios de usuários e conversas
  google-calendar.js   Autenticação e operações do Google Calendar
  server.js            Inicialização do servidor
  validation.js        Validação e normalização dos dados
  whatsapp.js          Conexões Baileys, QR e mensagens por contato
views/                  Páginas EJS
public/                 Estilos da interface
test/                   Testes de integração
```

Para produção, defina um `SESSION_SECRET` forte, use `NODE_ENV=production` e HTTPS. Com `NODE_ENV=production`, o cookie de sessão só é enviado em conexões seguras.
