# Distributed Wagering Processor

Backend para processar apostas, ganhos, estornos e saldos de carteiras por API HTTP ou fila. Operações repetidas não movimentam dinheiro novamente, e cada alteração de saldo gera um registro imutável no histórico.

## Tecnologias e arquitetura

- **Bun + TypeScript + NestJS:** execução e API.
- **PostgreSQL + MikroORM:** persistência e transações financeiras.
- **SQS, emulado pelo MiniStack:** processamento por mensagens.
- **Redis:** limites de requisições compartilhados entre instâncias.
- **Keycloak:** autenticação e permissões.

Arquitetura em camadas, com regras financeiras isoladas no domínio:

```text
src/
  domain/           Regras de dinheiro, carteiras, transações e eventos
  application/      Casos de uso e coordenação das operações
  interfaces/       Rotas e respostas HTTP
  infrastructure/   Banco, filas, autenticação, limites e logs
migrations/         Criação e evolução do banco
scripts/            Preparação do ambiente e demonstrações
tests/             Testes unitários e de integração
```

HTTP e fila usam o mesmo caso de uso. Saldo, transação, histórico e eventos pendentes são gravados juntos no PostgreSQL; os eventos são publicados depois. Isso permite recuperar falhas sem aplicar a mesma operação duas vezes.

## Iniciar com Docker

**Pré-requisitos:** Docker Engine e Docker Compose v2. Não é necessário instalar Bun no computador, nem criar um arquivo `.env` para usar o Compose.

Na raiz do repositório:

```bash
docker compose up --build -d
docker compose ps
curl --fail http://localhost:3000/health/ready
```

Se aparecer erro de permissão no Docker, execute os comandos `docker` com `sudo`. Na primeira inicialização, aguarde o download das imagens e a preparação dos serviços. A resposta esperada do último comando é `{"status":"ready"}`.

O ambiente cria o banco, aplica as migrations (alterações da estrutura do banco), prepara as filas e importa a configuração do Keycloak automaticamente.

| Serviço | Endereço |
| --- | --- |
| API principal | http://localhost:3000 |
| Outras duas instâncias da API | http://localhost:3001 e http://localhost:3002 |
| Keycloak | http://localhost:8080 |
| MiniStack | http://localhost:4566 |

As rotas de saúde são públicas. As operações de negócio exigem token e permissões; os scripts abaixo obtêm os tokens automaticamente.

## Testar o funcionamento

```bash
# Operação HTTP, repetição da mesma operação e conferência do saldo
docker compose exec api bun run demo

# Operação pela fila, consulta HTTP e conferência do saldo
docker compose exec api bun scripts/demo.ts --queue
```

Na primeira execução, a demonstração HTTP cria uma carteira com **100,00 BRL**, debita **25,00 BRL** e retorna saldo de **75,00 BRL**. A demonstração pela fila credita **25,00 BRL**. Confira `idempotentReplay: true` na repetição e `consistent: true` na reconciliação (comparação entre saldo e histórico).

As demonstrações reutilizam a carteira: execuções posteriores alteram o saldo existente. Podem aguardar até um minuto pelo limite de reconciliação por carteira.

## Executar os testes

```bash
# TypeScript + testes unitários e de integração
docker compose --profile test run --rm tests

# Somente os testes de segurança
docker compose --profile test run --rm tests bun run test:security
```

Os testes ficam em `tests/`, fora de `src/`, e usam um banco separado da demonstração. Cobrem regras financeiras, operações simultâneas, repetições, recuperação de falhas e segurança.

## Logs, parada e retomada

```bash
docker compose logs --tail=100 init api keycloak
docker compose stop
docker compose start
```

`stop` preserva os dados e libera os recursos dos processos. Para remover os containers preservando os dados, use `docker compose down`. Não acrescente `-v` se quiser manter os volumes com saldos e histórico.

## Segurança e documentação

Valores monetários usam strings decimais, como `"25.00"`. A aplicação valida entradas, usa consultas SQL parametrizadas e limita requisições por identidade verificada. Não há integração com IA; textos recebidos não executam instruções.

O Compose usa credenciais públicas de demonstração e portas restritas ao computador local. **Esse ambiente é para desenvolvimento e avaliação; não deve ser usado diretamente em produção.**

- [Guia detalhado, autenticação e execução sem Docker](docs/USAGE.md)
- [Decisões de arquitetura e limitações](ARCHITECTURE.md)
- [Segurança e limites de requisições](docs/SECURITY.md)
- [Enunciado original do desafio, preservado integralmente](docs/CHALLENGE.md)
- [Evidências de verificação](docs/verification.md)
