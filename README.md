# 🩺 TomPED — Plataforma Colaborativa de Neonatologia

> **Agilidade no plantão, continuidade entre equipes e auditoria completa no prontuário.**

O **TomPED** evoluiu de uma ferramenta local para uma arquitetura SaaS multiusuário voltada para centros e enfermarias de neonatologia (Alojamento Conjunto, UCINCo e UTIN).

---

## ✨ Principais Recursos

- **Login por Perfil Profissional e Acadêmico:**
  - **Médico:** registra **CRM + UF** (obrigatório) e **RQE** (opcional).
  - **Estudante / Interno:** registra **Número de Matrícula** e instituição.
  - **Enfermeiro(a):** registra **COREN + UF**.
- **Grupos de Enfermaria & Links de Convite:** médicos criam grupos/setores e geram links de convite com papel atribuído, validade, limite de usos e aprovação opcional.
- **Formulário Inteligente com Continuidade:**
  - Separa dados estáticos da admissão/nascimento das evoluções diárias.
  - Carrega automaticamente o **Peso Anterior (de ontem)** ao iniciar nova evolução, calculando variação em gramas, % vs. ontem, g/kg/dia e % vs. Peso ao Nascer.
  - Mantém progresso de triagens neonatais, vacinas, antibióticos e dispositivos entre dias.
- **Regra de Edição no Mesmo Dia + Auditoria Imutável no Servidor:**
  - Apenas o autor que registrou a evolução pode editá-la no mesmo dia (validado no fuso da unidade pelo servidor).
  - Toda criação, edição, coassinatura de preceptoria e alteração cadastral é salva na tabela `evolution_audit_logs` com nome, CRM/RQE/matrícula, data/hora do servidor e *diff* exato campo a campo (`antes -> depois`).
- **Módulos Clínicos:** Alertas automáticos (ABO/Rh, perda ponderal, antropometria, HIV), Fluxograma de Sífilis Congênita (MS), Calculadora de Icterícia (Bhutani), Calculadora de Hidratação Venosa / TIG e Curva Ponderal em SVG.
- **Importação do `localStorage` legado:** importa pacientes salvos da versão antiga diretamente para o grupo escolhido.
- **Estrutura SaaS para Mensalidade:** planos (`Gratuito`, `Médico Pro`, `Centro Neo`) com controle de cotas no servidor e sandbox local para testar upgrades.

---

## 🚀 Como Testar Localmente (Zero Configuração)

Por padrão, se `DATABASE_URL` não estiver definida no `.env`, o TomPED usa **PostgreSQL embutido localmente (`@electric-sql/pglite`)** salvo em `./data/tomped-pg` — 100% compatível com PostgreSQL/Neon sem precisar instalar Docker ou Postgres na máquina!

1. **Instale as dependências (se ainda não instalou):**
   ```bash
   npm install
   ```
2. **(Opcional) Popule dados de demonstração** (uma médica com CRM/RQE, um estudante com matrícula e pacientes com peso de ontem):
   ```bash
   npm run seed
   ```
   - Médica demo: `dra.ana@tomped.local` / senha: `123456`
   - Estudante demo: `lucas.interno@tomped.local` / senha: `123456`
3. **Inicie o servidor local:**
   ```bash
   npm start
   ```
4. **Acesse no navegador:** `http://localhost:3000`
5. **Execute os testes automatizados:**
   ```bash
   npm test
   ```

---

## ☁️ Como Conectar ao Neon (PostgreSQL Gratuito)

O [Neon](https://neon.tech) possui plano gratuito (*Free Tier*) excelente para produção/testes na nuvem (PostgreSQL real + SSL + scale-to-zero + integração direta com Vercel).

1. Crie um projeto gratuito no **Neon** e copie a *Connection String* (`postgresql://...?sslmode=require`).
2. Copie `.env.example` para `.env`:
   ```bash
   cp .env.example .env
   ```
3. Cole sua string na variável `DATABASE_URL` dentro do `.env`.
4. Rode `npm start` (as tabelas e índices são criados automaticamente na primeira conexão!).

---

## ⚖️ Aviso Legal

Esta ferramenta é um **auxiliar de digitação, apoio clínico e passagem de plantão**. Não substitui o raciocínio clínico nem o prontuário oficial certificado (PEP) da instituição. O profissional é responsável pela conferência de todos os dados antes da inserção no prontuário legal.
