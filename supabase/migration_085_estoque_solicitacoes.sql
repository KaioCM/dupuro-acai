-- migration_085: solicitação de saída de estoque (atendente pede, admin decide).
--
-- A atendente do caixa pede a saída de caixas com um motivo (quebra, vencido,
-- consumo interno...). Nada baixa no pedido. O admin aprova (a baixa sai pelo
-- mesmo caminho do ajustar_estoque e fica em estoque_ajustes) ou recusa; a
-- atendente pode cancelar a própria enquanto pendente. Escrita só por RPC.
-- Mudança só aditiva.

create table if not exists public.estoque_solicitacoes (
  id bigint generated always as identity primary key,
  motivo text not null check (motivo in ('Quebra ou perda','Vencido','Consumo interno','Doação','Brinde ou degustação','Outro')),
  motivo_outro text,
  status text not null default 'pendente' check (status in ('pendente','aprovada','recusada','cancelada')),
  solicitante_id uuid default auth.uid() references public.profiles(id) on delete set null,
  solicitante_nome text,
  criado_em timestamptz not null default now(),
  decidido_por uuid,
  decidido_em timestamptz,
  recusa_motivo text check (recusa_motivo is null or (length(recusa_motivo) between 2 and 200 and recusa_motivo !~ '[<>]')),
  constraint estoque_solicitacoes_motivo_outro_ck check (
    (motivo = 'Outro' and motivo_outro is not null and length(motivo_outro) between 2 and 120 and motivo_outro !~ '[<>]')
    or (motivo <> 'Outro' and motivo_outro is null)
  )
);
create index if not exists estoque_solicitacoes_status_idx on public.estoque_solicitacoes (status, criado_em desc);

create table if not exists public.estoque_solicitacao_itens (
  id bigint generated always as identity primary key,
  solicitacao_id bigint not null references public.estoque_solicitacoes(id) on delete cascade,
  produto_id bigint references public.products(id) on delete set null,
  produto_nome text not null,
  sabor text,
  quantidade integer not null check (quantidade between 1 and 999)
);
create index if not exists estoque_solicitacao_itens_sol_idx on public.estoque_solicitacao_itens (solicitacao_id);

alter table public.estoque_solicitacoes enable row level security;
alter table public.estoque_solicitacao_itens enable row level security;

drop policy if exists estoque_solicitacoes_select on public.estoque_solicitacoes;
create policy estoque_solicitacoes_select on public.estoque_solicitacoes
  for select to authenticated
  using (public.is_admin() or (public.is_atendente() and solicitante_id = auth.uid()));

drop policy if exists estoque_solicitacao_itens_select on public.estoque_solicitacao_itens;
create policy estoque_solicitacao_itens_select on public.estoque_solicitacao_itens
  for select to authenticated
  using (exists (
    select 1 from public.estoque_solicitacoes s
    where s.id = solicitacao_id
      and (public.is_admin() or (public.is_atendente() and s.solicitante_id = auth.uid()))
  ));
-- sem policy de insert/update/delete: só as funções abaixo gravam.

-- 1) Atendente (ou admin) pede a saída. Não mexe em estoque.
create or replace function public.estoque_solicitar_saida(p_itens jsonb, p_motivo text, p_motivo_outro text default null)
returns bigint
language plpgsql
security definer
set search_path to 'public'
as $$
declare
  v_id bigint;
  v_nome_pessoa text;
  v_outro text := nullif(trim(coalesce(p_motivo_outro, '')), '');
  e jsonb;
  r record;
  v_pid bigint;
  v_sabor text;
  v_qtd numeric;
  v_prod record;
  v_tem integer;
  v_nome_prod text;
begin
  if not (public.is_atendente() or public.is_admin()) then
    raise exception 'Sem permissão para solicitar saída de estoque' using errcode = '42501';
  end if;
  if p_motivo is null or p_motivo not in ('Quebra ou perda','Vencido','Consumo interno','Doação','Brinde ou degustação','Outro') then
    raise exception 'Escolha um motivo válido para a saída' using errcode = '22023';
  end if;
  if p_motivo = 'Outro' then
    if v_outro is null or length(v_outro) < 2 or length(v_outro) > 120 then
      raise exception 'Descreva o motivo (de 2 a 120 caracteres)' using errcode = '22023';
    end if;
    if v_outro ~ '[<>]' then
      raise exception 'O motivo não pode ter os caracteres < ou >' using errcode = '22023';
    end if;
  else
    v_outro := null;
  end if;
  if p_itens is null or jsonb_typeof(p_itens) <> 'array' or jsonb_array_length(p_itens) < 1 then
    raise exception 'Informe ao menos um item' using errcode = '22023';
  end if;
  if jsonb_array_length(p_itens) > 30 then
    raise exception 'No máximo 30 itens por solicitação' using errcode = '22023';
  end if;

  -- valida cada item
  for e in select * from jsonb_array_elements(p_itens) loop
    begin
      v_pid := (e->>'produto_id')::bigint;
      v_qtd := (e->>'quantidade')::numeric;
    exception when others then
      raise exception 'Item inválido na solicitação' using errcode = '22023';
    end;
    v_sabor := nullif(trim(coalesce(e->>'sabor', '')), '');
    select id, nome, multissabor, estoque_ref_sabor into v_prod
      from public.products where id = v_pid and modo = 'embalado';
    if v_prod.id is null then
      raise exception 'Produto não encontrado ou sem estoque por unidade' using errcode = 'P0002';
    end if;
    if v_prod.multissabor and v_prod.estoque_ref_sabor is null and v_sabor is null then
      raise exception 'Escolha o sabor de: %', v_prod.nome using errcode = '23514';
    end if;
    if v_qtd is null or v_qtd <> trunc(v_qtd) or v_qtd < 1 or v_qtd > 999 then
      raise exception 'Quantidade inválida (de 1 a 999): %', v_prod.nome using errcode = '23514';
    end if;
  end loop;

  -- confere estoque somando linhas repetidas do mesmo produto/sabor
  for r in
    select (x->>'produto_id')::bigint as pid, nullif(trim(coalesce(x->>'sabor','')), '') as sabor,
           sum((x->>'quantidade')::numeric)::int as qtd
      from jsonb_array_elements(p_itens) x
     group by 1, 2
  loop
    v_tem := public.available_stock(r.pid, r.sabor);
    if r.qtd > v_tem then
      select nome into v_nome_prod from public.products where id = r.pid;
      raise exception 'Estoque insuficiente: % % (tem %, pediu %)', v_nome_prod, coalesce(r.sabor, ''), v_tem, r.qtd
        using errcode = '23514';
    end if;
  end loop;

  select nome into v_nome_pessoa from public.profiles where id = auth.uid();

  insert into public.estoque_solicitacoes (motivo, motivo_outro, solicitante_nome)
  values (p_motivo, v_outro, v_nome_pessoa)
  returning id into v_id;

  insert into public.estoque_solicitacao_itens (solicitacao_id, produto_id, produto_nome, sabor, quantidade)
  select v_id, p.id, p.nome, nullif(trim(coalesce(x->>'sabor','')), ''), (x->>'quantidade')::numeric::int
    from jsonb_array_elements(p_itens) x
    join public.products p on p.id = (x->>'produto_id')::bigint;

  return v_id;
end;
$$;
revoke execute on function public.estoque_solicitar_saida(jsonb, text, text) from public, anon, authenticated;
grant execute on function public.estoque_solicitar_saida(jsonb, text, text) to authenticated, service_role;

-- 2) Cancelar: a própria atendente (ou admin), só enquanto pendente.
create or replace function public.estoque_cancelar_solicitacao(p_id bigint)
returns void
language plpgsql
security definer
set search_path to 'public'
as $$
declare
  s public.estoque_solicitacoes%rowtype;
begin
  select * into s from public.estoque_solicitacoes where id = p_id for update;
  if not found then
    raise exception 'Solicitação não encontrada' using errcode = 'P0002';
  end if;
  if not (public.is_admin() or (public.is_atendente() and s.solicitante_id = auth.uid())) then
    raise exception 'Sem permissão para cancelar essa solicitação' using errcode = '42501';
  end if;
  if s.status <> 'pendente' then
    raise exception 'Essa solicitação já foi decidida' using errcode = '23514';
  end if;
  update public.estoque_solicitacoes
     set status = 'cancelada', decidido_por = auth.uid(), decidido_em = now()
   where id = p_id;
end;
$$;
revoke execute on function public.estoque_cancelar_solicitacao(bigint) from public, anon, authenticated;
grant execute on function public.estoque_cancelar_solicitacao(bigint) to authenticated, service_role;

-- 3) Admin decide: aprova (baixa estoque + estoque_ajustes) ou recusa.
create or replace function public.estoque_decidir_solicitacao(p_id bigint, p_aprovar boolean, p_recusa_motivo text default null)
returns void
language plpgsql
security definer
set search_path to 'public'
as $$
declare
  s public.estoque_solicitacoes%rowtype;
  v_rec text := nullif(trim(coalesce(p_recusa_motivo, '')), '');
  r record;
  it record;
  v_tem integer;
  v_motivo text;
begin
  if not public.is_admin() then
    raise exception 'Só admin decide solicitações de estoque' using errcode = '42501';
  end if;
  select * into s from public.estoque_solicitacoes where id = p_id for update;
  if not found then
    raise exception 'Solicitação não encontrada' using errcode = 'P0002';
  end if;
  if s.status <> 'pendente' then
    raise exception 'Essa solicitação já foi decidida' using errcode = '23514';
  end if;

  if not coalesce(p_aprovar, false) then
    if v_rec is null or length(v_rec) < 2 or length(v_rec) > 200 then
      raise exception 'Informe o motivo da recusa (de 2 a 200 caracteres)' using errcode = '22023';
    end if;
    if v_rec ~ '[<>]' then
      raise exception 'O motivo da recusa não pode ter os caracteres < ou >' using errcode = '22023';
    end if;
    update public.estoque_solicitacoes
       set status = 'recusada', recusa_motivo = v_rec, decidido_por = auth.uid(), decidido_em = now()
     where id = p_id;
    return;
  end if;

  if exists (select 1 from public.estoque_solicitacao_itens where solicitacao_id = p_id and produto_id is null) then
    raise exception 'Um produto dessa solicitação foi apagado; recuse a solicitação' using errcode = '23514';
  end if;

  -- confere estoque (somando linhas repetidas) antes de baixar qualquer coisa
  for r in
    select produto_id, sabor, sum(quantidade)::int as qtd, min(produto_nome) as nome
      from public.estoque_solicitacao_itens where solicitacao_id = p_id
     group by produto_id, sabor
  loop
    v_tem := public.available_stock(r.produto_id, r.sabor);
    if r.qtd > v_tem then
      raise exception 'Estoque insuficiente: % % (tem %, pediu %)', r.nome, coalesce(r.sabor, ''), v_tem, r.qtd
        using errcode = '23514';
    end if;
  end loop;

  v_motivo := left('Caixa #' || p_id || ': ' || case when s.motivo = 'Outro' then s.motivo_outro else s.motivo end, 120);

  for it in
    select produto_id, produto_nome, sabor, quantidade
      from public.estoque_solicitacao_itens where solicitacao_id = p_id order by id
  loop
    perform public.producao_aplicar_delta('[]'::jsonb,
      jsonb_build_array(jsonb_build_object('produto_id', it.produto_id, 'sabor', it.sabor, 'quantidade', -it.quantidade)));
    insert into public.estoque_ajustes (produto_id, produto_nome, sabor, delta, motivo, admin_id)
    values (it.produto_id, it.produto_nome, nullif(it.sabor, ''), -it.quantidade, v_motivo, auth.uid());
  end loop;

  update public.estoque_solicitacoes
     set status = 'aprovada', decidido_por = auth.uid(), decidido_em = now()
   where id = p_id;
end;
$$;
revoke execute on function public.estoque_decidir_solicitacao(bigint, boolean, text) from public, anon, authenticated;
grant execute on function public.estoque_decidir_solicitacao(bigint, boolean, text) to authenticated, service_role;
