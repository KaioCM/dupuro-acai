-- migration_086: ajustes da revisão da 085 (solicitação de saída de estoque).
--
-- 1) A pré-checagem de estoque agrupa pelo ALVO RESOLVIDO (estoque_ref / estoque_ref_sabor /
--    multissabor), igual a available_stock/apply_stock_delta, somando as quantidades por alvo.
-- 2) Na aprovação, as linhas-alvo são travadas (for update) em ordem determinística antes da
--    checagem, para checagem e baixa ficarem consistentes contra vendas/aprovações simultâneas.
-- 3) Ao aprovar, produto que sumiu ou deixou de ser 'embalado' dá erro legível (antes a baixa
--    era descartada em silêncio por producao_aplicar_delta).
-- 4) Ao solicitar, sabor vira null quando o produto não é multissabor e não tem estoque_ref_sabor.
-- 5) Grants de tabela das duas tabelas novas: o front só faz SELECT; escrita é via RPC.
-- Assinaturas, mensagens e grants de função mantidos.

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

  -- confere estoque pelo ALVO resolvido (estoque_ref / estoque_ref_sabor / multissabor),
  -- somando as quantidades de todas as linhas que caem no mesmo alvo
  for r in
    with base as (
      select p.id as pid, p.nome,
             case when p.multissabor or p.estoque_ref_sabor is not null
                  then nullif(trim(coalesce(x->>'sabor','')), '') end as sabor_ped,
             (x->>'quantidade')::numeric::int as qtd,
             coalesce(p.estoque_ref, p.id) as alvo,
             p.estoque_ref_sabor
        from jsonb_array_elements(p_itens) x
        join public.products p on p.id = (x->>'produto_id')::bigint
    ), res as (
      select b.*, coalesce(b.estoque_ref_sabor, b.sabor_ped) as sab,
             (t.multissabor is true and coalesce(b.estoque_ref_sabor, b.sabor_ped) is not null) as por_sabor
        from base b
        left join public.products t on t.id = b.alvo
    )
    select alvo,
           case when por_sabor then sab end as sabor_alvo,
           sum(qtd)::int as qtd,
           min(nome) as nome,
           coalesce(min(sabor_ped), min(case when por_sabor then sab end), '') as sabor_txt
      from res
     group by alvo, case when por_sabor then sab end
     order by alvo, case when por_sabor then sab end nulls first
  loop
    if r.sabor_alvo is not null then
      select estoque into v_tem from public.product_flavor_stock
       where produto_id = r.alvo and sabor = r.sabor_alvo;
    else
      select estoque into v_tem from public.products where id = r.alvo;
    end if;
    v_tem := coalesce(v_tem, 0);
    if r.qtd > v_tem then
      raise exception 'Estoque insuficiente: % % (tem %, pediu %)', r.nome, r.sabor_txt, v_tem, r.qtd
        using errcode = '23514';
    end if;
  end loop;

  select nome into v_nome_pessoa from public.profiles where id = auth.uid();

  insert into public.estoque_solicitacoes (motivo, motivo_outro, solicitante_nome)
  values (p_motivo, v_outro, v_nome_pessoa)
  returning id into v_id;

  insert into public.estoque_solicitacao_itens (solicitacao_id, produto_id, produto_nome, sabor, quantidade)
  select v_id, p.id, p.nome,
         case when p.multissabor or p.estoque_ref_sabor is not null
              then nullif(trim(coalesce(x->>'sabor','')), '') end,
         (x->>'quantidade')::numeric::int
    from jsonb_array_elements(p_itens) x
    join public.products p on p.id = (x->>'produto_id')::bigint;

  return v_id;
end;
$$;
revoke execute on function public.estoque_solicitar_saida(jsonb, text, text) from public, anon, authenticated;
grant execute on function public.estoque_solicitar_saida(jsonb, text, text) to authenticated, service_role;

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
  v_nome text;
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

  -- produto que deixou de controlar estoque por unidade: a baixa seria descartada em silêncio
  select i.produto_nome into v_nome
    from public.estoque_solicitacao_itens i
    left join public.products p on p.id = i.produto_id and p.modo = 'embalado'
   where i.solicitacao_id = p_id and p.id is null
   order by i.id
   limit 1;
  if found then
    raise exception '% não controla mais estoque; recuse a solicitação', v_nome using errcode = '23514';
  end if;

  -- trava as linhas-alvo em ordem determinística e confere o estoque pelo ALVO resolvido
  -- (somando todas as linhas que caem no mesmo alvo) antes de baixar qualquer coisa
  for r in
    with base as (
      select p.id as pid, i.produto_nome as nome, i.sabor as sabor_ped, i.quantidade as qtd,
             coalesce(p.estoque_ref, p.id) as alvo, p.estoque_ref_sabor
        from public.estoque_solicitacao_itens i
        join public.products p on p.id = i.produto_id
       where i.solicitacao_id = p_id
    ), res as (
      select b.*, coalesce(b.estoque_ref_sabor, b.sabor_ped) as sab,
             (t.multissabor is true and coalesce(b.estoque_ref_sabor, b.sabor_ped) is not null) as por_sabor
        from base b
        left join public.products t on t.id = b.alvo
    )
    select alvo,
           case when por_sabor then sab end as sabor_alvo,
           sum(qtd)::int as qtd,
           min(nome) as nome,
           coalesce(min(sabor_ped), min(case when por_sabor then sab end), '') as sabor_txt
      from res
     group by alvo, case when por_sabor then sab end
     order by alvo, case when por_sabor then sab end nulls first
  loop
    if r.sabor_alvo is not null then
      select estoque into v_tem from public.product_flavor_stock
       where produto_id = r.alvo and sabor = r.sabor_alvo for update;
    else
      select estoque into v_tem from public.products where id = r.alvo for update;
    end if;
    v_tem := coalesce(v_tem, 0);
    if r.qtd > v_tem then
      raise exception 'Estoque insuficiente: % % (tem %, pediu %)', r.nome, r.sabor_txt, v_tem, r.qtd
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

-- grants de tabela: o front só lê; escrita só pelas RPCs security definer
revoke all on public.estoque_solicitacoes, public.estoque_solicitacao_itens from anon, authenticated;
grant select on public.estoque_solicitacoes, public.estoque_solicitacao_itens to authenticated;
