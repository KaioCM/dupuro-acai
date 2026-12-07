-- migration_088_whatsapp_ajustes.sql
-- Ajustes pós-revisão da 087 (whatsapp_config.ativo NÃO é mexido). Parte do corpo VIVO das funções.
-- 1) Conta de teste (profiles.conta_teste) não dispara WhatsApp nem aviso manual:
--    wa_profiles_evento (aprovado), wa_pedido_evento (nada, nem aviso interno), aviso_orders_evento.
--    (aviso_profiles_evento já filtrava conta_teste no vivo; não muda.)
-- 2) wa_pegar_lote: "Já avisei" (avisado_em) e "Dispensar" (dispensado_em) seguram o automático.
-- 3) wa_delivery_evento: cálculo de v_tel/v_quando dentro do bloco que engole erro.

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
    elsif new.status = 'aprovado' and old.status is distinct from 'aprovado' and new.role = 'revendedor' and new.aceita_whatsapp
          and not coalesce(new.conta_teste, false) then
      perform public.wa_enfileirar('cadastro_aprovado:' || new.id, 'dupuro_cadastro_aprovado', public.wa_telefone(new.telefone),
        jsonb_build_array(initcap(split_part(trim(coalesce(new.nome, '')), ' ', 1))), 'cadastro', new.id::text, 'aprovado', interval '60 seconds');
    end if;
  exception when others then
    raise warning 'wa_profiles_evento: aviso de WhatsApp falhou (perfil gravado): %', sqlerrm;
  end;
  return new;
end;
$function$;

create or replace function public.wa_pedido_evento(p_numero text, p_status text, p_rid uuid, p_total numeric, p_info jsonb)
 returns void
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
declare
  p record;
  v_tel text;
  v_quando text := public.wa_quando(nullif(p_info->>'data', '')::date, p_info->>'turno');
  v_retira boolean := coalesce(p_info->>'tipo', '') = 'retirada';
begin
  select nome, empresa, telefone, aceita_whatsapp, conta_teste into p from public.profiles where id = p_rid;
  if coalesce(p.conta_teste, false) then return; end if;
  v_tel := case when coalesce(p.aceita_whatsapp, false) then public.wa_telefone(p.telefone) end;
  if p_status = 'enviado' then
    perform public.wa_enfileirar('pedido_recebido:' || p_numero, 'dupuro_pedido_recebido', v_tel,
      jsonb_build_array(p_numero, public.wa_brl(p_total)), 'pedido', p_numero, 'enviado');
    perform public.wa_aviso_interno('pedido:' || p_numero, 'Novo pedido de revenda',
      p_numero || ' de ' || coalesce(nullif(p.empresa, ''), p.nome, 'revendedor') || ', ' || public.wa_brl(p_total) ||
      coalesce(', ' || case when v_retira then 'retira ' else 'entrega ' end || v_quando, ''), 'pedido', p_numero, 'enviado');
  elsif p_status = 'processando' then
    perform public.wa_enfileirar('pedido_confirmado:' || p_numero, 'dupuro_pedido_confirmado', v_tel,
      jsonb_build_array(p_numero, case
        when v_quando is null then 'A gente combina com você o dia da entrega'
        when v_retira then 'Retirada na fábrica (Av. das Torres, 16) ' || v_quando
        else 'Entrega ' || v_quando end), 'pedido', p_numero, 'processando', interval '60 seconds');
  elsif p_status = 'entregue' then
    perform public.wa_enfileirar('pedido_concluido:' || p_numero, 'dupuro_pedido_concluido', v_tel,
      jsonb_build_array(p_numero, case when v_retira then 'retirado na fábrica' else 'entregue' end), 'pedido', p_numero, 'entregue', interval '60 seconds');
  end if;
end;
$function$;

create or replace function public.aviso_orders_evento()
 returns trigger
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
declare g record;
begin
  for g in
    select n.numero, (array_agg(n.status))[1] novo, (array_agg(o.status))[1] antigo, (array_agg(n.revendedor_id))[1] rid
      from novas n join antigas o on o.id = n.id
     where n.status is distinct from o.status and n.origem is distinct from 'loja' and n.revendedor_id is not null
     group by n.numero
  loop
    perform public.aviso_registrar('pedido', g.numero,
      case when g.novo = 'cancelado' and g.antigo = 'enviado' then 'recusado'
           when g.novo in ('processando', 'entregue', 'cancelado') then g.novo end,
      p.nome, p.telefone, jsonb_build_object('empresa', p.empresa))
      from public.profiles p where p.id = g.rid and not coalesce(p.conta_teste, false);
  end loop;
  return null;
end $function$;

create or replace function public.wa_delivery_evento()
 returns trigger
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
declare
  v_tel text;
  v_quando text;
begin
  if new.status is not distinct from old.status then return new; end if;
  begin
    v_tel := case when new.aceita_whatsapp then public.wa_telefone(new.cliente_telefone) end;
    v_quando := public.wa_quando(new.data_entrega, new.periodo);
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

-- "Já avisei" (avisado_em) ou "Dispensar" (dispensado_em) no aviso manual seguram o automático ao cliente.
create or replace function public.wa_pegar_lote(p_limite integer default 20)
 returns setof whatsapp_envios
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
begin
  update public.whatsapp_envios e set status = 'ignorado', erro = 'dono já avisou ou dispensou na mão'
   where e.status = 'pendente' and e.enviar_apos <= now()
     and e.modelo <> 'dupuro_aviso_interno' and e.ref not like 'interno:%'
     and exists (select 1 from public.avisos_cliente a
                  where a.origem_tipo = e.origem_tipo and a.origem_ref = e.origem_ref and a.evento = e.evento_status
                    and (a.avisado_em is not null or a.dispensado_em is not null));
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
