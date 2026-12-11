// PATCH /api/servicios/editar                    → el prestador edita su propio servicio
// GET/POST/DELETE /api/servicios/editar?recurso=fotos → gestión de fotos (fusionado
// aquí para no pasarnos del límite de 12 funciones serverless del plan Hobby de Vercel)
import type { VercelRequest, VercelResponse } from '@vercel/node';
import { getPool, asegurarColumnasServicio, asegurarTablaEventosServicio } from '../_lib/db.js';
import { v2 as cloudinary } from 'cloudinary';

cloudinary.config({
  cloud_name: process.env.CLOUDINARY_CLOUD_NAME ?? 'din6nzl1s',
  api_key: process.env.CLOUDINARY_API_KEY,
  api_secret: process.env.CLOUDINARY_API_SECRET,
});

function cors(res: VercelResponse) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PATCH,DELETE,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type,Authorization');
}
function getToken(req: VercelRequest) {
  const a = req.headers['authorization'] ?? '';
  return typeof a === 'string' && a.startsWith('Bearer ') ? a.slice(7) : null;
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  cors(res);
  if (req.method === 'OPTIONS') return res.status(200).end();

  const token = getToken(req);
  if (!token) return res.status(401).json({ error: 'No autenticado' });

  const pool = getPool();
  try {
    const sess = await pool.query(
      `SELECT u.id FROM sesiones s
       JOIN usuarios u ON u.id = s.usuario_id
       WHERE s.token = $1 AND s.expira_en > NOW() AND u.tipo = 'prestador'`,
      [token]
    );
    if (sess.rows.length === 0)
      return res.status(401).json({ error: 'Sesión inválida' });
    const usuarioId = sess.rows[0].id;
    await asegurarColumnasServicio(pool);

    // ── ?recurso=fotos — gestión de fotos (antes api/servicios/fotos.ts) ──
    if (req.query.recurso === 'fotos') {
      const srv = await pool.query(
        `SELECT id, fotos, fotos_pies FROM servicios WHERE usuario_id=$1 ORDER BY creado_en DESC LIMIT 1`,
        [usuarioId]
      );
      if (srv.rows.length === 0) return res.status(404).json({ error: 'Sin servicio registrado' });
      const servicio = srv.rows[0];
      const fotosActuales: string[] = servicio.fotos ?? [];
      // Texto debajo de cada foto: { "<url>": "texto" }. Solo cuentan las fotos que existen.
      const piesActuales: Record<string, string> =
        servicio.fotos_pies && typeof servicio.fotos_pies === 'object' && !Array.isArray(servicio.fotos_pies) ? { ...servicio.fotos_pies } : {};
      const limpiarPies = (fotos: string[], pies: Record<string, string>) =>
        Object.fromEntries(Object.entries(pies).filter(([u, t]) => fotos.includes(u) && typeof t === 'string' && t.trim()));

      if (req.method === 'GET') {
        return res.status(200).json({ ok: true, fotos: fotosActuales, pies: limpiarPies(fotosActuales, piesActuales) });
      }

      // PATCH — cambia el texto de una foto y/o la reemplaza en su mismo lugar (foto ya editada).
      if (req.method === 'PATCH') {
        const { url, pie, reemplazarPor, publicIdViejo } = req.body ?? {};
        if (typeof url !== 'string' || !fotosActuales.includes(url)) return res.status(404).json({ error: 'Foto no encontrada' });
        let fotos = fotosActuales;
        let clave = url;
        if (reemplazarPor !== undefined) {
          if (typeof reemplazarPor !== 'string' || !reemplazarPor.startsWith('https://')) return res.status(400).json({ error: 'URL inválida' });
          if (reemplazarPor !== url && fotosActuales.includes(reemplazarPor)) return res.status(400).json({ error: 'Esa foto ya existe' });
          fotos = fotosActuales.map((f: string) => (f === url ? reemplazarPor : f));
          clave = reemplazarPor;
          if (piesActuales[url] !== undefined && reemplazarPor !== url) { piesActuales[reemplazarPor] = piesActuales[url]; delete piesActuales[url]; }
          if (publicIdViejo && reemplazarPor !== url) {
            try { await cloudinary.uploader.destroy(publicIdViejo); } catch (e) { console.warn('Cloudinary delete:', e); }
          }
        }
        if (typeof pie === 'string') {
          const texto = pie.trim().slice(0, 160);
          if (texto) piesActuales[clave] = texto; else delete piesActuales[clave];
        }
        const pies = limpiarPies(fotos, piesActuales);
        await pool.query(
          `UPDATE servicios SET fotos=$1, fotos_pies=$2, actualizado_en=NOW() WHERE id=$3`,
          [JSON.stringify(fotos), JSON.stringify(pies), servicio.id]
        );
        return res.status(200).json({ ok: true, fotos, pies });
      }

      if (req.method === 'POST') {
        const { url } = req.body;
        if (!url?.startsWith('https://')) return res.status(400).json({ error: 'URL inválida' });
        if (fotosActuales.length >= 8) return res.status(400).json({ error: 'Máximo 8 fotos' });
        if (fotosActuales.includes(url)) return res.status(400).json({ error: 'Foto ya existe' });
        const nuevas = [...fotosActuales, url];
        await pool.query(`UPDATE servicios SET fotos=$1, actualizado_en=NOW() WHERE id=$2`, [JSON.stringify(nuevas), servicio.id]);
        return res.status(200).json({ ok: true, fotos: nuevas });
      }

      if (req.method === 'DELETE') {
        const { url, publicId } = req.body;
        if (publicId) {
          try { await cloudinary.uploader.destroy(publicId); } catch (e) { console.warn('Cloudinary delete:', e); }
        }
        const nuevas = fotosActuales.filter((f: string) => f !== url);
        await pool.query(`UPDATE servicios SET fotos=$1, fotos_pies=$2, actualizado_en=NOW() WHERE id=$3`, [JSON.stringify(nuevas), JSON.stringify(limpiarPies(nuevas, piesActuales)), servicio.id]);
        return res.status(200).json({ ok: true, fotos: nuevas });
      }

      return res.status(405).json({ error: 'Método no permitido' });
    }

    // ── GET ?recurso=estadisticas — "Ganancias y estadísticas" ─────
    // Ganancias = anticipos aprobados menos la comisión de TuxtlasGO
    // (marketplace_fee guardado al crear el pago) menos ~5% estimado de
    // Mercado Pago, que MP descuenta de la cuenta del prestador. Es una
    // estimación: la tarifa real de MP puede variar un poco.
    if (req.method === 'GET' && req.query.recurso === 'estadisticas') {
      const srv = await pool.query(
        `SELECT id FROM servicios WHERE usuario_id = $1 ORDER BY creado_en DESC LIMIT 1`,
        [usuarioId]
      );
      if (srv.rows.length === 0) return res.status(404).json({ error: 'Sin servicio registrado' });
      const servicioId = srv.rows[0].id;
      const TARIFA_MP_ESTIMADA = 0.05;

      const pagos = await pool.query(
        `SELECT COALESCE(SUM(p.monto - p.marketplace_fee - ROUND(p.monto * $2, 2)), 0) AS ganancias,
                COUNT(*) AS pagadas
         FROM pagos_reservacion p
         JOIN reservaciones r ON r.id = p.reservacion_id
         WHERE r.servicio_id = $1 AND p.estado = 'aprobado'`,
        [servicioId, TARIFA_MP_ESTIMADA]
      );

      // La tabla de eventos se auto-provisiona; si aún no existe, se crea vacía.
      await asegurarTablaEventosServicio(pool);
      const totales = await pool.query(
        `SELECT tipo, COUNT(*) AS n FROM eventos_servicio WHERE servicio_id = $1 GROUP BY tipo`,
        [servicioId]
      );
      const n = (tipo: string) => Number(totales.rows.find((f: { tipo: string }) => f.tipo === tipo)?.n ?? 0);
      const vistas = n('vista');
      const likes = n('like');
      const iaRecomendaciones = n('ia_recomendacion');

      const serieQ = await pool.query(
        `SELECT to_char(d::date, 'YYYY-MM-DD') AS dia,
                COUNT(*) FILTER (WHERE e.tipo = 'vista') AS vistas,
                COUNT(*) FILTER (WHERE e.tipo = 'like') AS likes,
                COUNT(*) FILTER (WHERE e.tipo = 'ia_recomendacion') AS ia_recomendaciones
         FROM generate_series(CURRENT_DATE - INTERVAL '13 days', CURRENT_DATE, INTERVAL '1 day') d
         LEFT JOIN eventos_servicio e
           ON e.servicio_id = $1 AND e.creado_en::date = d::date
         GROUP BY d ORDER BY d`,
        [servicioId]
      );

      return res.status(200).json({
        ok: true,
        ganancias: Number(pagos.rows[0].ganancias),
        reservasPagadas: Number(pagos.rows[0].pagadas),
        vistas,
        likes,
        iaRecomendaciones,
        porcentajeLike: vistas > 0 ? Math.min(100, Math.round((likes / vistas) * 100)) : 0,
        serie: serieQ.rows.map((f: { dia: string; vistas: string; likes: string; ia_recomendaciones: string }) => ({
          dia: f.dia,
          vistas: Number(f.vistas),
          likes: Number(f.likes),
          ia_recomendaciones: Number(f.ia_recomendaciones),
        })),
      });
    }

    // ── PATCH normal — editar campos del servicio ──────────────
    if (req.method !== 'PATCH')
      return res.status(405).json({ error: 'Método no permitido' });

    const srv = await pool.query(
      `SELECT id, estado FROM servicios WHERE usuario_id = $1
       ORDER BY creado_en DESC LIMIT 1`,
      [usuarioId]
    );
    if (srv.rows.length === 0)
      return res.status(404).json({ error: 'Sin servicio registrado' });
    const servicioId = srv.rows[0].id;
    const estadoActual = srv.rows[0].estado;

    const {
      // Campos originales
      nombre, categoria, municipio, descripcion, precio, contacto,
      // Campos nuevos (Módulo 1 — consistencia PlaceCard)
      horario, dias_abierto, horario_semanal, duracion, como_llegar, tip, ideal_para,
      // Política de mascotas — texto libre corto, ej. "Sí, aceptamos
      // perros" / "No se permiten mascotas". Sin dato = no se sabe,
      // el chat nunca debe inventarlo.
      mascotas,
      // Centro de Prestador — pestaña Enlaces (shell, sin pagos reales).
      enlaces,
      // Cuenta de cobro — a dónde le llega su parte cuando exista el
      // reparto 94%/6% de reservaciones (ver PDF de plan de negocio).
      // Por ahora solo se guarda el dato, sin lógica de reparto real.
      cuenta_cobro,
      // Reservaciones (Módulo 2 — pieza 2) — el prestador decide si
      // acepta, qué política de cancelación usa, y qué fechas bloquea.
      acepta_reservaciones, politica_cancelacion, fechas_bloqueadas,
      monto_minimo, mostrar_usd_reservacion,
      // Botón "Eliminar reservaciones" — apaga todo de un golpe y
      // regresa la configuración a como estaba antes de publicarla.
      eliminar_reservaciones,
      // Volver a enviar a revisión una solicitud rechazada, ya corregida.
      reenviar_revision,

    } = req.body ?? {};

    const campos: string[] = [];
    const valores: unknown[] = [];
    let idx = 1;

    // ── Campos originales ────────────────────────────────────
    if (nombre?.trim()?.length >= 3) {
      campos.push(`nombre = $${idx++}`);
      valores.push(nombre.trim());
    }
    if (categoria) {
      campos.push(`categoria = $${idx++}`);
      valores.push(categoria);
    }
    if (municipio) {
      // Mismo criterio que el registro: los 3 municipios de Los Tuxtlas,
      // o "Municipio, Estado" con un estado real de México.
      const MUNICIPIOS_TUXTLAS = ['Catemaco', 'San Andrés Tuxtla', 'Santiago Tuxtla'];
      const ESTADOS_VALIDOS = [
        'Aguascalientes', 'Baja California', 'Baja California Sur', 'Campeche', 'Chiapas',
        'Chihuahua', 'Ciudad de México', 'Coahuila', 'Colima', 'Durango', 'Guanajuato',
        'Guerrero', 'Hidalgo', 'Jalisco', 'México', 'Michoacán', 'Morelos', 'Nayarit',
        'Nuevo León', 'Oaxaca', 'Puebla', 'Querétaro', 'Quintana Roo', 'San Luis Potosí',
        'Sinaloa', 'Sonora', 'Tabasco', 'Tamaulipas', 'Tlaxcala', 'Veracruz', 'Yucatán', 'Zacatecas',
      ];


      const i = typeof municipio === 'string' ? municipio.lastIndexOf(', ') : -1;
      const valido =
        typeof municipio === 'string' &&
        municipio.length <= 100 &&
        (MUNICIPIOS_TUXTLAS.includes(municipio) ||
          (i >= 2 &&
            ESTADOS_VALIDOS.includes(municipio.slice(i + 2)) &&
            /[A-Za-zÀ-ÖØ-öø-ÿ]{2,}/.test(municipio.slice(0, i))));
      if (!valido) return res.status(400).json({ error: 'Municipio no válido' });
      // Hallazgo real de campo: un negocio de Villahermosa (Mira Flores)
      // quedó guardado como "Catemaco" porque aquí solo se revisaba el
      // formato del municipio, no si coincidía con la ubicación marcada
      // al registrarse — y el registro sí hace esa comprobación. Mismo
      // criterio y misma caja que api/servicios/registro.ts.

      const pos = await pool.query('SELECT lat, lng FROM servicios WHERE id = $1', [servicioId]);
      const lat = pos.rows[0]?.lat;
      const lng = pos.rows[0]?.lng;
      if (lat != null && lng != null) {
        const mueve = lat !== undefined || lng !== undefined;
        if (mueve && !(Number(lat) >= 14.3 && Number(lat) <= 32.8 &&
          Number(lng) >= -118.5 && Number(lng) <= -86.6)) {
          return res.status(400).json({ error: 'Ubicación inválida' });
        }

        const MUNICIPIOS_TUXTLAS = ['Catemaco', 'San Andrés Tuxtla', 'Santiago Tuxtla'];

        if (municipio) {
          const ESTADOS_VALIDOS = [
            'Aguascalientes', 'Baja California', 'Baja California Sur', 'Campeche', 'Chiapas',
            'Chihuahua', 'Ciudad de México', 'Coahuila', 'Colima', 'Durango', 'Guanajuato',
            'Guerrero', 'Hidalgo', 'Jalisco', 'México', 'Michoacán', 'Morelos', 'Nayarit',
            'Nuevo León', 'Oaxaca', 'Puebla', 'Querétaro', 'Quintana Roo', 'San Luis Potosí',
            'Sinaloa', 'Sonora', 'Tabasco', 'Tamaulipas', 'Tlaxcala', 'Veracruz', 'Yucatán', 'Zacatecas',
          ];
          const i = typeof municipio === 'string' ? municipio.lastIndexOf(', ') : -1;
          const valido =
            typeof municipio === 'string' &&
            municipio.length <= 100 &&
            (MUNICIPIOS_TUXTLAS.includes(municipio) ||
              (i >= 2 &&
                ESTADOS_VALIDOS.includes(municipio.slice(i + 2)) &&
                /[A-Za-zÀ-ÖØ-öø-ÿ]{2,}/.test(municipio.slice(0, i))));
          if (!valido) return res.status(400).json({ error: 'Municipio no válido' });
          campos.push(`municipio = $${idx++}`);
          valores.push(municipio);
        }

        // Si dice estar en Los Tuxtlas, el pin debe caer dentro de la región
        if (mueve || municipio) {
          const act = await pool.query('SELECT municipio, lat, lng FROM servicios WHERE id = $1', [servicioId]);
          const muni = municipio || act.rows[0].municipio;
          const la = mueve ? lat : act.rows[0].lat;
          const ln = mueve ? lng : act.rows[0].lng;
          if (MUNICIPIOS_TUXTLAS.includes(muni) && la != null && ln != null &&
            !(Number(la) >= 18.2 && Number(la) <= 18.85 && Number(ln) >= -95.65 && Number(ln) <= -94.8)) {
            return res.status(400).json({ error: 'Esa ubicación está fuera de Los Tuxtlas. Cambia también el municipio.' });
          }
        }

        if (mueve) {
          campos.push(`lat = $${idx++}`);
          valores.push(Number(lat));
          campos.push(`lng = $${idx++}`);
          valores.push(Number(lng));
        }
        const la = Number(lat);
        const ln = Number(lng);
        const dentro = la >= 18.2 && la <= 18.85 && ln >= -95.65 && ln <= -94.8;
        if (!dentro) {
          return res.status(400).json({
            error: 'La ubicación de tu negocio está fuera de Los Tuxtlas — escribe el lugar real como "Municipio, Estado" (ej. "Villahermosa, Tabasco")',
          });
        }
      }
      campos.push(`municipio = $${idx++}`);
      valores.push(municipio);
    }
    if (descripcion?.trim()?.length >= 20) {
      campos.push(`descripcion = $${idx++}`);
      valores.push(descripcion.trim());
    }
    if (precio?.trim()) {
      campos.push(`precio = $${idx++}`);
      valores.push(precio.trim());
    }
    if (contacto?.trim()) {
      campos.push(`contacto = $${idx++}`);
      valores.push(contacto.trim());
    }



    // ── Campos nuevos para PlaceCard completa ────────────────
    if (typeof horario === 'string') {
      campos.push(`horario = $${idx++}`);
      valores.push(horario.trim() || null);
    }
    if (typeof dias_abierto === 'string') {
      campos.push(`dias_abierto = $${idx++}`);
      valores.push(dias_abierto.trim() || null);
    }
    // Horario por día: 7 días, hasta 4 tramos por día, [inicio, fin] en minutos (0–1440).
    // Se revalida aquí porque el frontend puede mentir, la base de datos no.
    if (horario_semanal !== undefined) {
      const ok =
        Array.isArray(horario_semanal) && horario_semanal.length === 7 &&
        horario_semanal.every((d: unknown) =>
          Array.isArray(d) && d.length <= 4 &&
          d.every((t: unknown) =>
            Array.isArray(t) && t.length === 2 &&
            Number.isFinite(t[0]) && Number.isFinite(t[1]) && t[0] >= 0 && t[1] <= 1440 && t[1] > t[0]));
      if (!ok) return res.status(400).json({ error: 'Horario inválido' });
      campos.push(`horario_semanal = $${idx++}`);
      valores.push(JSON.stringify(horario_semanal));
    }
    if (typeof duracion === 'string') {
      campos.push(`duracion = $${idx++}`);
      valores.push(duracion.trim() || null);
    }
    if (typeof como_llegar === 'string') {
      campos.push(`como_llegar = $${idx++}`);
      valores.push(como_llegar.trim() || null);
    }
    if (typeof tip === 'string') {
      campos.push(`tip = $${idx++}`);
      valores.push(tip.trim() || null);
    }
    if (typeof mascotas === 'string') {
      campos.push(`mascotas = $${idx++}`);
      valores.push(mascotas.trim() || null);
    }
    if (Array.isArray(ideal_para)) {
      campos.push(`ideal_para = $${idx++}`);
      valores.push(JSON.stringify(ideal_para));
    }
    if (Array.isArray(enlaces)) {
      campos.push(`enlaces = $${idx++}`);
      valores.push(JSON.stringify(enlaces));
    }
    if (cuenta_cobro && typeof cuenta_cobro === 'object') {
      campos.push(`cuenta_cobro = $${idx++}`);
      valores.push(JSON.stringify(cuenta_cobro));
    }
    if (typeof acepta_reservaciones === 'boolean') {
      // Premium y Reservaciones son independientes (visibilidad vs.
      // comisión por reservación — ver plan de negocio: "cada peso
      // corresponde a un beneficio recibido"). Lo único que de
      // verdad hace falta para activar reservaciones es tener
      // Mercado Pago conectado — sin eso no hay a dónde depositarle
      // su parte cuando se pague una reserva. Se revalida aquí
      // porque el frontend puede mentir, la base de datos no.
      if (acepta_reservaciones) {
        const mpRow = await pool.query(
          `SELECT mp_conectado FROM servicios WHERE id = $1`,
          [servicioId]
        );
        if (!mpRow.rows[0]?.mp_conectado) {
          return res.status(403).json({ error: 'Conecta tu cuenta de Mercado Pago antes de aceptar reservaciones' });
        }
      }
      campos.push(`acepta_reservaciones = $${idx++}`);
      valores.push(acepta_reservaciones);
    }
    if (politica_cancelacion === 'flexible' || politica_cancelacion === 'no_reembolsable') {
      campos.push(`politica_cancelacion = $${idx++}`);
      valores.push(politica_cancelacion);
    }
    if (Array.isArray(fechas_bloqueadas)) {
      campos.push(`fechas_bloqueadas = $${idx++}`);
      valores.push(JSON.stringify(fechas_bloqueadas));
    }
    if (monto_minimo !== undefined) {
      const monto = Number(monto_minimo);
      if (monto_minimo !== null && (!Number.isFinite(monto) || monto < 0)) {
        return res.status(400).json({ error: 'Monto mínimo inválido' });
      }
      campos.push(`monto_minimo = $${idx++}`);
      valores.push(monto_minimo === null ? null : monto);
    }
    if (typeof mostrar_usd_reservacion === 'boolean') {
      campos.push(`mostrar_usd_reservacion = $${idx++}`);
      valores.push(mostrar_usd_reservacion);
    }
    // "Eliminar reservaciones" — apaga y regresa todo a su valor por
    // defecto de un solo golpe, en vez de que el prestador tenga que
    // limpiar cada campo a mano.
    if (eliminar_reservaciones === true) {
      campos.push(`acepta_reservaciones = FALSE`);
      campos.push(`politica_cancelacion = 'flexible'`);
      campos.push(`monto_minimo = NULL`);
      campos.push(`mostrar_usd_reservacion = FALSE`);
    }

    // Un servicio rechazado vuelve a la cola del admin: estado pendiente,
    // sin motivo viejo. Solo aplica si de verdad está rechazado.
    if (reenviar_revision === true) {
      if (estadoActual !== 'rechazado')
        return res.status(400).json({ error: 'Solo se puede reenviar una solicitud rechazada' });
      campos.push(`estado = 'pendiente'`, `motivo_rechazo = NULL`, `notificado = FALSE`);
    }

    if (campos.length === 0)
      return res.status(400).json({ error: 'Sin campos para actualizar' });

    campos.push(`actualizado_en = NOW()`);
    valores.push(servicioId);

    await pool.query(
      `UPDATE servicios SET ${campos.join(', ')} WHERE id = $${idx}`,
      valores
    );

    // Devolver el servicio actualizado completo
    const updated = await pool.query(
      `SELECT id, nombre, categoria, municipio, descripcion, precio,
              contacto, lat, lng, estado, codigo_seguimiento,
              motivo_rechazo, fotos, fotos_pies,
              horario, dias_abierto, horario_semanal, duracion, como_llegar, tip, ideal_para,
              mascotas, enlaces, premium, premium_desde, premium_hasta, cuenta_cobro, mp_conectado, mp_user_id,
              acepta_reservaciones, politica_cancelacion, fechas_bloqueadas, monto_minimo, mostrar_usd_reservacion,
              creado_en, actualizado_en
       FROM servicios WHERE id = $1`,
      [servicioId]
    );

    return res.status(200).json({ ok: true, servicio: updated.rows[0] });
  } catch (err) {
    return res.status(500).json({ error: 'Error: ' + String(err) });
  } finally {
    await pool.end();
  }
}