# Agente de Pedidos

Cópia para versionar e revisar o executor de pedidos e de NF-e. A configuração e o catálogo são sintéticos. A configuração fiscal está habilitada para os testes com mocks; não conecte esta cópia a uma conta real. A recuperação excepcional de pedidos existentes fica fora desta base.

Use Node.js 24 e execute na raiz:

```sh
node --test workflow/*.test.cjs
```

As ferramentas autenticadas são injetadas pelo host quando o executor é usado em outro ambiente. Este repositório não inclui credenciais, estado operacional, pedidos, XMLs fiscais nem automações de produção.
