// ==========================================================================
// Dupuro Açaí — Painel Admin (backend real via Supabase)
// Aprovação de revendedores, gestão de pedidos e visão geral de cupons.
// Protegido por RLS: só funciona para contas com profiles.role = 'admin'
// (ver supabase/migration_003_admin.sql).
// ==========================================================================

var DupuroAdmin = (function () {

  var client = window.DupuroSupabaseClient;

  async function getSession() {
    var result = await client.auth.getSession();
    return result.data.session;
  }

  // Redireciona pro login se não houver sessão, ou pro painel do revendedor
  // se a conta logada não for admin. Retorna a sessão quando for admin de fato.
  async function requireAdmin(redirectTo) {
    var session = await getSession();
    if (!session) {
      window.location.href = redirectTo || 'login.html';
      return null;
    }
    var result = await client
      .from('profiles')
      .select('role')
      .eq('id', session.user.id)
      .single();
    if (!result.data || result.data.role !== 'admin') {
      window.location.href = 'dashboard.html';
      return null;
    }
    return session;
  }

  async function logout() {
    await client.auth.signOut();
  }

  function onAuthStateChange(callback) {
    client.auth.onAuthStateChange(function (event, session) {
      callback(event, session);
    });
  }

  // ---------- Aprovações ----------
  async function getPendingProfiles() {
    var result = await client
      .from('profiles')
      .select('id, nome, empresa, email, telefone, cidade, created_at')
      .eq('status', 'pendente')
      .eq('conta_teste', false) // conta de teste (migration_041) não aparece nas listas
      .order('created_at', { ascending: true });
    return result.data || [];
  }

  async function setProfileStatus(id, status) {
    var result = await client.from('profiles').update({ status: status }).eq('id', id);
    return { error: result.error };
  }

  // ---------- Revendedores ----------
  async function getResellers() {
    var result = await client
      .from('profiles')
      .select('id, nome, empresa, email, telefone, cidade, endereco, pode_prazo, created_at')
      .eq('status', 'aprovado')
      .eq('role', 'revendedor')
      .eq('conta_teste', false)
      .order('nome', { ascending: true });
    return result.data || [];
  }

  async function updateReseller(id, data) {
    var result = await client
      .from('profiles')
      .update({ nome: data.nome, empresa: data.empresa, telefone: data.telefone, cidade: data.cidade })
      .eq('id', id);
    return { error: result.error };
  }

  // "A prazo"/fiado só pra revendedor de confiança: o trigger do banco deixa só admin mudar.
  async function setPodePrazo(id, pode) {
    var result = await client.from('profiles').update({ pode_prazo: !!pode }).eq('id', id);
    return { error: result.error };
  }

  // ---------- Avisos no WhatsApp (Edge Function whatsapp-enviar) ----------
  async function whatsappAcao(acao) {
    var r = await client.functions.invoke('whatsapp-enviar', { body: { acao: acao } });
    if (r.error) {
      var msg = r.error.message;
      try { var corpo = await r.error.context.json(); if (corpo && corpo.error) msg = corpo.error; } catch (e) {}
      return { error: msg };
    }
    return r.data || {};
  }
  // ---------- Sugestão de classificação fiscal (Edge Function sugerir-fiscal, Jev) ----------
  // Devolve { perfil, confianca } — perfil é um id de FISCAL_PERFIS ou 'custom'.
  async function sugerirFiscal(nome, modo) {
    try {
      var r = await client.functions.invoke('sugerir-fiscal', { body: { nome: nome, modo: modo } });
      if (r.error) return { error: r.error.message };
      return r.data || {};
    } catch (e) {
      return { error: String(e) };
    }
  }

  // Lote da mesma função: [{id, nome, modo}] → { itens: [{id, perfil, confianca}] }.
  async function auditarFiscal(itens) {
    try {
      var r = await client.functions.invoke('sugerir-fiscal', { body: { itens: itens } });
      if (r.error) return { error: r.error.message };
      return r.data || {};
    } catch (e) {
      return { error: String(e) };
    }
  }

  async function getWhatsappConfig() {
    var r = await client.from('whatsapp_config').select('aviso_interno, ativo').eq('id', 1).maybeSingle();
    return r.data;
  }
  async function setWhatsappConfig(cfg) {
    var r = await client.from('whatsapp_config').update({ aviso_interno: cfg.aviso_interno, ativo: cfg.ativo, atualizado_em: new Date().toISOString() }).eq('id', 1);
    return { error: r.error };
  }
  // Avisos ao cliente que faltam dar (migration_047): o banco cria um por mudança
  // de status; o admin avisa pelo WhatsApp dele e marca avisado (ou dispensa).
  async function getAvisosPendentes() {
    var r = await client.from('avisos_cliente')
      .select('id, origem_tipo, origem_ref, evento, nome, telefone, dados, criado_em')
      .is('avisado_em', null).is('dispensado_em', null)
      .order('criado_em', { ascending: true }).limit(100);
    return r.error ? [] : (r.data || []);
  }
  async function marcarAviso(id, como) {
    var campo = como === 'dispensado' ? 'dispensado_em' : 'avisado_em', patch = {};
    patch[campo] = new Date().toISOString();
    var r = await client.from('avisos_cliente').update(patch).eq('id', id);
    return { error: r.error };
  }

  async function getWhatsappEnvios() {
    var r = await client.from('whatsapp_envios').select('modelo, destino, status, erro, criado_em, enviado_em').order('id', { ascending: false }).limit(15);
    return r.data || [];
  }

  // Exclusão de verdade da conta (auth.users) via Edge Function — precisa da
  // service role key, que nunca fica no navegador. Ver supabase/functions
  // (deploy feito via MCP). Pedidos/cupons do revendedor NÃO são apagados,
  // só perdem a referência ao dono (ver migration_006).
  async function deleteReseller(userId) {
    var session = await getSession();
    if (!session) return { error: new Error('Sem sessão ativa') };

    var response = await fetch(window.DUPURO_SUPABASE_URL + '/functions/v1/admin-delete-reseller', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': 'Bearer ' + session.access_token
      },
      body: JSON.stringify({ userId: userId })
    });
    var body = await response.json().catch(function () { return {}; });
    if (!response.ok) return { error: new Error(body.error || 'Falha ao excluir conta') };
    return { error: null };
  }

  // Troca a senha do admin logado. Mesmo mecanismo do revendedor: exige sessão
  // ativa e o Supabase valida tamanho mínimo e recusa senha igual à atual.
  async function changePassword(novaSenha) {
    var session = await getSession();
    if (!session) return { error: new Error('Sem sessão ativa') };
    var result = await client.auth.updateUser({ password: novaSenha });
    return { error: result.error };
  }

  // ---------- Administradores ----------
  // Lista as contas com papel de admin (acesso total ao painel).
  async function getAdmins() {
    var result = await client
      .from('profiles')
      .select('id, nome, empresa, email, created_at')
      .eq('role', 'admin')
      .order('nome', { ascending: true });
    return result.data || [];
  }

  // Lista as contas de atendente (caixa/PDV da loja).
  async function getAtendentes() {
    var result = await client
      .from('profiles')
      .select('id, nome, empresa, email, created_at')
      .eq('role', 'atendente')
      .order('nome', { ascending: true });
    return result.data || [];
  }

  // Id da conta logada — usado pra impedir que o admin rebaixe a si mesmo.
  async function getCurrentUserId() {
    var session = await getSession();
    return session ? session.user.id : null;
  }

  // Promove/rebaixa uma conta entre 'revendedor', 'admin' e 'atendente'. Ao virar
  // admin ou atendente, força status 'aprovado' (precisam poder entrar). A policy
  // profiles_update_own_or_admin deixa um admin alterar qualquer perfil.
  async function setProfileRole(id, role) {
    var patch = { role: role };
    if (role === 'admin' || role === 'atendente') patch.status = 'aprovado';
    var result = await client.from('profiles').update(patch).eq('id', id);
    return { error: result.error };
  }

  // ---------- Pedidos ----------
  // Junta orders + profiles no cliente (não há FK direta entre as duas
  // tabelas para o PostgREST embutir automaticamente).
  async function getAllOrders() {
    // As três leituras são independentes: vão juntas, não uma depois da outra.
    // O tipo de cada produto (varejo/atacado) classifica o pedido em BALCÃO x
    // ATACADO POR PRODUTO (não por canal): copo/peso e embalado varejo = balcão;
    // embalado atacado = atacado, mesmo vendido no caixa.
    var r = await Promise.all([
      client
        .from('orders')
        .select('id, revendedor_id, numero, data, itens, valor, status, produto_id, quantidade, sabor, usa_estoque, origem, created_at, forma_pagamento, pagamentos, entrega, entrega_info')
        .order('data', { ascending: false }),
      getResellers(),
      client.from('products').select('id, tipo')
    ]);
    var ordersResult = r[0], resellers = r[1], prodsRes = r[2];
    if (ordersResult.error) return [];

    var byId = {};
    resellers.forEach(function (r) { byId[r.id] = r; });

    var tipoProduto = {};
    (prodsRes.data || []).forEach(function (p) { tipoProduto[p.id] = p.tipo; });

    // Agrupa por numero: 1 objeto por pedido, reunindo seus itens.
    var byNum = {};
    var order = [];
    (ordersResult.data || []).forEach(function (o) {
      var g = byNum[o.numero];
      if (!g) {
        var reseller = byId[o.revendedor_id];
        // Venda de loja (caixa): balcão avulso não tem revendedor; se tiver, é a
        // retirada de um revendedor. Rotula como "loja" para o admin distinguir.
        var nome;
        if (reseller) nome = (reseller.empresa || reseller.nome) + (o.origem === 'loja' ? ' (loja)' : '');
        else if (o.origem === 'loja') nome = o.revendedor_id ? 'Revendedor (loja)' : 'Balcão (loja)';
        else nome = o.revendedor_id ? '—' : 'Revendedor removido';
        g = byNum[o.numero] = {
          id: o.numero, numero: o.numero,
          revendedorId: o.revendedor_id,
          revendedorNome: nome,
          origem: o.origem || null, // 'loja' = caixa/PDV; outro = painel do revendedor
          categoria: 'balcao',      // vira 'atacado' se algum item for produto de atacado
          data: o.data, status: o.status, valor: 0, items: [],
          // pro 'Detalhes': quando foi lançado e como foi pago (repetidos por linha no banco)
          criadoEm: o.created_at || null, formaPagamento: o.forma_pagamento || null,
          pagamentos: o.pagamentos || null, entrega: !!o.entrega,
          // pedido do revendedor: { tipo, data, turno, pagamento, forma, endereco, observacao }
          entregaInfo: o.entrega_info || null,
          usaEstoque: o.usa_estoque !== false
        };
        order.push(g);
      }
      var catItem = tipoProduto[o.produto_id] === 'atacado' ? 'atacado' : 'balcao';
      if (catItem === 'atacado') g.categoria = 'atacado';
      g.valor += Number(o.valor);
      g.items.push({ id: o.id, produtoId: o.produto_id, quantidade: o.quantidade, sabor: o.sabor, itens: o.itens, valor: Number(o.valor), status: o.status, categoria: catItem });
    });
    order.forEach(function (g) { g.itens = g.items.map(function (i) { return i.itens; }).join(' · '); });
    return order;
  }

  // Próximo número de pedido (PED-XXXX), calculado no banco por next_pedido_numero
  // (migration_021) — única fonte pros três canais, sem colidir com as vendas de
  // loja (VND-XXXX). A função é `stable`: dá pra chamar só pra pré-visualizar.
  async function getNextOrderNumber() {
    var result = await client.rpc('next_pedido_numero');
    if (result.error || !result.data) return null;
    return result.data;
  }

  // Pedido com vários itens ("carrinho"): N linhas com o MESMO numero, para o
  // mesmo revendedor/data/status. Insert de array = atômico (se um item faltar
  // estoque, o pedido inteiro é revertido).
  // header.usaEstoque = false: o pedido não valida nem altera o estoque (usado
  // para lançar pedidos antigos de produtos hoje esgotados). Só o admin pode —
  // a policy orders_insert_self obriga usa_estoque = true para o revendedor.
  async function createOrderCart(header, items) {
    if (!items || !items.length) return { error: new Error('Carrinho vazio') };
    var numero = await getNextOrderNumber();
    if (!numero) return { error: new Error('Não foi possível gerar o número do pedido') };
    var usaEstoque = header.usaEstoque !== false;
    var rows = items.map(function (it) {
      return {
        revendedor_id: header.revendedorId,
        numero: numero,
        data: header.data,
        itens: it.itens,
        valor: it.valor,
        status: header.status,
        produto_id: it.produtoId || null,
        quantidade: it.quantidade || null,
        sabor: it.sabor || null,
        usa_estoque: usaEstoque
      };
    });
    var result = await client.from('orders').insert(rows);
    return { error: result.error, numero: numero };
  }

  async function updateOrder(orderId, order) {
    var result = await client.from('orders').update({
      revendedor_id: order.revendedorId,
      data: order.data,
      itens: order.itens,
      valor: order.valor,
      status: order.status,
      produto_id: order.produtoId || null,
      quantidade: order.quantidade || null,
      sabor: order.sabor || null
    }).eq('id', orderId);
    return { error: result.error };
  }

  async function deleteOrder(orderId) {
    var result = await client.from('orders').delete().eq('id', orderId);
    return { error: result.error };
  }

  // Ações no pedido inteiro (todas as linhas com o mesmo numero).
  async function updateOrderStatusByNumero(numero, status) {
    var result = await client.from('orders').update({ status: status }).eq('numero', numero);
    return { error: result.error };
  }

  async function deleteOrderByNumero(numero) {
    var result = await client.from('orders').delete().eq('numero', numero);
    return { error: result.error };
  }

  // Trilha de alterações/cancelamentos de venda de loja (migration_022). Só o
  // admin lê (RLS). Resolve o nome de quem fez a ação e resume o estado anterior.
  async function getOrderAudits() {
    var result = await client
      .from('order_audits')
      .select('id, numero, acao, motivo, snapshot, atendente_id, created_at')
      .order('created_at', { ascending: false });
    if (result.error) return [];

    var ids = [];
    (result.data || []).forEach(function (a) { if (a.atendente_id && ids.indexOf(a.atendente_id) === -1) ids.push(a.atendente_id); });
    var nomeById = {};
    if (ids.length) {
      var profs = await client.from('profiles').select('id, nome, email').in('id', ids);
      (profs.data || []).forEach(function (p) { nomeById[p.id] = p.nome || p.email || 'Atendente'; });
    }

    return (result.data || []).map(function (a) {
      var snap = a.snapshot || [];
      var itensAntes = snap.map(function (o) { return o.itens; }).filter(Boolean).join(', ');
      var valorAntes = snap.reduce(function (s, o) { return s + (Number(o.valor) || 0); }, 0);
      return {
        id: a.id, numero: a.numero, acao: a.acao, motivo: a.motivo,
        quem: a.atendente_id ? (nomeById[a.atendente_id] || 'Atendente') : 'Atendente',
        quando: a.created_at,
        itensAntes: itensAntes, valorAntes: valorAntes
      };
    });
  }

  // ---------- Produtos ----------
  async function getProducts() {
    var result = await client
      .from('products')
      .select('id, nome, preco, imagem_url, tipo, multissabor, multissabor_incluir_acai, estoque, pedido_minimo, litros, estoque_ref, estoque_ref_sabor, modo, acomp_gratis, acomp_extra_preco, ncm, csosn, cfop, icms_origem, product_flavor_stock(sabor, estoque)')
      .order('nome', { ascending: true });
    if (result.error) return [];
    var raw = result.data || [];
    var byId = {};
    raw.forEach(function (p) { byId[p.id] = p; });

    return raw.map(function (p) {
      var multissabor = !!p.multissabor;
      var incluiAcai = p.multissabor_incluir_acai !== false;
      var shared = !!p.estoque_ref;
      // Fonte do estoque: dono (estoque_ref) ou o próprio produto.
      var source = (shared && byId[p.estoque_ref]) ? byId[p.estoque_ref] : p;
      var donoNome = (shared && byId[p.estoque_ref]) ? byId[p.estoque_ref].nome : null;
      var sourceFlavors = (source.product_flavor_stock || []).map(function (s) {
        return { sabor: s.sabor, estoque: Number(s.estoque) || 0 };
      });

      var sabores = sourceFlavors;
      var estoqueTotal;
      if (p.estoque_ref_sabor) {
        var row = sourceFlavors.filter(function (s) { return s.sabor === p.estoque_ref_sabor; })[0];
        estoqueTotal = row ? row.estoque : 0;
        sabores = [];
      } else if (multissabor) {
        if (!incluiAcai) sabores = sourceFlavors.filter(function (s) { return s.sabor !== 'Açaí'; });
        estoqueTotal = sabores.reduce(function (sum, s) { return sum + s.estoque; }, 0);
      } else {
        estoqueTotal = Number(source.estoque) || 0;
      }

      return {
        id: p.id, nome: p.nome, preco: Number(p.preco), imagemUrl: p.imagem_url,
        tipo: p.tipo || 'varejo', multissabor: multissabor,
        multissaborIncluirAcai: incluiAcai,
        estoque: Number(p.estoque) || 0, sabores: sabores, estoqueTotal: estoqueTotal,
        pedidoMinimo: Number(p.pedido_minimo) || 1,
        compartilhado: shared, donoNome: donoNome,
        estoqueRefId: p.estoque_ref || null, estoqueRefSabor: p.estoque_ref_sabor || null,
        modo: p.modo || 'embalado',
        acompGratis: Number(p.acomp_gratis) || 0,
        acompExtraPreco: Number(p.acomp_extra_preco) || 0,
        litros: Number(p.litros) || 0,
        ncm: p.ncm || null, csosn: p.csosn || null, cfop: p.cfop || null, icmsOrigem: p.icms_origem || '0'
      };
    });
  }

  // Grava a classificação fiscal (NFC-e) numa ou mais linhas de products. Usado
  // pelo formulário de produto (perfil fiscal escolhido no admin). fiscal =
  // { ncm, csosn, cfop, origem }.
  async function aplicarFiscal(ids, fiscal) {
    var lista = (ids || []).filter(function (x) { return x != null; });
    if (!lista.length || !fiscal) return { error: null };
    var patch = { ncm: fiscal.ncm, csosn: fiscal.csosn, cfop: fiscal.cfop, icms_origem: fiscal.origem || '0' };
    var r = await client.from('products').update(patch).in('id', lista);
    return { error: r.error };
  }

  // Salva o estoque por sabor de um produto multissabor: grava os sabores
  // informados e apaga as linhas de sabores que não estão mais na lista (ex:
  // Açaí quando "incluir açaí" é desmarcado). entries: [{sabor, estoque}].
  async function saveFlavorStock(produtoId, entries) {
    var sabores = entries.map(function (e) { return e.sabor; });
    // apaga sabores fora da lista atual
    var del = client.from('product_flavor_stock').delete().eq('produto_id', produtoId);
    if (sabores.length) del = del.not('sabor', 'in', '(' + sabores.map(function (s) { return '"' + s + '"'; }).join(',') + ')');
    await del;
    if (!entries.length) return { error: null };
    var rows = entries.map(function (e) { return { produto_id: produtoId, sabor: e.sabor, estoque: e.estoque }; });
    var result = await client.from('product_flavor_stock').upsert(rows, { onConflict: 'produto_id,sabor' });
    return { error: result.error };
  }

  // Cria um produto; se houver arquivo de imagem, sobe pro bucket 'produtos'
  // (público para leitura, upload restrito ao admin via RLS de storage).
  // Atualiza um produto; se houver novo arquivo de imagem, sobe pro bucket e
  // apaga a imagem antiga (best-effort). Sem arquivo novo, mantém a imagem atual.
  function updateProduct(product, nome, preco, tipo, multissabor, multissaborIncluirAcai, estoque, pedidoMinimo, file, litros) {
    return uploadAndSaveProduct(product, nome, preco, tipo, multissabor, multissaborIncluirAcai, estoque, pedidoMinimo, file, litros);
  }

  async function uploadAndSaveProduct(product, nome, preco, tipo, multissabor, multissaborIncluirAcai, estoque, pedidoMinimo, file, litros) {
    var imagemUrl = product ? product.imagemUrl : null;
    if (file) {
      var path = Date.now() + '-' + file.name.replace(/[^a-zA-Z0-9._-]/g, '_');
      var upload = await client.storage.from('produtos').upload(path, file);
      if (upload.error) return { error: upload.error };
      imagemUrl = client.storage.from('produtos').getPublicUrl(path).data.publicUrl;

      if (product && product.imagemUrl) {
        var marker = '/produtos/';
        var idx = product.imagemUrl.indexOf(marker);
        if (idx !== -1) {
          var oldPath = decodeURIComponent(product.imagemUrl.substring(idx + marker.length));
          await client.storage.from('produtos').remove([oldPath]);
        }
      }
    }
    var payload = { nome: nome, preco: preco, imagem_url: imagemUrl, tipo: tipo || 'varejo', multissabor: !!multissabor, multissabor_incluir_acai: !!multissaborIncluirAcai, estoque: estoque };
    // pedido_minimo só vale no varejo; no atacado a regra é de litros por pedido (não sobrescreve a coluna).
    if (pedidoMinimo != null) payload.pedido_minimo = pedidoMinimo || 1;
    if (litros != null) payload.litros = litros;
    var result = product
      ? await client.from('products').update(payload).eq('id', product.id).select('id').single()
      : await client.from('products').insert(payload).select('id').single();
    return { error: result.error, id: result.data ? result.data.id : (product ? product.id : null) };
  }

  async function deleteProduct(product) {
    // Remove a imagem do storage primeiro (best-effort — não bloqueia a exclusão)
    if (product.imagemUrl) {
      var marker = '/produtos/';
      var idx = product.imagemUrl.indexOf(marker);
      if (idx !== -1) {
        var path = decodeURIComponent(product.imagemUrl.substring(idx + marker.length));
        await client.storage.from('produtos').remove([path]);
      }
    }
    var result = await client.from('products').delete().eq('id', product.id);
    return { error: result.error };
  }

  // Exclui uma linha de produto por id (usado para remover a linha parceira de um
  // par varejo/atacado). Não mexe em imagem (é compartilhada com a linha dona).
  async function deleteProductById(id) {
    var result = await client.from('products').delete().eq('id', id);
    return { error: result.error };
  }

  // ---------- Produto varejo+atacado (estoque compartilhado) ----------
  // Salva um produto que pode existir como varejo, atacado ou AMBOS. Quando é
  // "ambos", vira DUAS linhas em products com o MESMO estoque: uma "dona" (guarda
  // o estoque, estoque_ref null) e uma "parceira" do outro tipo (estoque_ref → dona).
  // Preço e pedido mínimo são próprios de cada tipo; nome/imagem/multissabor são
  // compartilhados. Reconcilia criação, edição e conversões (add/remove um tipo),
  // movendo o estoque de dona quando o tipo que a guardava é desmarcado.
  //
  // spec = {
  //   existing: { ownerId, ownerTipo, partnerId, partnerTipo } | null,
  //   nome, multissabor, incluirAcai, estoque, flavorEntries,
  //   varejo: { on, preco, pedidoMinimo }, atacado: { on, preco, pedidoMinimo },
  //   file, currentImageUrl
  // }
  async function saveDualProduct(spec) {
    var vOn = spec.varejo.on, aOn = spec.atacado.on;
    if (!vOn && !aOn) return { error: new Error('Selecione varejo, atacado ou ambos.') };

    // Imagem: sobe uma vez e usa nas duas linhas; troca a antiga se veio arquivo novo.
    var imagemUrl = spec.currentImageUrl || null;
    if (spec.file) {
      var path = Date.now() + '-' + spec.file.name.replace(/[^a-zA-Z0-9._-]/g, '_');
      var upload = await client.storage.from('produtos').upload(path, spec.file);
      if (upload.error) return { error: upload.error };
      imagemUrl = client.storage.from('produtos').getPublicUrl(path).data.publicUrl;
      if (spec.currentImageUrl) {
        var marker = '/produtos/';
        var idx = spec.currentImageUrl.indexOf(marker);
        if (idx !== -1) await client.storage.from('produtos').remove([decodeURIComponent(spec.currentImageUrl.substring(idx + marker.length))]);
      }
    }

    var ex = spec.existing || {};
    var byTipo = {};
    if (ex.ownerTipo) byTipo[ex.ownerTipo] = ex.ownerId;
    if (ex.partnerTipo) byTipo[ex.partnerTipo] = ex.partnerId;

    // Tipo dono do estoque: mantém o atual se ainda estiver ligado; senão, o que sobrou.
    var ownerTipo;
    if (ex.ownerTipo && ((ex.ownerTipo === 'varejo' && vOn) || (ex.ownerTipo === 'atacado' && aOn))) ownerTipo = ex.ownerTipo;
    else ownerTipo = vOn ? 'varejo' : 'atacado';
    var partnerTipo = ownerTipo === 'varejo' ? 'atacado' : 'varejo';
    var partnerOn = ownerTipo === 'varejo' ? aOn : vOn;
    function td(t) { return t === 'varejo' ? spec.varejo : spec.atacado; }

    // 1) Linha DONA (guarda o estoque). Reaproveita a linha existente do tipo dono
    //    (pode ser a antiga parceira "promovida" a dona — estoque_ref volta a null).
    var od = td(ownerTipo);
    var ownerPayload = {
      nome: spec.nome, preco: od.preco, imagem_url: imagemUrl,
      tipo: ownerTipo, multissabor: !!spec.multissabor, multissabor_incluir_acai: !!spec.incluirAcai,
      estoque: spec.multissabor ? 0 : spec.estoque,
      estoque_ref: null, estoque_ref_sabor: null,
      modo: 'embalado', acomp_gratis: 0, acomp_extra_preco: 0,
      litros: spec.litros || 0
    };
    if (ownerTipo === 'varejo') ownerPayload.pedido_minimo = od.pedidoMinimo || 1;
    var ownerId = byTipo[ownerTipo] || null;
    var partnerIdOut = null;
    var res;
    if (ownerId) res = await client.from('products').update(ownerPayload).eq('id', ownerId).select('id').single();
    else res = await client.from('products').insert(ownerPayload).select('id').single();
    if (res.error) return { error: res.error };
    ownerId = res.data.id;
    var fs = await saveFlavorStock(ownerId, spec.multissabor ? spec.flavorEntries : []);
    if (fs.error) return { error: fs.error };

    // 2) Linha PARCEIRA (outro tipo), se ligado — divide o estoque (estoque_ref → dona).
    var partnerId = byTipo[partnerTipo] || null;
    if (partnerOn) {
      var pd = td(partnerTipo);
      var partnerPayload = {
        nome: spec.nome, preco: pd.preco, imagem_url: imagemUrl,
        tipo: partnerTipo, multissabor: !!spec.multissabor, multissabor_incluir_acai: !!spec.incluirAcai,
        estoque: 0,
        estoque_ref: ownerId, estoque_ref_sabor: null,
        modo: 'embalado', acomp_gratis: 0, acomp_extra_preco: 0,
        litros: spec.litros || 0
      };
      if (partnerTipo === 'varejo') partnerPayload.pedido_minimo = pd.pedidoMinimo || 1;
      var pres;
      if (partnerId) pres = await client.from('products').update(partnerPayload).eq('id', partnerId).select('id').single();
      else pres = await client.from('products').insert(partnerPayload).select('id').single();
      if (pres.error) return { error: pres.error };
      partnerIdOut = pres.data.id;
      // Parceira nunca guarda estoque próprio (lê o da dona).
      if (spec.multissabor) { var pfs = await saveFlavorStock(pres.data.id, []); if (pfs.error) return { error: pfs.error }; }
    } else if (partnerId) {
      // Tipo parceiro foi desmarcado: remove a linha dele.
      await client.from('products').delete().eq('id', partnerId);
    }

    return { error: null, ownerId: ownerId, partnerId: partnerIdOut };
  }

  // ---------- Produto da loja: copo e self-service (migration_019) ----------
  // Copo e self-service são vendidos só no balcão (caixa): uma única linha em
  // products, sem tipo atacado/varejo duplo, sem multissabor e sem estoque por
  // unidade. No 'copo', preco = valor do copo + regra de acompanhamentos; no
  // 'peso', preco = R$/kg.
  //
  // spec = { existing: { ownerId, partnerId } | null, modo: 'copo'|'peso',
  //          nome, preco, acompGratis, acompExtraPreco, file, currentImageUrl }
  async function saveStoreProduct(spec) {
    var imagemUrl = spec.currentImageUrl || null;
    if (spec.file) {
      var path = Date.now() + '-' + spec.file.name.replace(/[^a-zA-Z0-9._-]/g, '_');
      var upload = await client.storage.from('produtos').upload(path, spec.file);
      if (upload.error) return { error: upload.error };
      imagemUrl = client.storage.from('produtos').getPublicUrl(path).data.publicUrl;
      if (spec.currentImageUrl) {
        var marker = '/produtos/';
        var idx = spec.currentImageUrl.indexOf(marker);
        if (idx !== -1) await client.storage.from('produtos').remove([decodeURIComponent(spec.currentImageUrl.substring(idx + marker.length))]);
      }
    }

    var ex = spec.existing || {};
    var payload = {
      nome: spec.nome, preco: spec.preco, imagem_url: imagemUrl,
      tipo: 'varejo', multissabor: false, multissabor_incluir_acai: true,
      estoque: 0, pedido_minimo: 1, estoque_ref: null, estoque_ref_sabor: null,
      modo: spec.modo,
      acomp_gratis: spec.modo === 'copo' ? (spec.acompGratis || 0) : 0,
      acomp_extra_preco: spec.modo === 'copo' ? (spec.acompExtraPreco || 0) : 0
    };

    var res = ex.ownerId
      ? await client.from('products').update(payload).eq('id', ex.ownerId).select('id').single()
      : await client.from('products').insert(payload).select('id').single();
    if (res.error) return { error: res.error };

    // Virou produto de loja: some com o que só fazia sentido no modo embalado
    // (linha parceira varejo/atacado e estoque por sabor).
    if (ex.partnerId) await client.from('products').delete().eq('id', ex.partnerId);
    if (ex.ownerId) await saveFlavorStock(res.data.id, []);

    return { error: null, ownerId: res.data.id };
  }

  // ---------- Configurações (migration_023) ----------
  // Pedido mínimo do revendedor, em litros por pedido (caixas de 5 L e 10 L).
  async function getLitrosMinimoPedido() {
    var result = await client.from('app_settings').select('valor').eq('chave', 'litros_minimo_pedido').maybeSingle();
    if (result.error || !result.data) return 30;
    return Number(result.data.valor) || 30;
  }

  async function setLitrosMinimoPedido(litros) {
    var result = await client.from('app_settings')
      .upsert({ chave: 'litros_minimo_pedido', valor: litros, atualizado_em: new Date().toISOString() }, { onConflict: 'chave' });
    return { error: result.error };
  }

  // Pedido mínimo do delivery, em reais (só produtos, sem taxa de entrega).
  // Fica em delivery_config.config.pedido_minimo_delivery (migration_075); 0 = sem mínimo.
  async function getPedidoMinimoDelivery() {
    var r = await client.from('delivery_config').select('config').eq('id', 1).maybeSingle();
    if (r.error || !r.data || !r.data.config) return 0;
    var n = Number(r.data.config.pedido_minimo_delivery);
    return isFinite(n) && n >= 0 ? n : 0;
  }

  async function setPedidoMinimoDelivery(valor) {
    var n = Number(valor);
    if (!isFinite(n) || n < 0) return { error: { message: 'Informe um valor em reais, de 0 em diante.' } };
    if (n > 1000) return { error: { message: 'O valor máximo permitido é R$ 1.000,00.' } };
    n = Math.round(n * 100) / 100;
    // Lê a config de novo na hora de gravar: só muda o mínimo, as outras chaves ficam como estão.
    var cur = await client.from('delivery_config').select('config').eq('id', 1).single();
    if (cur.error) return { error: cur.error };
    var cfg = Object.assign({}, cur.data.config || {}, { pedido_minimo_delivery: n });
    var up = await client.from('delivery_config').update({ config: cfg, atualizado_em: new Date().toISOString() }).eq('id', 1).select('id');
    if (up.error) return { error: up.error };
    if (!up.data || !up.data.length) return { error: { message: 'Não foi possível salvar (sem permissão?)' } };
    return { error: null, valor: n };
  }

  // ---------- Acompanhamentos (migration_019) ----------
  async function getAcompanhamentos() {
    var result = await client
      .from('acompanhamentos')
      .select('id, nome, tipo, preco, ativo, ordem')
      .order('ordem', { ascending: true })
      .order('nome', { ascending: true });
    if (result.error) return [];
    return (result.data || []).map(function (a) {
      return {
        id: a.id, nome: a.nome, tipo: a.tipo || 'gratuito',
        preco: Number(a.preco) || 0, ativo: a.ativo !== false, ordem: Number(a.ordem) || 0
      };
    });
  }

  async function saveAcompanhamento(spec) {
    var payload = {
      nome: spec.nome, tipo: spec.tipo,
      preco: spec.tipo === 'pago' ? (spec.preco || 0) : 0,
      ativo: spec.ativo !== false, ordem: spec.ordem || 0
    };
    var result = spec.id
      ? await client.from('acompanhamentos').update(payload).eq('id', spec.id)
      : await client.from('acompanhamentos').insert(payload);
    return { error: result.error };
  }

  async function setAcompanhamentoAtivo(id, ativo) {
    var result = await client.from('acompanhamentos').update({ ativo: !!ativo }).eq('id', id);
    return { error: result.error };
  }

  async function deleteAcompanhamento(id) {
    var result = await client.from('acompanhamentos').delete().eq('id', id);
    return { error: result.error };
  }

  // ---------- Ajuste manual de estoque (migration_042) ----------
  // delta > 0 soma, < 0 tira; o banco recusa se o estoque ficaria negativo.
  async function ajustarEstoque(produtoId, sabor, delta, motivo) {
    var r = await client.rpc('ajustar_estoque', { p_produto_id: produtoId, p_sabor: sabor || null, p_delta: delta, p_motivo: motivo });
    return { error: r.error, estoque: r.data };
  }
  async function getAjustesEstoque() {
    var r = await client.from('estoque_ajustes')
      .select('id, produto_nome, sabor, delta, motivo, criado_em')
      .order('criado_em', { ascending: false }).limit(15);
    return r.error ? [] : (r.data || []);
  }

  // ---------- Solicitações do caixa (saída de estoque pedida pela atendente) ----------
  // Só o admin vê e decide (RLS). Erro vira exceção: quem chama decide o que mostrar.
  // Pendentes sem limite (nunca somem da fila); decididas, as 30 mais recentes. Pendentes primeiro.
  async function getSolicitacoesEstoque() {
    var campos = 'id, motivo, motivo_outro, status, solicitante_nome, criado_em, decidido_em, recusa_motivo, estoque_solicitacao_itens(produto_id, produto_nome, sabor, quantidade)';
    var pend = await client.from('estoque_solicitacoes').select(campos)
      .eq('status', 'pendente').order('criado_em', { ascending: false });
    if (pend.error) throw pend.error;
    var decid = await client.from('estoque_solicitacoes').select(campos)
      .neq('status', 'pendente').order('criado_em', { ascending: false }).limit(30);
    if (decid.error) throw decid.error;
    return (pend.data || []).concat(decid.data || []);
  }
  // Aprovar baixa o estoque no banco (um ajuste por item); recusar leva o motivo.
  async function decidirSolicitacaoEstoque(id, aprovar, recusaMotivo) {
    var r = await client.rpc('estoque_decidir_solicitacao', { p_id: id, p_aprovar: !!aprovar, p_recusa_motivo: aprovar ? null : (recusaMotivo || null) });
    return { error: r.error };
  }

  // Vendas com cupom fiscal autorizado: no admin elas não podem ser excluídas nem
  // corrigidas sem aviso (o cupom só se cancela pelo caixa, em até 30 min).
  async function getNumerosComNfce() {
    var r = await client.from('nfce_emissoes').select('venda_numero').eq('status', 'autorizado');
    var set = {};
    (r.data || []).forEach(function (e) { set[e.venda_numero] = true; });
    return set;
  }

  // ---------- Notas fiscais (NFC-e) e taxa do entregador (migration_058) ----------
  // Todas as notas autorizadas/canceladas, mais novas primeiro (busca é na tela).
  async function getNfceEmissoes() {
    var r = await client
      .from('nfce_emissoes')
      .select('id, venda_numero, ambiente, status, chave, numero_nfce, serie, protocolo, url_danfe, url_xml, qrcode, valor, payload, criado_em, cancelado_em, xml_path, xml_canc_path')
      .in('status', ['autorizado', 'cancelado'])
      .order('criado_em', { ascending: false })
      .limit(1000);
    if (r.error) throw r.error;
    return r.data || [];
  }
  // Copia pro Storage (bucket privado 'nfce') o XML das notas que ainda não têm
  // cópia. Roda na Edge Function nfce-arquivo; só o que falta, em lote.
  async function guardarCopiasNfce() {
    var r = await client.functions.invoke('nfce-arquivo', { body: {} });
    if (r.error) throw r.error;
    return r.data || {};
  }
  // Link temporário (2 min) pra abrir a cópia guardada do XML.
  async function getLinkXmlGuardado(caminho) {
    var r = await client.storage.from('nfce').createSignedUrl(caminho, 120, { download: true });
    if (r.error) throw r.error;
    return r.data.signedUrl;
  }
  // Uma linha por entrega ENTREGUE com taxa (delivery, revenda, loja) e o dia da
  // entrega; a soma por mês é feita na tela.
  async function getTaxasEntrega() {
    var r = await client.rpc('admin_taxas_entrega');
    if (r.error) throw r.error;
    return r.data || [];
  }

  // ---------- Delivery ----------
  // Pedidos do Dupuro Delivery (clientes de casa). Só admin lê (RLS is_admin()).
  async function getDeliveryPedidos() {
    var r = await client
      .from('delivery_pedidos')
      .select('id, codigo, token, cliente_nome, cliente_telefone, endereco, complemento, total, itens, periodo, data_entrega, status, criado_em, pagar_na_entrega, forma_entrega, troco_para, recebido_forma, recebido_em, mp_status, mp_payment_id')
      .order('criado_em', { ascending: false })
      .limit(200);
    return r.error ? [] : (r.data || []);
  }

  // Financeiro pendente: grupos de itens financeiros que ficaram sem resolução
  // automática (Valor divergente, PIX pago com webhook perdido, estorno no MP,
  // checkout revenda travado). Usa os delivery carregados e faz uma consulta
  // separada em revenda_checkouts (status = erro).
  async function getFinanceiroPendente(revPorId) {
    var dlv = await getDeliveryPedidos();
    var g1 = [], g2 = [], g3 = [];
    dlv.forEach(function (d) {
      if (d.mp_status === 'valor_divergente') { g1.push(d); return; }
      var temMP = !!d.mp_payment_id && d.mp_payment_id !== null;
      var mpAprovado = d.mp_status === 'approved' || d.mp_status === 'valor_divergente';
      if ((d.status === 'aguardando_pagamento' || d.status === 'expirado') && temMP) { g2.push(d); return; }
      if ((d.status === 'cancelado' || d.status === 'expirado') && mpAprovado) { g3.push(d); return; }
    });
    var ckR = await client.from('revenda_checkouts').select('id, token, revendedor_id, total, status, erro, mp_payment_id, criado_em, numero').eq('status', 'erro');
    var errMsg = ckR.error ? 'revenda_checkouts indisponível: ' + String(ckR.error.message || ckR.error) : null;
    return { g1: g1, g2: g2, g3: g3, g4: (ckR.data || []), erro: errMsg, revPorId: revPorId };
  }

  // Pago → saiu pra entrega → entregue (o horário de cada passo fica gravado).
  // recebidoForma: pedido pago na entrega (migration_049) — como o entregador recebeu.
  async function setDeliveryStatus(id, status, recebidoForma) {
    var campos = { status: status, atualizado_em: new Date().toISOString() };
    if (status === 'em_rota') campos.saiu_em = campos.atualizado_em;
    if (status === 'entregue') campos.entregue_em = campos.atualizado_em;
    if (status === 'entregue' && recebidoForma) { campos.recebido_forma = recebidoForma; campos.recebido_em = campos.atualizado_em; }
    if (status !== 'entregue') { campos.recebido_forma = null; campos.recebido_em = null; } // "Desfazer" do entregue
    var r = await client.from('delivery_pedidos').update(campos).eq('id', id);
    return { error: r.error };
  }
  // O cliente só vê o entregador no mapa se o pedido for parada de uma rota já
  // iniciada (Rotas → Iniciar rota, migration_050). true/false; null se não deu pra conferir.
  async function deliveryEmRotaIniciada(codigo) {
    var r = await client.from('rota_paradas').select('id, rotas!inner(status)')
      .eq('ref', codigo).eq('rotas.status', 'em_andamento').limit(1);
    return r.error ? null : (r.data || []).length > 0;
  }
  // Cancela uma entrega confirmada e devolve o estoque (pago online: estornar no MP).
  async function cancelarDelivery(id) {
    var r = await client.rpc('delivery_cancelar', { p_id: id });
    return { error: r.error, data: r.data };
  }

  // ---------- Leads da Puri (assistente do site) ----------
  // Conversas do assistente que viraram lead; visita_status 'pedida' = vendedor com amostras esperando contato.
  // ambiente: 'prod' (padrão) ou 'dev' (conversas de teste); qualquer outro valor vira 'prod'.
  async function getLeadsPuri(ambiente) {
    var amb = ambiente === 'dev' ? 'dev' : 'prod';
    var r = await client
      .from('qualificacao_leads')
      .select('id, criado_em, pagina, fluxo, intencao, nome, telefone, cidade, bairro, visita_status, visita_dia, visita_periodo, visita_em, resumo, prioridade, movimento, segmento, anotacoes, lead_profile, status, destino, destino_em, esforco, atendido_em')
      .eq('origem', 'puri')
      .eq('ambiente', amb) // produção por padrão (a Puri de teste grava ambiente 'dev')
      .order('criado_em', { ascending: false })
      .limit(200);
    if (r.error) throw r.error;
    return r.data || [];
  }
  // Detalhe do caso de um lead (pesado: só sob demanda, ao abrir "Ver o caso").
  async function getLeadPuriDetalhe(id) {
    var r = await client
      .from('qualificacao_leads')
      .select('id, simulacao, coerente, historico, jev_log, turns, negocio, atualizado_em')
      .eq('id', id)
      .maybeSingle();
    if (r.error) throw r.error;
    return r.data || {};
  }
  // Marca um lead de contato rápido como atendido (RPC só para admin; grava atendido_em).
  async function setLeadAtendido(id) {
    var r = await client.rpc('admin_lead_atendido', { p_lead: id });
    return { error: r.error, data: r.data };
  }
  // Gasto do mês da Puri com IA e o teto (US$). Só admin; falha -> null (o Início não mostra nada).
  async function getCustoPuri() {
    var r = await client.rpc('puri_custo_mes');
    if (r.error) throw r.error;
    var d = Array.isArray(r.data) ? r.data[0] : r.data;
    if (!d) return null;
    var gasto = Number(d.gasto), teto = Number(d.teto);
    return isFinite(gasto) && isFinite(teto) && teto > 0 ? { gasto: gasto, teto: teto } : null;
  }
  // Custo do mês da Puri por ambiente, serviço e função. Só admin; falha -> propaga o erro.
  async function getCustoPuriDetalhe() {
    var r = await client.rpc('puri_custo_mes_detalhe');
    if (r.error) throw r.error;
    return (Array.isArray(r.data) ? r.data : []).map(function (x) {
      return { ambiente: x.ambiente, servico: x.servico, funcao: x.funcao, chamadas: Number(x.chamadas) || 0, custo_usd: Number(x.custo_usd) || 0, tem_estimado: x.tem_estimado === true };
    });
  }
  // ---- Fatos da Puri (só o Kayo: o banco recusa os outros) ----
  // "versao" volta ao banco exatamente como veio; se mudou em outra tela, a RPC recusa com "Conflito".
  async function getPuriFatos() {
    var r = await client
      .from('puri_fatos')
      .select('assunto, titulo, ordem, travado, aviso, publicado, rascunho, rascunho_em, publicado_em, versao')
      .order('ordem', { ascending: true });
    if (r.error) throw r.error;
    return r.data || [];
  }
  // Textos que já foram publicados e saíram do ar (mais novos primeiro).
  async function getPuriFatoHistorico(assunto) {
    var r = await client
      .from('puri_fatos_historico')
      .select('id, assunto, tipo, texto, criado_em')
      .eq('assunto', assunto)
      .eq('tipo', 'publicado')
      .order('criado_em', { ascending: false })
      .order('id', { ascending: false })
      .limit(20);
    if (r.error) throw r.error;
    return r.data || [];
  }
  function linhaFato(r) { return { error: r.error, data: Array.isArray(r.data) ? r.data[0] : r.data }; }
  async function salvarPuriFato(assunto, texto, versao) {
    return linhaFato(await client.rpc('puri_fato_salvar', { p_assunto: assunto, p_texto: texto, p_versao: versao }));
  }
  async function publicarPuriFato(assunto, versao) {
    return linhaFato(await client.rpc('puri_fato_publicar', { p_assunto: assunto, p_versao: versao }));
  }
  async function descartarPuriFato(assunto, versao) {
    return linhaFato(await client.rpc('puri_fato_descartar', { p_assunto: assunto, p_versao: versao }));
  }
  async function voltarPuriFato(assunto, historicoId, versao) {
    return linhaFato(await client.rpc('puri_fato_voltar', { p_assunto: assunto, p_historico_id: historicoId, p_versao: versao }));
  }
  async function setVisitaStatus(id, status) {
    var r = await client.rpc('admin_visita_status', { p_lead: id, p_status: status });
    return { error: r.error, data: r.data };
  }

  // Contagem leve pro aviso de pedido novo (o admin confere a cada minuto, sem
  // baixar a lista inteira): pedidos de revendedor esperando confirmação, entregas
  // do delivery já pagas e solicitações de estoque do caixa pendentes.
  async function getContagemNovos() {
    var r = await Promise.all([
      // Pedido do revendedor já nasce confirmado (migration_051): conta os abertos.
      client.from('orders').select('numero', { count: 'exact', head: true }).in('status', ['enviado', 'processando']),
      client.from('delivery_pedidos').select('id', { count: 'exact', head: true }).eq('status', 'pago'),
      client.from('estoque_solicitacoes').select('id', { count: 'exact', head: true }).eq('status', 'pendente')
    ]);
    // estoqueSol null = consulta falhou (quem chama não mexe no contador).
    return { pedidos: r[0].count || 0, delivery: r[1].count || 0, estoqueSol: r[2].error ? null : (r[2].count || 0) };
  }

  // ---------- Cupons ----------
  // Só o admin gera e apaga cupons (ver migration_004_cupons_admin.sql).
  async function getAllCoupons() {
    var couponsResult = await client
      .from('coupons')
      .select('id, revendedor_id, code, descricao, desconto_percent, tipo, validade, usado')
      .order('created_at', { ascending: false });
    if (couponsResult.error) return [];

    var resellers = await getResellers();
    var byId = {};
    resellers.forEach(function (r) { byId[r.id] = r; });

    return (couponsResult.data || []).map(function (c) {
      var reseller = byId[c.revendedor_id];
      return {
        id: c.id,
        code: c.code,
        desc: c.descricao,
        pct: c.desconto_percent || 0,
        tipo: c.tipo || 'pct',
        validade: c.validade,
        usado: c.usado,
        revendedorNome: reseller ? (reseller.empresa || reseller.nome) : 'Cupom geral (delivery)'
      };
    });
  }

  async function generateCoupon(revendedorId, desc, discountPercent, validDays, tipo) {
    tipo = tipo || 'pct';
    var code = 'DUPURO-' + (tipo === 'frete' ? 'FRETE-' : '') + Math.random().toString(36).substring(2, 7).toUpperCase();
    var validade = new Date();
    validade.setDate(validade.getDate() + (validDays || 30));

    var result = await client.from('coupons').insert({
      revendedor_id: revendedorId || null,
      code: code,
      descricao: desc || (tipo === 'frete' ? 'Taxa de entrega grátis' : discountPercent + '% de desconto'),
      desconto_percent: tipo === 'frete' ? null : discountPercent,
      tipo: tipo,
      validade: validade.toISOString().split('T')[0],
      usado: false
    });
    return { error: result.error };
  }

  async function deleteCoupon(couponId) {
    var result = await client.from('coupons').delete().eq('id', couponId);
    return { error: result.error };
  }

  // ---------- Custos de produção (por leva) ----------
  // Tabelas admin-only (migration_024). Cada leva tem gastos (linhas por
  // categoria) e itens (produtos que saíram). O custo por litro é o gasto
  // total dividido pelo total de litros produzidos; o custo de cada produto é
  // rateado por volume. Os totais são calculados aqui na leitura, não gravados.
  async function getProducoes() {
    var prodResult = await client
      .from('producoes')
      .select('id, data, rotulo, observacao, created_at')
      .order('data', { ascending: false })
      .order('id', { ascending: false });
    if (prodResult.error) return [];
    var levas = prodResult.data || [];
    if (!levas.length) return [];

    var ids = levas.map(function (l) { return l.id; });
    var gastosResult = await client
      .from('producao_gastos')
      .select('id, producao_id, descricao, categoria, valor')
      .in('producao_id', ids);
    var itensResult = await client
      .from('producao_itens')
      .select('id, producao_id, produto_id, produto_nome, sabor, quantidade, litros_unit')
      .in('producao_id', ids);

    var gastosBy = {};
    (gastosResult.data || []).forEach(function (g) {
      (gastosBy[g.producao_id] = gastosBy[g.producao_id] || []).push({
        id: g.id, descricao: g.descricao, categoria: g.categoria, valor: Number(g.valor) || 0
      });
    });
    var itensBy = {};
    (itensResult.data || []).forEach(function (it) {
      var qtd = Number(it.quantidade) || 0;
      var lu = Number(it.litros_unit) || 0;
      (itensBy[it.producao_id] = itensBy[it.producao_id] || []).push({
        id: it.id, produtoId: it.produto_id, nome: it.produto_nome, sabor: it.sabor || null,
        quantidade: qtd, litrosUnit: lu, litrosTotal: qtd * lu
      });
    });

    return levas.map(function (l) {
      var gastos = gastosBy[l.id] || [];
      var itens = itensBy[l.id] || [];
      var gastoTotal = gastos.reduce(function (s, g) { return s + g.valor; }, 0);
      var porCategoria = { materia_prima: 0, embalagem: 0, mao_de_obra: 0, contas_fixos: 0 };
      gastos.forEach(function (g) { if (porCategoria[g.categoria] !== undefined) porCategoria[g.categoria] += g.valor; });
      var litrosTotal = itens.reduce(function (s, it) { return s + it.litrosTotal; }, 0);
      var custoPorLitro = litrosTotal > 0 ? gastoTotal / litrosTotal : null;
      return {
        id: l.id, data: l.data, rotulo: l.rotulo, observacao: l.observacao,
        gastos: gastos, itens: itens,
        gastoTotal: gastoTotal, porCategoria: porCategoria,
        litrosTotal: litrosTotal, custoPorLitro: custoPorLitro
      };
    });
  }

  // header = { data, rotulo, observacao }
  // gastos = [{ descricao, categoria, valor }]
  // itens  = [{ produtoId, nome, quantidade, litrosUnit }]
  // Gravar e apagar leva passam pelo banco numa transação só (migration_040):
  // a leva SOMA no estoque, e editar aplica só a diferença entre itens novos e
  // antigos. Se o estoque já foi vendido, o banco recusa e nada muda.
  async function salvarProducao(id, header, gastos, itens) {
    var r = await client.rpc('salvar_producao', {
      p_id: id || null,
      p_header: { data: header.data || null, rotulo: header.rotulo || null, observacao: header.observacao || null },
      p_gastos: (gastos || []).map(function (g) {
        return { descricao: g.descricao || null, categoria: g.categoria, valor: g.valor || 0 };
      }),
      p_itens: (itens || []).map(function (it) {
        return {
          produto_id: it.produtoId || null, produto_nome: it.nome || null, sabor: it.sabor || null,
          quantidade: it.quantidade || 0, litros_unit: it.litrosUnit || 0
        };
      })
    });
    return { error: r.error, id: r.data };
  }
  async function createProducao(header, gastos, itens) { return salvarProducao(null, header, gastos, itens); }
  async function updateProducao(id, header, gastos, itens) { return salvarProducao(id, header, gastos, itens); }

  async function deleteProducao(id) {
    var result = await client.rpc('excluir_producao', { p_id: id });
    return { error: result.error };
  }

  // ---------- Fechamentos de caixa (admin lê tudo) ----------
  async function getCaixaFechamentos() {
    var r = await client
      .from('caixa_sessoes')
      .select('id, atendente_id, status, fundo_troco, aberta_em, fechada_em, dinheiro_contado, dinheiro_esperado, diferenca, resumo')
      .order('aberta_em', { ascending: false })
      .limit(120);
    if (r.error) return [];
    var sessoes = r.data || [];
    var ids = [];
    sessoes.forEach(function (s) { if (s.atendente_id && ids.indexOf(s.atendente_id) === -1) ids.push(s.atendente_id); });
    var nomeById = {};
    if (ids.length) {
      var profs = await client.from('profiles').select('id, nome, email').in('id', ids);
      (profs.data || []).forEach(function (p) { nomeById[p.id] = p.nome || p.email || 'Atendente'; });
    }
    return sessoes.map(function (s) {
      return {
        id: s.id, status: s.status,
        atendente: s.atendente_id ? (nomeById[s.atendente_id] || 'Atendente') : 'Atendente',
        fundoTroco: Number(s.fundo_troco) || 0,
        abertaEm: s.aberta_em, fechadaEm: s.fechada_em,
        dinheiroContado: s.dinheiro_contado != null ? Number(s.dinheiro_contado) : null,
        dinheiroEsperado: s.dinheiro_esperado != null ? Number(s.dinheiro_esperado) : null,
        diferenca: s.diferenca != null ? Number(s.diferenca) : null,
        resumo: s.resumo || null
      };
    });
  }

  // ---------- Promoções do dia (caixa/balcão) ----------
  // Mesma tabela usada pela atendente; o admin também define. Só o dia de hoje.
  function hojeCuiaba() {
    var d = new Date();
    return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
  }
  async function getPromocoesHoje() {
    var result = await client
      .from('caixa_promocoes')
      .select('id, produto_id, tipo, preco_promo, combo_qtd, dia')
      .eq('dia', hojeCuiaba())
      .order('id', { ascending: true });
    if (result.error) return [];
    return (result.data || []).map(function (p) {
      return {
        id: p.id, produtoId: p.produto_id, tipo: p.tipo,
        precoPromo: Number(p.preco_promo),
        comboQtd: p.combo_qtd != null ? Number(p.combo_qtd) : null, dia: p.dia
      };
    });
  }
  async function createPromocao(promo) {
    var session = await getSession();
    var row = {
      produto_id: promo.produtoId,
      tipo: promo.tipo,
      preco_promo: promo.precoPromo,
      combo_qtd: promo.tipo === 'combo' ? promo.comboQtd : null,
      criado_por: session ? session.user.id : null
    };
    var result = await client.from('caixa_promocoes').insert(row).select('id').single();
    return { error: result.error, id: result.data ? result.data.id : null };
  }
  async function deletePromocao(id) {
    var result = await client.from('caixa_promocoes').delete().eq('id', id);
    return { error: result.error };
  }

  // ---------- Cache de leitura ----------
  // Várias telas pedem a mesma lista ao mesmo tempo (revendedores, pedidos,
  // produtos...). Cada leitura fica guardada por 30 s, e qualquer gravação limpa
  // tudo, então a tela seguinte sempre lê o dado novo. Mora aqui, e não na
  // página, pra valer também nas chamadas internas (getAllOrders → getResellers).
  var cacheLeitura = {};
  function limparCache() { cacheLeitura = {}; }
  function comCache(nome, fn) {
    return function () {
      var chave = nome + JSON.stringify(Array.prototype.slice.call(arguments));
      var c = cacheLeitura[chave];
      if (c && Date.now() - c.t < 30000) return c.p;
      var p = fn.apply(null, arguments);
      cacheLeitura[chave] = { t: Date.now(), p: p };
      p.catch(function () { if (cacheLeitura[chave] && cacheLeitura[chave].p === p) delete cacheLeitura[chave]; });
      return p;
    };
  }
  getPendingProfiles = comCache('getPendingProfiles', getPendingProfiles);
  getResellers = comCache('getResellers', getResellers);
  getAdmins = comCache('getAdmins', getAdmins);
  getAtendentes = comCache('getAtendentes', getAtendentes);
  getAllOrders = comCache('getAllOrders', getAllOrders);
  getOrderAudits = comCache('getOrderAudits', getOrderAudits);
  getProducts = comCache('getProducts', getProducts);
  getLitrosMinimoPedido = comCache('getLitrosMinimoPedido', getLitrosMinimoPedido);
  getAcompanhamentos = comCache('getAcompanhamentos', getAcompanhamentos);
  getDeliveryPedidos = comCache('getDeliveryPedidos', getDeliveryPedidos);
  getAvisosPendentes = comCache('getAvisosPendentes', getAvisosPendentes);
  getAjustesEstoque = comCache('getAjustesEstoque', getAjustesEstoque);
  getNumerosComNfce = comCache('getNumerosComNfce', getNumerosComNfce);
  getNfceEmissoes = comCache('getNfceEmissoes', getNfceEmissoes);
  getTaxasEntrega = comCache('getTaxasEntrega', getTaxasEntrega);
  getAllCoupons = comCache('getAllCoupons', getAllCoupons);
  getProducoes = comCache('getProducoes', getProducoes);
  getCaixaFechamentos = comCache('getCaixaFechamentos', getCaixaFechamentos);
  getPromocoesHoje = comCache('getPromocoesHoje', getPromocoesHoje);

  // ---------- Feedbacks: pesquisas da avaliação interna ----------
  async function getPesquisas() {
    var r = await client.from('pesquisa_respostas')
      .select('id, canal, ref, nota, texto, topico, urgencia, coerente, confianca, recompensa, criado_em, rotulado_em')
      .order('id', { ascending: false }).limit(100);
    var errMsg = r.error ? String(r.error.message || r.error) : null;
    return { linhas: (r.data || []), erro: errMsg };
  }

  async function analisarPesquisas() {
    var r = await client.functions.invoke('pesquisa-analisar', { body: { lote: 20 } });
    if (r.error) {
      var msg = String(r.error.message || r.error);
      try { var c2 = JSON.parse(r.error.context || '{}'); if (c2 && c2.error) msg = c2.error; } catch (e) {}
      return { ok: false, erro: msg };
    }
    return { ok: true, analisadas: (r.data && r.data.analisadas) || 0, erros: (r.data && r.data.erros) || 0, restantes: (r.data && r.data.restantes) || 0 };
  }

  // Toda função exportada que não é leitura nem sessão é gravação: limpa o
  // cache antes e depois (vale também pras que devolvem promessa sem async).
  var NAO_GRAVA = {
    requireAdmin: 1, logout: 1, onAuthStateChange: 1, getCurrentUserId: 1,
    getNextOrderNumber: 1, getContagemNovos: 1, limparCache: 1
  };
  function gravando(fn) {
    return function () {
      limparCache();
      var r = fn.apply(null, arguments);
      return r && typeof r.then === 'function' ? r.finally(limparCache) : r;
    };
  }

  var api = {
    limparCache: limparCache,
    requireAdmin: requireAdmin,
    logout: logout,
    onAuthStateChange: onAuthStateChange,
    getPendingProfiles: getPendingProfiles,
    setProfileStatus: setProfileStatus,
    getResellers: getResellers,
    updateReseller: updateReseller,
    setPodePrazo: setPodePrazo,
    whatsappAcao: whatsappAcao,
    sugerirFiscal: sugerirFiscal,
    auditarFiscal: auditarFiscal,
    getWhatsappConfig: getWhatsappConfig,
    getWhatsappEnvios: getWhatsappEnvios,
    getAvisosPendentes: getAvisosPendentes,
    marcarAviso: marcarAviso,
    setWhatsappConfig: setWhatsappConfig,
    deleteReseller: deleteReseller,
    getAdmins: getAdmins,
    getAtendentes: getAtendentes,
    getCurrentUserId: getCurrentUserId,
    setProfileRole: setProfileRole,
    changePassword: changePassword,
    getAllOrders: getAllOrders,
    getDeliveryPedidos: getDeliveryPedidos,
    getFinanceiroPendente: getFinanceiroPendente,
    cancelarDelivery: cancelarDelivery,
    ajustarEstoque: ajustarEstoque,
    getAjustesEstoque: getAjustesEstoque,
    getSolicitacoesEstoque: getSolicitacoesEstoque,
    decidirSolicitacaoEstoque: decidirSolicitacaoEstoque,
    getNumerosComNfce: getNumerosComNfce,
    getNfceEmissoes: getNfceEmissoes,
    guardarCopiasNfce: guardarCopiasNfce,
    getLinkXmlGuardado: getLinkXmlGuardado,
    getTaxasEntrega: getTaxasEntrega,
    setDeliveryStatus: setDeliveryStatus,
    deliveryEmRotaIniciada: deliveryEmRotaIniciada,
    getContagemNovos: getContagemNovos,
    getNextOrderNumber: getNextOrderNumber,
    createOrderCart: createOrderCart,
    updateOrder: updateOrder,
    updateOrderStatusByNumero: updateOrderStatusByNumero,
    deleteOrder: deleteOrder,
    deleteOrderByNumero: deleteOrderByNumero,
    getOrderAudits: getOrderAudits,
    getAllCoupons: getAllCoupons,
    generateCoupon: generateCoupon,
    deleteCoupon: deleteCoupon,
    getLeadsPuri: getLeadsPuri,
    getLeadPuriDetalhe: getLeadPuriDetalhe,
    setLeadAtendido: setLeadAtendido,
    getCustoPuri: getCustoPuri,
    getCustoPuriDetalhe: getCustoPuriDetalhe,
    getPuriFatos: getPuriFatos,
    getPuriFatoHistorico: getPuriFatoHistorico,
    salvarPuriFato: salvarPuriFato,
    publicarPuriFato: publicarPuriFato,
    descartarPuriFato: descartarPuriFato,
    voltarPuriFato: voltarPuriFato,
    setVisitaStatus: setVisitaStatus,
    getProducts: getProducts,
    updateProduct: updateProduct,
    saveDualProduct: saveDualProduct,
    saveStoreProduct: saveStoreProduct,
    aplicarFiscal: aplicarFiscal,
    deleteProduct: deleteProduct,
    deleteProductById: deleteProductById,
    saveFlavorStock: saveFlavorStock,
    getLitrosMinimoPedido: getLitrosMinimoPedido,
    setLitrosMinimoPedido: setLitrosMinimoPedido,
    getPedidoMinimoDelivery: getPedidoMinimoDelivery,
    setPedidoMinimoDelivery: setPedidoMinimoDelivery,
    getAcompanhamentos: getAcompanhamentos,
    saveAcompanhamento: saveAcompanhamento,
    setAcompanhamentoAtivo: setAcompanhamentoAtivo,
    deleteAcompanhamento: deleteAcompanhamento,
    getProducoes: getProducoes,
    getPesquisas: getPesquisas,
    analisarPesquisas: analisarPesquisas,
    createProducao: createProducao,
    updateProducao: updateProducao,
    deleteProducao: deleteProducao,
    getCaixaFechamentos: getCaixaFechamentos,
    getPromocoesHoje: getPromocoesHoje,
    createPromocao: createPromocao,
    deletePromocao: deletePromocao
  };
  Object.keys(api).forEach(function (nome) {
    if (!NAO_GRAVA[nome] && !/^get/.test(nome)) api[nome] = gravando(api[nome]);
  });
  return api;

})();
