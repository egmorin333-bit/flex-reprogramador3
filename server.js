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

const LIMITE_REPROGRAMACIONES = Math.max(
  1,
  Number.parseInt(process.env.LIMITE_REPROGRAMACIONES || '30', 10) || 30
);

app.use(express.json());
app.use(express.static(__dirname));

const DATOS_PRUEBA_INICIALES = [
  {
    shipment_id: '4500192831',
    order_id: '2000089123456789',
    comprador: 'lucas_gomez92',
    direccion: 'Defensa 850, San Telmo, CABA',
    estado: 'not_delivered',
    motivo: 'Comprador ausente',
    fecha_reprogramada: null,
    franja_horaria: null,
    aviso_enviado: false
  },
  {
    shipment_id: '4500192832',
    order_id: '2000089123456790',
    comprador: 'camila_fernandez',
    direccion: 'Av. Caseros 420, San Telmo, CABA',
    estado: 'not_delivered',
    motivo: 'Domicilio cerrado',
    fecha_reprogramada: null,
    franja_horaria: null,
    aviso_enviado: false
  },
  {
    shipment_id: '4500192833',
    order_id: '2000089123456791',
    comprador: 'martin_rodriguez',
    direccion: 'Bolívar 1120, San Telmo, CABA',
    estado: 'ready_to_ship',
    motivo: null,
    fecha_reprogramada: null,
    franja_horaria: null,
    aviso_enviado: false
  }
];

let enviosMemoria = JSON.parse(JSON.stringify(DATOS_PRUEBA_INICIALES));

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

async function obtenerEnviosDB() {
  if (!TIENE_SUPABASE) {
    return { envios: enviosMemoria, fuente: 'memoria' };
  }

  const filas = await supabaseFetch(
    'envios_flex?select=*&order=shipment_id.asc',
    { method: 'GET' }
  );

  return {
    envios: Array.isArray(filas) ? filas : [],
    fuente: 'supabase'
  };
}

function calcularCupo(envios) {
  const lista = Array.isArray(envios) ? envios : [];
  const reprogramados = lista.filter((e) => e.estado === 'rescheduled').length;
  const limite = LIMITE_REPROGRAMACIONES;
  const restantes = Math.max(0, limite - reprogramados);
  const limiteAlcanzado = reprogramados >= limite;

  return {
    reprogramados,
    limite,
    restantes,
    limite_alcanzado: limiteAlcanzado
  };
}

async function verificarConexionSupabase() {
  if (!TIENE_SUPABASE) {
    return { conectada: false, detalle: 'Faltan variables de entorno' };
  }
  try {
    await supabaseFetch('envios_flex?select=shipment_id&limit=1', {
      method: 'GET'
    });
    return { conectada: true, detalle: 'Conectada a PostgreSQL (Supabase)' };
  } catch (err) {
    return { conectada: false, detalle: err.message };
  }
}

async function verificarCuentaML() {
  if (!TIENE_SUPABASE) {
    return { vinculada: false, ml_user_id: null };
  }
  try {
    const filas = await supabaseFetch(
      'ml_cuentas?id=eq.proveedor_principal&select=ml_user_id,access_token,expires_at&limit=1',
      { method: 'GET' }
    );
    const cuenta = Array.isArray(filas) && filas[0] ? filas[0] : null;
    const vinculada = Boolean(cuenta && cuenta.access_token);
    return {
      vinculada,
      ml_user_id: cuenta ? cuenta.ml_user_id : null
    };
  } catch {
    return { vinculada: false, ml_user_id: null };
  }
}

app.get('/api/estado', async (_req, res) => {
  const [db, ml, enviosData] = await Promise.all([
    verificarConexionSupabase(),
    verificarCuentaML(),
    obtenerEnviosDB().catch(() => ({ envios: enviosMemoria }))
  ]);

  const cupo = calcularCupo(enviosData.envios);

  res.json({
    ok: true,
    modo: ml.vinculada ? 'produccion' : 'prueba',
    base_datos: db.conectada ? 'conectada' : 'pendiente',
    base_datos_detalle: db.detalle,
    mercado_libre: ml.vinculada ? 'vinculada' : 'pendiente',
    ml_user_id: ml.ml_user_id,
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
        tokenData.cause ? `Cause: ${JSON.stringify(tokenData.cause)}` : '',
        `client_id=${ML_CLIENT_ID} (len=${ML_CLIENT_ID.length})`,
        `secret_len=${ML_CLIENT_SECRET.length}`,
        `redirect_uri=${ML_REDIRECT_URI}`
      ]
        .filter(Boolean)
        .join(' | ');

      throw new Error(detalleExtra);
    }

    const expiresAt = tokenData.expires_in
      ? new Date(Date.now() + Number(tokenData.expires_in) * 1000).toISOString()
      : null;

    if (TIENE_SUPABASE) {
      await supabaseFetch('ml_cuentas?on_conflict=id', {
        method: 'POST',
        headers: {
          Prefer: 'resolution=merge-duplicates,return=representation'
        },
        body: JSON.stringify([
          {
            id: 'proveedor_principal',
            ml_user_id: tokenData.user_id ? String(tokenData.user_id) : null,
            access_token: tokenData.access_token,
            refresh_token: tokenData.refresh_token || null,
            expires_at: expiresAt,
            actualizado_en: new Date().toISOString()
          }
        ])
      });
    }

    return res.redirect('/?ml=conectado');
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

app.get('/api/envios', async (_req, res) => {
  try {
    const resultado = await obtenerEnviosDB();
    const cupo = calcularCupo(resultado.envios);
    res.json({
      ok: true,
      fuente: resultado.fuente,
      envios: resultado.envios,
      cupo
    });
  } catch (err) {
    const cupo = calcularCupo(enviosMemoria);
    res.status(500).json({
      ok: false,
      error: `No se pudieron cargar los envíos: ${err.message}`,
      envios: enviosMemoria,
      cupo
    });
  }
});

async function manejarReprogramacion(req, res) {
  const shipmentId = String(
    req.params.shipment_id || req.body.shipment_id || ''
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

  const ahoraIso = new Date().toISOString();

  if (TIENE_SUPABASE) {
    try {
      const actuales = await obtenerEnviosDB();
      const envioObjetivo = actuales.envios.find(
        (e) => String(e.shipment_id) === shipmentId
      );

      if (!envioObjetivo) {
        return res
          .status(404)
          .json({ ok: false, error: 'Envío no encontrado en la base de datos.' });
      }

      const cupoActual = calcularCupo(actuales.envios);
      const yaEstabaReprogramado = envioObjetivo.estado === 'rescheduled';

      if (!yaEstabaReprogramado && cupoActual.limite_alcanzado) {
        return res.status(403).json({
          ok: false,
          codigo: 'LIMITE_ALCANZADO',
          error: `Límite alcanzado: ya reprogramaste ${cupoActual.reprogramados} de ${cupoActual.limite} envíos incluidos en tu plan.`,
          cupo: cupoActual
        });
      }

      const actualizados = await supabaseFetch(
        `envios_flex?shipment_id=eq.${encodeURIComponent(shipmentId)}`,
        {
          method: 'PATCH',
          headers: {
            Prefer: 'return=representation'
          },
          body: JSON.stringify({
            estado: 'rescheduled',
            fecha_reprogramada: fechaReprogramada,
            franja_horaria: franjaHoraria,
            aviso_enviado: true,
            actualizado_en: ahoraIso
          })
        }
      );

      const envio = actualizados[0];
      const listaActualizada = actuales.envios.map((e) =>
        String(e.shipment_id) === shipmentId ? envio : e
      );
      const cupoNuevo = calcularCupo(listaActualizada);

      return res.json({
        ok: true,
        fuente: 'supabase',
        mensaje: `Envío #${envio.shipment_id} reprogramado para el ${fechaReprogramada} (${franjaHoraria}) (${cupoNuevo.reprogramados}/${cupoNuevo.limite} usados).`,
        envio,
        cupo: cupoNuevo
      });
    } catch (err) {
      return res.status(500).json({
        ok: false,
        error: `Error guardando en Supabase: ${err.message}`
      });
    }
  }

  const idx = enviosMemoria.findIndex((e) => e.shipment_id === shipmentId);
  if (idx === -1) {
    return res.status(404).json({ ok: false, error: 'Envío no encontrado.' });
  }

  const cupoActual = calcularCupo(enviosMemoria);
  const yaEstabaReprogramado = enviosMemoria[idx].estado === 'rescheduled';

  if (!yaEstabaReprogramado && cupoActual.limite_alcanzado) {
    return res.status(403).json({
      ok: false,
      codigo: 'LIMITE_ALCANZADO',
      error: `Límite alcanzado: ya reprogramaste ${cupoActual.reprogramados} de ${cupoActual.limite} envíos incluidos en tu plan.`,
      cupo: cupoActual
    });
  }

  enviosMemoria[idx] = {
    ...enviosMemoria[idx],
    estado: 'rescheduled',
    fecha_reprogramada: fechaReprogramada,
    franja_horaria: franjaHoraria,
    aviso_enviado: true,
    actualizado_en: ahoraIso
  };

  const envio = enviosMemoria[idx];
  const cupoNuevo = calcularCupo(enviosMemoria);

  return res.json({
    ok: true,
    fuente: 'memoria',
    mensaje: `Envío #${envio.shipment_id} reprogramado para el ${fechaReprogramada} (${franjaHoraria}) (${cupoNuevo.reprogramados}/${cupoNuevo.limite} usados).`,
    envio,
    cupo: cupoNuevo
  });
}

app.post('/api/reprogramar', manejarReprogramacion);
app.post('/api/envios/:shipment_id/reprogramar', manejarReprogramacion);

app.post('/api/restaurar', async (_req, res) => {
  enviosMemoria = JSON.parse(JSON.stringify(DATOS_PRUEBA_INICIALES));

  if (TIENE_SUPABASE) {
    try {
      const ahoraIso = new Date().toISOString();
      const filasReset = DATOS_PRUEBA_INICIALES.map((item) => ({
        ...item,
        actualizado_en: ahoraIso
      }));

      await supabaseFetch('envios_flex?on_conflict=shipment_id', {
        method: 'POST',
        headers: {
          Prefer: 'resolution=merge-duplicates,return=representation'
        },
        body: JSON.stringify(filasReset)
      });

      const resultado = await obtenerEnviosDB();
      return res.json({
        ok: true,
        fuente: 'supabase',
        mensaje: 'Datos de prueba restaurados en Supabase.',
        envios: resultado.envios,
        cupo: calcularCupo(resultado.envios)
      });
    } catch (err) {
      return res.status(500).json({
        ok: false,
        error: `No se pudieron restaurar los datos en Supabase: ${err.message}`
      });
    }
  }

  return res.json({
    ok: true,
    fuente: 'memoria',
    mensaje: 'Datos de prueba restaurados en memoria.',
    envios: enviosMemoria,
    cupo: calcularCupo(enviosMemoria)
  });
});

app.use((_req, res) => {
  res.sendFile(path.join(__dirname, 'index.html'));
});

app.listen(PORT, () => {
  console.log(
    `Servidor Flex Reprogramador activo en puerto ${PORT} | Límite: ${LIMITE_REPROGRAMACIONES} | Supabase: ${
      TIENE_SUPABASE ? 'CONFIGURADO' : 'NO CONFIGURADO'
    }`
  );
});
