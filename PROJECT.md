# KimiProxy — Documentação de Projeto e Versionamento

Este documento é a referência operacional do projeto KimiProxy: como identificar a versão em execução, como organizar mudanças, como validar o serviço local e como preparar uma entrega sem confundir código alterado com processo realmente reiniciado.

## Identidade do projeto

| Campo | Valor |
|---|---|
| Nome npm | `kimiproxy` |
| Serviço local Hermes | provider `kimiproxy` |
| Porta local usada no perfil proxylab | `46292` |
| Porta padrão do projeto | `3000` (`PORT`) |
| Upstream | `kimi.com` |
| Modelos principais | `k2d6`, `k2d6-thinking` |
| Branch de desenvolvimento atual | `feat/persistent-sessions` |
| Runtime | Node.js + TypeScript/tsx + Hono + Playwright |
| Perfil de navegador | `kimi_profile/` |
| Log de desenvolvimento | `logs/kimiproxy-dev.log` |

## Versionamento

### Fonte da versão

A versão canônica do projeto vem de `package.json`:

```json
{
  "name": "kimiproxy",
  "version": "1.0.0"
}
```

Use essa versão para releases, changelogs e identificação de builds. Não codifique a versão manualmente em rotas ou scripts; a aplicação lê `package.json` em tempo de execução.

### Metadados de runtime

O processo expõe metadados de runtime em:

- `GET /health`
- `GET /version`

`/health` inclui `status: "ok"` mais os mesmos metadados de `/version`.

Exemplo esperado:

```json
{
  "status": "ok",
  "name": "kimiproxy",
  "version": "1.0.0",
  "startedAt": "2026-05-19T12:00:00.000Z",
  "pid": 12345,
  "cwd": "/root/.hermes/apps/kimiproxy",
  "git": {
    "commit": "589cddb",
    "dirty": true
  }
}
```

Campos:

| Campo | Origem | Uso |
|---|---|---|
| `name` | constante do app | Confirmar que o processo é o KimiProxy correto |
| `version` | `package.json` | Identificar versão de release/build |
| `startedAt` | inicialização do processo | Confirmar restart real |
| `pid` | `process.pid` | Comparar com `ss`/process list |
| `cwd` | `process.cwd()` | Confirmar checkout servido |
| `git.commit` | `KIMIPROXY_BUILD_SHA` ou `git rev-parse --short HEAD` | Correlacionar runtime com commit |
| `git.dirty` | `git status --short` | Sinalizar alterações locais não commitadas |

Em builds empacotados, defina `KIMIPROXY_BUILD_SHA` para manter o commit disponível mesmo sem `.git` no diretório final.

## Verificação de processo em execução

Depois de qualquer alteração ou restart, não confie apenas em `{"status":"ok"}`. Compare o processo que está ouvindo a porta com os metadados do endpoint.

```bash
cd /root/.hermes/apps/kimiproxy

# Quem está ouvindo a porta local do Hermes/proxylab
ss -tlnp | grep ':46292 '

# Health com metadados
curl -s http://127.0.0.1:46292/health | jq .

# Versão/runtime sem o campo status
curl -s http://127.0.0.1:46292/version | jq .
```

Checklist:

- `pid` do JSON bate com o PID mostrado em `ss`.
- `startedAt` é posterior ao restart esperado.
- `cwd` aponta para `/root/.hermes/apps/kimiproxy` ou para o checkout pretendido.
- `git.commit` corresponde ao commit/branch que você espera testar.
- `git.dirty` foi levado em conta antes de afirmar que uma release está limpa.

## Fluxo de branches e releases

### Branches

- `main`: base publicável/estável.
- `feat/<nome>`: desenvolvimento de funcionalidade.
- `fix/<nome>`: correções pontuais.
- `local/<nome>`: integração local/experimentos que ainda não devem ser tratados como release.

Branch ativa observada neste checkout: `feat/persistent-sessions`.

### Commits

Use commits pequenos e descritivos:

```text
feat: add persistent Kimi sessions
fix: align parser tags with prompt contract
chore: document runtime version metadata
```

Antes de commit em repositórios do usuário, confira identidade Git:

```bash
git config user.name
git config user.email
```

Identidade esperada para este usuário: `hubdev4 <hubdev4@gmail.com>`.

### Atualização de versão

Quando preparar uma release:

```bash
npm version patch   # correções compatíveis
npm version minor   # funcionalidade nova compatível
npm version major   # quebra de compatibilidade
```

Depois valide:

```bash
npm test
npx tsc --noEmit
node -e "console.log(require('./package.json').version)"
```

Se o serviço local estiver em uso, peça autorização antes de reiniciar.

## Fluxo operacional de desenvolvimento

1. Ver estado inicial:

```bash
git status --short --branch
git log --oneline -5
```

2. Alterar código/docs.

3. Rodar validação local:

```bash
npm test
npx tsc --noEmit
```

4. Se precisar validar runtime real, reiniciar com o script do projeto:

```bash
bash /root/.hermes/apps/kimiproxy/start-kimiproxy.sh
```

5. Confirmar versão e PID:

```bash
ss -tlnp | grep ':46292 '
curl -s http://127.0.0.1:46292/version | jq .
```

6. Só então declarar que a versão nova está em execução.

## Rotas do projeto

| Método | Rota | Descrição |
|---|---|---|
| `GET` | `/health` | Saúde + metadados de runtime |
| `GET` | `/version` | Metadados de versão/runtime |
| `GET` | `/v1/models` | Lista de modelos em formato OpenAI-compatible |
| `POST` | `/v1/chat/completions` | Chat completions OpenAI-compatible |

As rotas `/v1/*` podem ser protegidas por `API_KEY`. `/health` e `/version` ficam fora desse middleware para diagnóstico local.

## Arquivos importantes

| Arquivo | Responsabilidade |
|---|---|
| `package.json` | nome, versão, scripts e dependências |
| `src/index.ts` | servidor Hono, rotas, health/version, boot do Playwright |
| `src/routes/chat.ts` | tradução OpenAI-compatible para Kimi |
| `src/services/kimi.ts` | protocolo upstream Kimi/Connect/gRPC-Web |
| `src/services/playwright.ts` | sessão/cookies/cabeçalhos via navegador |
| `src/tools/parser.ts` | parsing de tool calls emitidas pelo modelo |
| `src/tools/executor.ts` | execução local de ferramentas |
| `src/tests/index.test.ts` | testes de contrato básico e runtime metadata |
| `start-kimiproxy.sh` | restart local padronizado |
| `logs/kimiproxy-dev.log` | eventos estruturados de diagnóstico |

## Cuidados específicos do KimiProxy

- As tags de tool call devem continuar alinhadas entre prompt, parser e executor: `<tool_call&gt;` / `</tool_call&gt;`.
- Não altere tags para `[TOOL_CALL]`; isso já causou regressão em testes reais.
- Persistent sessions reduzem o prompt reenviado, mas o contrato de tools ainda precisa acompanhar deltas quando houver tools.
- Se `/health` passa mas uma chamada fica presa, inspecione TCP e `logs/kimiproxy-dev.log` antes de diagnosticar credenciais ou ferramenta ausente.
- Não reinicie o provider/serviço se ele puder estar em uso sem autorização explícita.

## Comandos rápidos

```bash
cd /root/.hermes/apps/kimiproxy

# Estado do projeto
git status --short --branch
git log --oneline -5

# Validação estática/testes
npm test
npx tsc --noEmit

# Runtime local
curl -s http://127.0.0.1:46292/health | jq .
curl -s http://127.0.0.1:46292/version | jq .
ss -tlnp | grep ':46292 '

# Logs de diagnóstico
python - <<'PY'
import json
from pathlib import Path
p = Path('logs/kimiproxy-dev.log')
for line in p.read_text().splitlines()[-50:]:
    try:
        e = json.loads(line)
    except Exception:
        continue
    print(e.get('ts'), e.get('event'), e.get('requestId', ''))
PY
```
