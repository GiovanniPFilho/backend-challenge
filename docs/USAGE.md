# Como executar

## Pré-requisitos

Docker Engine com Compose v2 e permissão para acessar o daemon. Bun no computador não é necessário para executar pelos containers. Reserve recursos para PostgreSQL, Redis, MiniStack, Keycloak e três instâncias da aplicação.

O Compose foi preparado para avaliação local. Credenciais de exemplo são públicas e as portas publicadas ficam em 127.0.0.1. Não use essa configuração diretamente em produção.

## Subir o ambiente

Na raiz do projeto:

```bash
docker compose up --build -d
docker compose ps
docker compose logs --tail=100 init api keycloak
```

O serviço init aplica migrations em wagering e wagering_test e cria as filas. As aplicações aguardam a conclusão dessa preparação. Keycloak importa o realm de exemplo na primeira inicialização; aguarde sua inicialização antes de executar a demonstração.

Endereços:
- API: http://localhost:3000 ; réplicas: http://localhost:3001 e http://localhost:3002.
- Processo vivo: http://localhost:3000/health/live.
- Dependências prontas: http://localhost:3000/health/ready.
- Keycloak: http://localhost:8080 ; realm wagering.
- MiniStack: http://localhost:4566.

Health não exige token. Os demais endpoints exigem identidade e as permissões correspondentes.

## Teste rápido completo

```bash
curl --fail http://localhost:3000/health/live
curl --fail http://localhost:3000/health/ready
docker compose exec api bun run demo
```

A demonstração obtém tokens de serviço sem imprimi-los, abre uma carteira de exemplo com 100.00 BRL, envia BET de 25.00, repete a mesma chave e executa reconciliação. Na primeira execução, o saldo esperado é 75.00; a repetição não debita novamente.

Execuções posteriores reutilizam a carteira e criam operações novas. Portanto, o saldo depende das demonstrações anteriores; ele não é reposto silenciosamente.

Se um limite for atingido, o script respeita Retry-After e tenta novamente uma vez. Demonstrações consecutivas podem aguardar até um minuto pela reconciliação da mesma carteira.

Para demonstrar entrada pela fila, enviar WIN e consultar o resultado pelo HTTP:

```bash
docker compose exec api bun scripts/demo.ts --queue
```

Para usar outra réplica:

```bash
docker compose exec -e API_URL=http://api-2:3000 api bun run demo
```

## Executar os testes

```bash
docker compose --profile test run --rm tests
```

Esse comando executa a verificação TypeScript, testes de unidade e toda a integração. Os arquivos ficam exclusivamente em tests/, separados de src/. Os testes usam wagering_test, queues de uma conta de emulador separada e identidades locais de teste. Não apontam para wagering, o banco da demonstração.

Comandos específicos:

```bash
docker compose --profile test run --rm tests bun run test:unit
docker compose --profile test run --rm tests bun run test:security
docker compose --profile test run --rm tests bun run test:concurrency
docker compose --profile test run --rm tests bun run format:check
```

A suíte inclui 50 envios paralelos, três processos, dois publishers, interrupções reais de processos, referências fora de ordem e migrations reversíveis. Algumas interrupções aguardam o prazo de visibilidade SQS. Aguarde a conclusão; não interrompa o container de testes.

## Requisições manuais

Os clientes locais são operator, provider-a e provider-b. Seus segredos públicos de demonstração têm o formato local-CLIENTE-secret. A configuração está em docker/wagering-realm.json; não use esses valores fora do ambiente local.

Solicite um token no endpoint http://localhost:8080/realms/wagering/protocol/openid-connect/token usando client_credentials. Use o access_token como Authorization: Bearer. Não copie tokens para logs ou commits. O cliente operator cria carteiras e reconcilia; provider-a envia operações como provider-a para o jogador demonstrativo 0192f28f-5dc0-7d58-bdb2-814ad6a0f4a1. provider-b não pode consultar transações de provider-a.

POST /wagering/transactions exige também Idempotency-Key. Consulte o formato completo das requisições e mensagens no [enunciado original](CHALLENGE.md). Valores monetários são strings, como 25.00, nunca números JSON.

Respostas: 400 entrada inválida; 401 sem identidade válida; 403 permissão administrativa ausente; 404 recurso ausente ou não autorizado; 409 conflito; 422 rejeição financeira; 202 pendente; 429 limite de requisições; 503 infraestrutura indisponível. Em 429, respeite Retry-After e preserve a chave da operação.

## Logs e métricas

```bash
docker compose logs -f api api-2 api-3
```

Logs JSON identificam operações sem expor corpos financeiros. GET /metrics exige token operator. Reconciliação informa diferenças e nunca ajusta o saldo automaticamente.

## Parar e retomar

```bash
docker compose stop
docker compose start
```

Para remover os containers preservando volumes:

```bash
docker compose down
```

Não remova volumes para um reinício normal: eles guardam saldo, histórico e configurações de identidade. Reversão de migration exclui estruturas e dados; o comando exige ALLOW_MIGRATION_DOWN=true e deve ser usado somente em banco descartável.

## Execução nativa alternativa

Use Bun 1.x, instale com bun install --frozen-lockfile e configure as variáveis descritas em .env.example. PostgreSQL, Redis e MiniStack/LocalStack precisam estar realmente disponíveis. O Compose não publica as portas do banco/Redis; execução nativa exige serviços próprios ou um override de desenvolvimento explícito.

Para testes nativos, TEST_DATABASE_URL precisa apontar para banco descartável com nome terminado em _test. Configure também TEST_APP_DATABASE_URL com a credencial limitada no mesmo banco, TEST_REDIS_URL e TEST_SQS_ENDPOINT. Execute migrations nesse banco antes de bun run test:all. A suíte de migrations exige que a credencial de teste possa criar e remover bancos descartáveis; nunca use credenciais de produção.
