-- migration_087_whatsapp_religar.sql
-- Prepara a religação dos avisos automáticos de WhatsApp (whatsapp_config.ativo NÃO é mexido aqui).
-- Parte SEMPRE do corpo VIVO das funções (o vivo difere do repo: wa_enfileirar tem ON CONFLICT ... DO UPDATE
-- e existe a migration_046b_whatsapp_total_pedido sem arquivo no repo).
--
-- 1) Pedido novo de revenda nasce 'processando' (migration_051): wa_orders_insert agora também age nesse
--    status e enfileira "pedido recebido" (cliente) + aviso interno "Novo pedido de revenda". Não enfileira
--    "pedido confirmado" no INSERT.
-- 2) Envio de aviso nunca derruba a gravação: BEGIN ... EXCEPTION WHEN OTHERS THEN RAISE WARNING nos
--    triggers de orders / profiles / delivery_pedidos.
-- 3) wa_marcar: envio ok ao cliente marca avisos_cliente.avisado_em (sincronia com os avisos manuais).
--    Eventos coincidem no vivo: cadastro 'aprovado', pedido 'processando'/'entregue', delivery 'em_rota'/'entregue'.
-- 4) wa_pegar_lote: ignora (sem enviar) envio ao cliente cujo aviso manual já foi marcado como avisado.

create or replace function public.wa_orders_insert()
 returns trigger
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
declare g record;
begin
  begin
    -- Pedido novo de revenda nasce 'processando' (vale na hora); 'enviado' fica por compatibilidade.
    -- O evento enfileirado é sempre "recebido" ('enviado'); o "confirmado" só sai no UPDATE de status.
    for g in
      select numero, (array_agg(revendedor_id))[1] rid, (array_agg(entrega_info))[1] info
        from novas where origem = 'revendedor' and status in ('enviado', 'processando') and revendedor_id is not null
       group by numero
    loop
      perform public.wa_pedido_evento(g.numero, 'enviado', g.rid,
        (select sum(valor) from public.orders where numero = g.numero), g.info);
    end loop;
  exception when others then
    raise warning 'wa_orders_insert: aviso de WhatsApp falhou (pedido gravado): %', sqlerrm;
  end;
  return null;
end;
$function$;

create or replace function public.wa_orders_update()
 returns trigger
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
declare g record;
begin
  begin
    for g in
      select d.numero, d.status, (array_agg(d.revendedor_id))[1] rid, (array_agg(d.entrega_info))[1] info
        from depois d join antes a on a.id = d.id
       where d.status is distinct from a.status and d.origem = 'revendedor' and d.revendedor_id is not null
         and d.status in ('processando', 'entregue')
       group by d.numero, d.status
    loop
      perform public.wa_pedido_evento(g.numero, g.status, g.rid,
        (select sum(valor) from public.orders where numero = g.numero), g.info);
    end loop;
  exception when others then
    raise warning 'wa_orders_update: aviso de WhatsApp falhou (pedido atualizado): %', sqlerrm;
  end;
  return null;
end;
$function$;

create or replace function public.wa_profiles_evento()
 returns trigger
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
begin
  begin
    if tg_op = 'INSERT' then
      if coalesce(new.role, 'revendedor') = 'revendedor' and not coalesce(new.conta_teste, false) then
        perform public.wa_aviso_interno('cadastro:' || new.id, 'Novo cadastro de revendedor',
          coalesce(nullif(new.empresa, ''), new.nome, 'sem nome') || coalesce(' (' || nullif(new.cidade, '') || ')', '') || ' esperando aprovação',
          'cadastro', new.id::text, 'pendente');
      end if;
    elsif new.status = 'aprovado' and old.status is distinct from 'aprovado' and new.role = 'revendedor' and new.aceita_whatsapp then
      perform public.wa_enfileirar('cadastro_aprovado:' || new.id, 'dupuro_cadastro_aprovado', public.wa_telefone(new.telefone),
        jsonb_build_array(initcap(split_part(trim(coalesce(new.nome, '')), ' ', 1))), 'cadastro', new.id::text, 'aprovado', interval '60 seconds');
    end if;
  exception when others then
    raise warning 'wa_profiles_evento: aviso de WhatsApp falhou (perfil gravado): %', sqlerrm;
  end;
  return new;
end;
$function$;

create or replace function public.wa_delivery_evento()
 returns trigger
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
declare
  v_tel text := case when new.aceita_whatsapp then public.wa_telefone(new.cliente_telefone) end;
  v_quando text := public.wa_quando(new.data_entrega, new.periodo);
begin
  if new.status is not distinct from old.status then return new; end if;
  begin
    if new.status = 'pago' then
      if new.pagar_na_entrega then
        perform public.wa_aviso_interno('delivery:' || new.codigo, 'Delivery confirmado (pagar na entrega)',
          new.codigo || ' de ' || new.cliente_nome || ', ' || public.wa_brl(new.total) || ' a receber na entrega' || coalesce(', entrega ' || v_quando, ''),
          'delivery', new.codigo, 'pago');
      else
        perform public.wa_enfileirar('delivery_pago:' || new.codigo, 'dupuro_delivery_pago', v_tel,
          jsonb_build_array(initcap(split_part(trim(new.cliente_nome), ' ', 1)), new.codigo, coalesce(v_quando, 'no horário combinado')),
          'delivery', new.codigo, 'pago', interval '0', new.token::text);
        perform public.wa_aviso_interno('delivery:' || new.codigo, 'Delivery pago',
          new.codigo || ' de ' || new.cliente_nome || ', ' || public.wa_brl(new.total) || coalesce(', entrega ' || v_quando, ''),
          'delivery', new.codigo, 'pago');
      end if;
    elsif new.status = 'em_rota' then
      perform public.wa_enfileirar('delivery_saiu:' || new.codigo, 'dupuro_delivery_saiu', v_tel,
        jsonb_build_array(new.codigo), 'delivery', new.codigo, 'em_rota', interval '60 seconds', new.token::text);
    elsif new.status = 'entregue' then
      perform public.wa_enfileirar('delivery_entregue:' || new.codigo, 'dupuro_delivery_entregue', v_tel,
        jsonb_build_array(new.codigo), 'delivery', new.codigo, 'entregue', interval '60 seconds');
    end if;
  exception when others then
    raise warning 'wa_delivery_evento: aviso de WhatsApp falhou (delivery atualizado): %', sqlerrm;
  end;
  return new;
end;
$function$;

-- Envio ok ao cliente => marca o aviso manual correspondente como avisado (evita o dono avisar de novo na mão).
create or replace function public.wa_marcar(p_id bigint, p_ok boolean, p_resposta jsonb, p_erro text)
 returns void
 language sql
 security definer
 set search_path to 'public'
as $function$
  update public.whatsapp_envios set
    status = case when p_ok then 'enviado' when tentativas >= 5 then 'erro' else 'pendente' end,
    enviado_em = case when p_ok then now() end,
    enviar_apos = case when p_ok then enviar_apos else now() + interval '2 minutes' end,
    resposta = p_resposta, erro = p_erro
  where id = p_id;

  update public.avisos_cliente a set avisado_em = now()
    from public.whatsapp_envios e
   where e.id = p_id and p_ok and e.status = 'enviado'
     and e.modelo <> 'dupuro_aviso_interno' and e.ref not like 'interno:%'
     and a.origem_tipo = e.origem_tipo and a.origem_ref = e.origem_ref and a.evento = e.evento_status
     and a.avisado_em is null and a.dispensado_em is null;
$function$;

-- Se o dono já avisou na mão (avisos_cliente.avisado_em), o automático ao cliente é descartado sem enviar.
create or replace function public.wa_pegar_lote(p_limite integer default 20)
 returns setof whatsapp_envios
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
begin
  update public.whatsapp_envios e set status = 'ignorado', erro = 'dono já avisou na mão'
   where e.status = 'pendente' and e.enviar_apos <= now()
     and e.modelo <> 'dupuro_aviso_interno' and e.ref not like 'interno:%'
     and exists (select 1 from public.avisos_cliente a
                  where a.origem_tipo = e.origem_tipo and a.origem_ref = e.origem_ref and a.evento = e.evento_status
                    and a.avisado_em is not null);
  update public.whatsapp_envios e set status = 'ignorado', erro = 'evento mudou antes do envio'
   where e.status = 'pendente' and e.enviar_apos <= now() and e.evento_status is not null and (
     (e.origem_tipo = 'pedido' and e.evento_status <> 'enviado' and coalesce((select o.status from public.orders o where o.numero = e.origem_ref limit 1), '') <> e.evento_status)
     or (e.origem_tipo = 'delivery' and coalesce((select d.status from public.delivery_pedidos d where d.codigo = e.origem_ref), '') <> e.evento_status)
     or (e.origem_tipo = 'cadastro' and e.evento_status = 'aprovado' and coalesce((select p.status from public.profiles p where p.id::text = e.origem_ref), '') <> 'aprovado'));
  update public.whatsapp_envios set status = 'pendente'
   where status = 'enviando' and pego_em < now() - interval '10 minutes' and tentativas < 5;
  return query
  update public.whatsapp_envios e set status = 'enviando', tentativas = e.tentativas + 1, pego_em = now()
   where e.id in (select id from public.whatsapp_envios
                   where status = 'pendente' and enviar_apos <= now()
                   order by id limit p_limite for update skip locked)
  returning e.*;
end;
$function$;
