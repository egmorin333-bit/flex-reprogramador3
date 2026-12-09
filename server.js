const express = require('express');
const path = require('path');

const app = express();
const PORT = process.env.PORT || 3000;

const SUPABASE_URL = (process.env.SUPABASE_URL || '').replace(/\/+$/, '');
const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || '';
const TIENE_SUPABASE = Boolean(SUPABASE_URL && SUPABASE_SERVICE_ROLE_KEY);

const ML_CLIENT_ID = (process.env.ML_CLIENT_ID || '').trim();
const ML_CLIENT_SECRET = (process.env.ML_CLIENT_SECRET || '').trim();
const ML_REDIRECT_URI = (
  process.env.ML_REDIRECT_URI ||
  'https://flex-reprogramador3.onrender.com/api/ml/callback'
).trim();

const LIMITE_DEFAULT = Math.max(
  1,
  Number.parseInt(process.env.LIMITE_REPROGRAMACIONES || '30', 10) || 30
);

app.use(express.json());
app.use(express.static(__dirname));

function esFechaValida(fechaStr) {
  if (typeof fechaStr !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(fechaStr)) {
    return false;
  }
  const [anio, mes, dia] = fechaStr.split('-').map(Number);
  const fecha = new Date(Date.UTC(anio, mes - 1, dia));
  return (
    fecha.getUTCFullYear() === anio &&
    fecha.getUTCMonth() === mes - 1 &&
    fecha.getUTCDate() === dia
  );
}

async function supabaseFetch(endpoint, options = {}) {
  if (!TIENE_SUPABASE) {
    throw new Error('Variables de Supabase no configuradas');
  }

  const url = `${SUPABASE_URL}/rest/v1/${endpoint}`;
  const headers = {
    apikey: SUPABASE_SERVICE_ROLE_KEY,
    Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
    'Content-Type': 'application/json',
    ...(options.headers || {})
  };

  const resp = await fetch(url, {
    ...options,
    headers
  });

  const texto = await resp.text();
  let data = null;
  if (texto) {
    try {
      data = JSON.parse(texto);
    } catch {
      data = texto;
    }
  }

  if (!resp.ok) {
    const detalle =
      (data && (data.message || data.error_description || data.hint)) ||
      `HTTP ${resp.status}`;
    throw new Error(`Supabase error: ${detalle}`);
  }

  return data;
}

async function listarCuentasML() {
  if (!TIENE_SUPABASE) return [];
  const filas = await supabaseFetch(
    'ml_cuentas?select=id,ml_user_id,nickname,access_token,refresh_token,expires_at,limite_cupo,reprogramaciones_usadas,actualizado_en&order=actualizado_en.desc',
    { method: 'GET' }
  );
  return Array.isArray(filas) ? filas.filter((c) => Boolean(c.access_token)) : [];
}

async function obtenerCuentaActiva(mlUserIdSolicitado) {
  const cuentas = await listarCuentasML();
  if (!cuentas.length) {
    return { cuenta: null, cuentas: [] };
  }

  const idBuscado = String(mlUserIdSolicitado || '').trim();
  const cuenta =
    (idBuscado &&
      cuentas.find(
        (c) => String(c.ml_user_id) === idBuscado || String(c.id) === idBuscado
      )) ||
    cuentas[0];

  return { cuenta, cuentas };
}

async function refrescarTokenMLSiHaceFalta(cuenta) {
  if (!cuenta) return null;

  const expiraMs = cuenta.expires_at ? Date.parse(cuenta.expires_at) : null;
  const estaPorVencer =
    typeof expiraMs === 'number' && !Number.isNaN(expiraMs)
      ? expiraMs - Date.now() < 5 * 60 * 1000
      : false;

  if (cuenta.access_token && !estaPorVencer) {
    return cuenta;
  }

  if (!cuenta.refresh_token || !ML_CLIENT_ID || !ML_CLIENT_SECRET) {
    return cuenta;
  }

  const bodyParams = new URLSearchParams({
    grant_type: 'refresh_token',
    client_id: ML_CLIENT_ID,
    client_secret: ML_CLIENT_SECRET,
    refresh_token: cuenta.refresh_token
  });

  const resp = await fetch('https://api.mercadolibre.com/oauth/token', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Accept: 'application/json'
    },
    body: bodyParams.toString()
  });

  const data = await resp.json();
  if (!resp.ok || !data.access_token) {
    return cuenta;
  }

  const nuevaCuenta = {
    ...cuenta,
    ml_user_id: data.user_id ? String(data.user_id) : cuenta.ml_user_id,
    access_token: data.access_token,
    refresh_token: data.refresh_token || cuenta.refresh_token,
    expires_at: data.expires_in
      ? new Date(Date.now() + Number(data.expires_in) * 1000).toISOString()
      : cuenta.expires_at
  };

  if (TIENE_SUPABASE) {
    await supabaseFetch('ml_cuentas?on_conflict=id', {
      method: 'POST',
      headers: {
        Prefer: 'resolution=merge-duplicates,return=representation'
      },
      body: JSON.stringify([
        {
          id: nuevaCuenta.id,
          ml_user_id: nuevaCuenta.ml_user_id,
          nickname: nuevaCuenta.nickname || null,
          access_token: nuevaCuenta.access_token,
          refresh_token: nuevaCuenta.refresh_token,
          expires_at: nuevaCuenta.expires_at,
          actualizado_en: new Date().toISOString()
        }
      ])
    });
  }

  return nuevaCuenta;
}

async function obtenerPerfilML(accessToken) {
  try {
    const resp = await fetch('https://api.mercadolibre.com/users/me', {
      headers: {
        Authorization: `Bearer ${accessToken}`,
        Accept: 'application/json'
      }
    });
    if (!resp.ok) return null;
    return await resp.json();
  } catch {
    return null;
  }
}

async function obtenerEnviosRealesML(cuenta) {
  if (!cuenta || !cuenta.access_token || !cuenta.ml_user_id) {
    return [];
  }

  const headers = {
    Authorization: `Bearer ${cuenta.access_token}`,
    Accept: 'application/json'
  };

  const ordersUrl = `https://api.mercadolibre.com/orders/search?seller=${encodeURIComponent(
    cuenta.ml_user_id
  )}&sort=date_desc&limit=30`;

  const ordersResp = await fetch(ordersUrl, { headers });
  if (!ordersResp.ok) {
    throw new Error(`Mercado Libre orders HTTP ${ordersResp.status}`);
  }

  const ordersData = await ordersResp.json();
  const orders = Array.isArray(ordersData.results) ? ordersData.results : [];

  const shipmentIds = [
    ...new Set(
      orders
        .map((o) => o && o.shipping && o.shipping.id)
        .filter(Boolean)
        .map(String)
    )
  ];

  const enviosNormalizados = [];

  for (const shipmentId of shipmentIds) {
    const shipResp = await fetch(
      `https://api.mercadolibre.com/shipments/${encodeURIComponent(shipmentId)}`,
      { headers }
    );
    if (!shipResp.ok) continue;

    const ship = await shipResp.json();
    const logisticType = ship.logistic_type || '';
    const status = ship.status || '';
    const substatus = ship.substatus || '';

    const esFlex = logisticType === 'self_service';
    const requiereAtencion =
      status === 'not_delivered' ||
      substatus === 'not_delivered' ||
      status === 'ready_to_ship';

    if (!esFlex && !requiereAtencion) {
      continue;
    }

    const estadoPanel =
      status === 'not_delivered' || substatus === 'not_delivered'
        ? 'not_delivered'
        : 'ready_to_ship';

    const receiver = ship.receiver_address || {};
    const direccionFormateada =
      receiver.address_line ||
      [receiver.street_name, receiver.street_number, receiver.city && receiver.city.name]
        .filter(Boolean)
        .join(', ') ||
      'Dirección informada en Mercado Libre';

    const compradorNombre =
      receiver.receiver_name ||
      (ship.receiver_id ? `Comprador #${ship.receiver_id}` : 'Comprador ML');

    const ordenAsociada = orders.find(
      (o) => String(o && o.shipping && o.shipping.id) === String(ship.id)
    );

    enviosNormalizados.push({
      shipment_id: String(ship.id),
      order_id: ordenAsociada && ordenAsociada.id ? String(ordenAsociada.id) : null,
      comprador: compradorNombre,
      direccion: direccionFormateada,
      estado: estadoPanel,
      motivo: substatus || (estadoPanel === 'not_delivered' ? 'No entregado' : null),
      fecha_reprogramada: null,
      franja_horaria: null,
      aviso_enviado: false
    });
  }

  return enviosNormalizados;
}

async function obtenerReprogramacionesGuardadas() {
  if (!TIENE_SUPABASE) return [];
  try {
    const filas = await supabaseFetch(
      'envios_flex?select=shipment_id,estado,fecha_reprogramada,franja_horaria,aviso_enviado,actualizado_en',
      { method: 'GET' }
    );
    return Array.isArray(filas) ? filas : [];
  } catch {
    return [];
  }
}

function calcularCupoCuenta(cuenta, envios) {
  const lista = Array.isArray(envios) ? envios : [];
  const enLista = lista.filter((e) => e.estado === 'rescheduled').length;
  const persistidos =
    cuenta && typeof cuenta.reprogramaciones_usadas === 'number'
      ? cuenta.reprogramaciones_usadas
      : 0;
  const reprogramados = Math.max(enLista, persistidos);
  const limite =
    cuenta && typeof cuenta.limite_cupo === 'number' && cuenta.limite_cupo > 0
      ? cuenta.limite_cupo
      : LIMITE_DEFAULT;
  const restantes = Math.max(0, limite - reprogramados);

  return {
    reprogramados,
    limite,
    restantes,
    limite_alcanzado: reprogramados >= limite
  };
}

async function obtenerEnviosReales(mlUserIdSolicitado) {
  const { cuenta: cuentaRaw, cuentas } = await obtenerCuentaActiva(
    mlUserIdSolicitado
  ).catch(() => ({ cuenta: null, cuentas: [] }));

  const cuentasPublicas = cuentas.map((c) => ({
    id: c.id,
    ml_user_id: c.ml_user_id,
    nickname: c.nickname || `Cuenta ${c.ml_user_id}`,
    limite_cupo: c.limite_cupo || LIMITE_DEFAULT,
    reprogramaciones_usadas: c.reprogramaciones_usadas || 0
  }));

  if (!cuentaRaw || !cuentaRaw.access_token) {
    return {
      envios: [],
      fuente: 'sin_cuenta_ml',
      ml_vinculada: false,
      ml_user_id: null,
      nickname: null,
      cuenta: null,
      cuentas: cuentasPublicas
    };
  }

  const cuenta = await refrescarTokenMLSiHaceFalta(cuentaRaw);
  const [enviosMl, guardadosDb] = await Promise.all([
    obtenerEnviosRealesML(cuenta),
    obtenerReprogramacionesGuardadas()
  ]);

  const mapaGuardados = new Map(
    guardadosDb.map((g) => [String(g.shipment_id), g])
  );

  const combinados = enviosMl.map((envio) => {
    const guardado = mapaGuardados.get(String(envio.shipment_id));
    if (!guardado) return envio;
    return {
      ...envio,
      estado: guardado.estado || envio.estado,
      fecha_reprogramada: guardado.fecha_reprogramada || null,
      franja_horaria: guardado.franja_horaria || null,
      aviso_enviado: Boolean(guardado.aviso_enviado)
    };
  });

  return {
    envios: combinados,
    fuente: 'mercado_libre_real',
    ml_vinculada: true,
    ml_user_id: cuenta.ml_user_id,
    nickname: cuenta.nickname || `Cuenta ${cuenta.ml_user_id}`,
    cuenta,
    cuentas: cuentasPublicas
  };
}

async function verificarConexionSupabase() {
  if (!TIENE_SUPABASE) {
    return { conectada: false, detalle: 'Faltan variables de entorno' };
  }
  try {
    await supabaseFetch('ml_cuentas?select=id&limit=1', {
      method: 'GET'
    });
    return { conectada: true, detalle: 'Conectada a PostgreSQL (Supabase)' };
  } catch (err) {
    return { conectada: false, detalle: err.message };
  }
}

app.get('/api/cuentas', async (_req, res) => {
  try {
    const cuentas = await listarCuentasML();
    res.json({
      ok: true,
      cuentas: cuentas.map((c) => ({
        id: c.id,
        ml_user_id: c.ml_user_id,
        nickname: c.nickname || `Cuenta ${c.ml_user_id}`,
        limite_cupo: c.limite_cupo || LIMITE_DEFAULT,
        reprogramaciones_usadas: c.reprogramaciones_usadas || 0
      }))
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message, cuentas: [] });
  }
});

app.get('/api/estado', async (req, res) => {
  const mlUserId = req.query.ml_user_id;
  const [db, realData] = await Promise.all([
    verificarConexionSupabase(),
    obtenerEnviosReales(mlUserId).catch(() => ({
      envios: [],
      ml_vinculada: false,
      ml_user_id: null,
      nickname: null,
      cuenta: null,
      cuentas: []
    }))
  ]);

  const cupo = calcularCupoCuenta(realData.cuenta, realData.envios);

  res.json({
    ok: true,
    modo: realData.ml_vinculada ? 'produccion' : 'sin_vincular',
    base_datos: db.conectada ? 'conectada' : 'pendiente',
    base_datos_detalle: db.detalle,
    mercado_libre: realData.ml_vinculada ? 'vinculada' : 'pendiente',
    ml_user_id: realData.ml_user_id,
    nickname: realData.nickname,
    cuentas: realData.cuentas,
    cupo
  });
});

app.get('/api/ml/auth', (_req, res) => {
  if (!ML_CLIENT_ID || !ML_REDIRECT_URI) {
    return res.status(500).json({
      ok: false,
      error: 'Faltan ML_CLIENT_ID o ML_REDIRECT_URI en las variables de entorno.'
    });
  }

  const params = new URLSearchParams({
    response_type: 'code',
    client_id: ML_CLIENT_ID,
    redirect_uri: ML_REDIRECT_URI
  });

  const authUrl = `https://auth.mercadolibre.com.ar/authorization?${params.toString()}`;
  return res.redirect(authUrl);
});

app.get('/api/ml/callback', async (req, res) => {
  const code = String(req.query.code || '').trim();
  const errorMl = String(req.query.error || '').trim();

  if (errorMl) {
    return res.status(400).send(
      `<h3>Error de autorización en Mercado Libre</h3><p>${errorMl}: ${req.query.error_description || ''}</p>`
    );
  }

  if (!code) {
    return res.status(400).send(
      '<h3>Falta el código de autorización (code) en la respuesta de Mercado Libre.</h3>'
    );
  }

  if (!ML_CLIENT_ID || !ML_CLIENT_SECRET || !ML_REDIRECT_URI) {
    return res.status(500).send(
      '<h3>Faltan variables ML_CLIENT_ID, ML_CLIENT_SECRET o ML_REDIRECT_URI en Render.</h3>'
    );
  }

  try {
    const bodyParams = new URLSearchParams({
      grant_type: 'authorization_code',
      client_id: ML_CLIENT_ID,
      client_secret: ML_CLIENT_SECRET,
      code,
      redirect_uri: ML_REDIRECT_URI
    });

    const tokenResp = await fetch('https://api.mercadolibre.com/oauth/token', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json'
      },
      body: bodyParams.toString()
    });

    const tokenData = await tokenResp.json();

    if (!tokenResp.ok || !tokenData.access_token) {
      const detalleExtra = [
        tokenData.message || tokenData.error || `HTTP ${tokenResp.status}`,
        tokenData.cause ? `Cause: ${JSON.stringify(tokenData.cause)}` : ''
      ]
        .filter(Boolean)
        .join(' | ');
      throw new Error(detalleExtra);
    }

    const userIdStr = tokenData.user_id
      ? String(tokenData.user_id)
      : 'proveedor_principal';
    const perfil = await obtenerPerfilML(tokenData.access_token);
    const nickname =
      (perfil && (perfil.nickname || perfil.first_name)) || `Cuenta ${userIdStr}`;

    const expiresAt = tokenData.expires_in
      ? new Date(Date.now() + Number(tokenData.expires_in) * 1000).toISOString()
      : null;

    if (TIENE_SUPABASE) {
      const existentes = await supabaseFetch(
        `ml_cuentas?id=eq.${encodeURIComponent(userIdStr)}&select=id,limite_cupo,reprogramaciones_usadas&limit=1`,
        { method: 'GET' }
      ).catch(() => []);
      const previa = Array.isArray(existentes) && existentes[0] ? existentes[0] : null;

      await supabaseFetch('ml_cuentas?on_conflict=id', {
        method: 'POST',
        headers: {
          Prefer: 'resolution=merge-duplicates,return=representation'
        },
        body: JSON.stringify([
          {
            id: userIdStr,
            ml_user_id: userIdStr,
            nickname,
            access_token: tokenData.access_token,
            refresh_token: tokenData.refresh_token || null,
            expires_at: expiresAt,
            limite_cupo: previa ? previa.limite_cupo : LIMITE_DEFAULT,
            reprogramaciones_usadas: previa ? previa.reprogramaciones_usadas : 0,
            actualizado_en: new Date().toISOString()
          }
        ])
      });
    }

    return res.redirect(`/?ml=conectado&cuenta=${encodeURIComponent(userIdStr)}`);
  } catch (err) {
    return res.status(500).send(
      `<h3>No se pudo completar la vinculación con Mercado Libre</h3><p>${err.message}</p>`
    );
  }
});

app.post('/api/ml/webhooks', (req, res) => {
  console.log('Webhook Mercado Libre recibido:', req.body);
  return res.status(200).json({ ok: true });
});

app.get('/api/envios', async (req, res) => {
  const mlUserId = req.query.ml_user_id;
  try {
    const resultado = await obtenerEnviosReales(mlUserId);
    const cupo = calcularCupoCuenta(resultado.cuenta, resultado.envios);
    res.json({
      ok: true,
      fuente: resultado.fuente,
      ml_vinculada: resultado.ml_vinculada,
      ml_user_id: resultado.ml_user_id,
      nickname: resultado.nickname,
      cuentas: resultado.cuentas,
      envios: resultado.envios,
      cupo
    });
  } catch (err) {
    res.status(500).json({
      ok: false,
      error: `No se pudieron cargar los envíos reales de Mercado Libre: ${err.message}`,
      envios: [],
      cupo: calcularCupoCuenta(null, [])
    });
  }
});

async function manejarReprogramacion(req, res) {
  const shipmentId = String(
    req.params.shipment_id || req.body.shipment_id || ''
  ).trim();
  const mlUserId = String(
    req.body.ml_user_id || req.query.ml_user_id || ''
  ).trim();
  const fechaReprogramada = String(req.body.fecha_reprogramada || '').trim();
  const franjaHoraria = String(
    req.body.franja_horaria || '09:00 a 12:00 hs'
  ).trim();

  if (!shipmentId) {
    return res.status(400).json({ ok: false, error: 'Falta el ID de envío.' });
  }

  if (!esFechaValida(fechaReprogramada)) {
    return res
      .status(400)
      .json({ ok: false, error: 'Seleccioná una fecha válida.' });
  }

  try {
    const actuales = await obtenerEnviosReales(mlUserId);
    const envioObjetivo = actuales.envios.find(
      (e) => String(e.shipment_id) === shipmentId
    );

    if (!envioObjetivo) {
      return res.status(404).json({
        ok: false,
        error: 'Envío no encontrado en la cuenta de Mercado Libre seleccionada.'
      });
    }

    const cupoActual = calcularCupoCuenta(actuales.cuenta, actuales.envios);
    const yaEstabaReprogramado = envioObjetivo.estado === 'rescheduled';

    if (!yaEstabaReprogramado && cupoActual.limite_alcanzado) {
      return res.status(403).json({
        ok: false,
        codigo: 'LIMITE_ALCANZADO',
        error: `Límite alcanzado: esta cuenta ya reprogramó ${cupoActual.reprogramados} de ${cupoActual.limite} envíos contratados.`,
        cupo: cupoActual
      });
    }

    const ahoraIso = new Date().toISOString();
    const envioActualizado = {
      ...envioObjetivo,
      estado: 'rescheduled',
      fecha_reprogramada: fechaReprogramada,
      franja_horaria: franjaHoraria,
      aviso_enviado: true,
      actualizado_en: ahoraIso
    };

    if (TIENE_SUPABASE) {
      await supabaseFetch('envios_flex?on_conflict=shipment_id', {
        method: 'POST',
        headers: {
          Prefer: 'resolution=merge-duplicates,return=representation'
        },
        body: JSON.stringify([envioActualizado])
      });

      if (!yaEstabaReprogramado && actuales.cuenta) {
        const nuevoUsado = cupoActual.reprogramados + 1;
        await supabaseFetch(
          `ml_cuentas?id=eq.${encodeURIComponent(actuales.cuenta.id)}`,
          {
            method: 'PATCH',
            body: JSON.stringify({
              reprogramaciones_usadas: nuevoUsado,
              actualizado_en: ahoraIso
            })
          }
        );
        actuales.cuenta.reprogramaciones_usadas = nuevoUsado;
      }
    }

    const listaActualizada = actuales.envios.map((e) =>
      String(e.shipment_id) === shipmentId ? envioActualizado : e
    );
    const cupoNuevo = calcularCupoCuenta(actuales.cuenta, listaActualizada);

    return res.json({
      ok: true,
      fuente: actuales.fuente,
      mensaje: `Envío #${envioActualizado.shipment_id} reprogramado para el ${fechaReprogramada} (${franjaHoraria}) (${cupoNuevo.reprogramados}/${cupoNuevo.limite} usados).`,
      envio: envioActualizado,
      cupo: cupoNuevo
    });
  } catch (err) {
    return res.status(500).json({
      ok: false,
      error: `Error al reprogramar envío: ${err.message}`
    });
  }
}

app.post('/api/reprogramar', manejarReprogramacion);
app.post('/api/envios/:shipment_id/reprogramar', manejarReprogramacion);

app.post('/api/restaurar', async (req, res) => {
  const mlUserId = req.body?.ml_user_id || req.query.ml_user_id;
  try {
    const resultado = await obtenerEnviosReales(mlUserId);
    return res.json({
      ok: true,
      fuente: resultado.fuente,
      mensaje: resultado.ml_vinculada
        ? `Sincronizado con ${resultado.nickname}.`
        : 'No hay cuentas de Mercado Libre vinculadas.',
      envios: resultado.envios,
      cuentas: resultado.cuentas,
      cupo: calcularCupoCuenta(resultado.cuenta, resultado.envios)
    });
  } catch (err) {
    return res.status(500).json({
      ok: false,
      error: `No se pudo sincronizar con Mercado Libre: ${err.message}`
    });
  }
});

app.use((_req, res) => {
  res.sendFile(path.join(__dirname, 'index.html'));
});

app.listen(PORT, () => {
  console.log(
    `Servidor Flex Reprogramador Multi-Cuenta activo en puerto ${PORT} | Cupo base: ${LIMITE_DEFAULT}`
  );
});
